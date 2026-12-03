// Fix round 2026-12-02, engine-check: a close event is checked (C3), the manifest holds only what git tracks or
// would track (C4), change ids do not collide across branches and renumber resolves a collision (C5), a change
// below the project's tier covers nothing locally too and status says so (C6), and check --base names the way out
// when the base's signers cannot meet the gate (C7).
//   RUN: node --test tools/franken/test/fix-engine-check.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { addEvidenceRun, addRequirement, assessRisk, closeChange, inspectChange, openChange, recordPlan, recordReview, recordWork, signChange } from '../lib/changes.mjs'
import { checkAll, verifyAll } from '../lib/check.mjs'
import { attestStatements } from '../lib/human.mjs'
import { appendEvent, readStream, streamFile } from '../lib/ledger.mjs'
import { computeManifest, currentEntry, listScopeFiles, manifestEntries } from '../lib/manifest.mjs'
import { renumberChange } from '../lib/renumber.mjs'
import { buildState } from '../lib/state.mjs'
import { OTHER_FIRST_EVENT, SIGNERS, cli, commitAll, commitOnBranch, defineAndBuild, git, initGit, makeProject, makeSshKey, proveAndReview, seedStatement, sshKeygenAvailable } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}
const errorsOf = (result) => result.problems.filter((problem) => problem.level === 'error').map((problem) => `${problem.code} ${problem.message.split(':')[0]}`)
const messageOf = (result, code) => result.problems.find((problem) => problem.code === code)?.message ?? ''
const ci = (project) => checkAll(project.agent('ci'), { base: 'main', require: 'approved', working: false })
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))

// A T2 project on branch "feature" with CR-0001 approved by ana (typed), not closed.
async function approvedT2(t) {
  const project = setup(t, { tier: 'T2' })
  initGit(project.root)
  const { statement } = seedStatement(project)
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'base')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const { id, dev } = defineAndBuild(project, { statement })
  proveAndReview(project, id, { dev })
  await signChange(project.human('ana'), id, { as: 'ana' })
  return { project, id, dev, statement }
}

// The forgery from the verification (ci-policy#0): after approval, add a file nobody approved, then append a
// released close by hand that names the signed manifest and lists the new file.
function forgeClose(project, id, dev, { recompute = false } = {}) {
  const { agg, manifest } = inspectChange(dev, id)
  project.write('code/evil.js', 'process.exit(0) // never approved\n')
  const files = manifestEntries(project.root, agg.scope)
  const claimed = recompute ? computeManifest(project.root, agg.scope) : manifest
  appendEvent(dev, id, 'cr.closed', { outcome: 'released', note: 'closing', manifest: claimed, files }, dev.actor)
}

// ---------------------------------------------------------------------------------------------------------
// C3 (B2): a close event is checked

test('C3: a hand-appended close that lists an unapproved file covers nothing at T2', async (t) => {
  const { project, id, dev } = await approvedT2(t)
  forgeClose(project, id, dev)
  commitAll(project.root, 'forged close')
  const verify = verifyAll(dev)
  assert.ok(!verify.ok, 'verify passed a close whose per-file list does not hash to its manifest')
  assert.ok(verify.problems.some((problem) => problem.code === 'close-mismatch'))
  const result = await ci(project)
  assert.ok(!result.ok, 'check --base passed the forged close')
  assert.ok(errorsOf(result).includes(`close-unverified ${id}#${readStream(project.root, id).at(-1).seq}`), errorsOf(result).join('\n'))
  assert.match(messageOf(result, 'close-unverified'), /lists files that do not hash to the manifest it names/)
  assert.ok(errorsOf(result).includes('uncovered code/evil.js'), errorsOf(result).join('\n'))
  assert.match(result.problems.find((problem) => problem.message.startsWith('code/evil.js')).message, new RegExp(`${id} would cover it, but its close event lists files`))
})

test('C3: a hand-appended close with a manifest recomputed over the new files names a manifest no approval was signed on', async (t) => {
  const { project, id, dev } = await approvedT2(t)
  forgeClose(project, id, dev, { recompute: true })
  commitAll(project.root, 'forged close, consistent list')
  const result = await ci(project)
  assert.ok(!result.ok)
  assert.match(messageOf(result, 'close-unverified'), /names a manifest that no approval that counts was signed on/)
  assert.ok(errorsOf(result).includes('uncovered code/evil.js'), errorsOf(result).join('\n'))
})

test('C3: an honest close passes, and a file edited after release is reported as released in another state', async (t) => {
  const { project, id, dev } = await approvedT2(t)
  closeChange(dev, id)
  commitAll(project.root, 'released')
  let result = await ci(project)
  assert.ok(result.ok, result.problems.map((problem) => problem.message).join('\n'))
  assert.ok(verifyAll(dev).ok)
  project.write('code/hello.txt', 'changed after release\n')
  commitAll(project.root, 'drive-by')
  result = await ci(project)
  assert.deepEqual(errorsOf(result), ['uncovered code/hello.txt'])
  assert.match(result.problems[0].message, new RegExp(`${id} released it in another state`))
})

test('C3: at T3 a hand-appended close cannot get around two SSH approvals', { skip: !sshKeygenAvailable() && 'ssh-keygen is not installed' }, async (t) => {
  const keys = fs.mkdtempSync(path.join(os.tmpdir(), 'franken-keys-'))
  t.after(() => fs.rmSync(keys, { recursive: true, force: true }))
  const anaKey = makeSshKey(keys, 'ana')
  const luisKey = makeSshKey(keys, 'luis')
  const project = setup(t, { tier: 'T3', signers: [{ ...SIGNERS[0], ssh_public_key: anaKey.publicKey }, { ...SIGNERS[1], ssh_public_key: luisKey.publicKey }] })
  initGit(project.root)
  const ana = project.human('ana')
  const { record, statement } = seedStatement(project)
  await attestStatements(ana, record, { as: 'ana' })
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'base')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Lock records', reason: 'A released record must not change.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id, { text: 'A released record refuses edits.', acceptance: 'A run shows it.', sources: [statement] })
  await signChange(ana, id, { as: 'ana', meaning: 'requirements-approval', method: 'typed' })
  assessRisk(dev, id, { method: 'fmea', items: [{ hazard: 'Edit slips', severity: 5, probability: 2, detectability: 3, mitigation: 'Refuse' }] })
  recordPlan(dev, id, { summary: 'Refuse edits.', steps: ['add', 'test'], rollback: 'Revert.', test_strategy: 'run' })
  project.write('code/lock.js', 'lock\n')
  recordWork(dev, id, { summary: 'Wrote the lock.', files: ['code/lock.js'] })
  addEvidenceRun(dev, id, { command: 'node -e "process.exit(0)"', covers: ['R1'] })
  recordReview(project.agent('skeptic'), id, { verdict: 'approve', reasoning: 'Read it and re-ran it.' })
  await signChange(ana, id, { as: 'ana', key: anaKey.privateKey })
  await signChange(project.human('luis'), id, { as: 'luis', key: luisKey.privateKey })
  assert.equal(inspectChange(dev, id).report.status, 'approved')
  forgeClose(project, id, dev)
  commitAll(project.root, 'forged close')
  const result = await ci(project)
  assert.ok(!result.ok, 'check --base passed a forged close at T3')
  assert.ok(errorsOf(result).includes('uncovered code/evil.js'), errorsOf(result).join('\n'))
  assert.ok(result.problems.some((problem) => problem.code === 'close-unverified'))
})

// ---------------------------------------------------------------------------------------------------------
// C4 (M4): the manifest holds only what git tracks or would track; gitlinks are hashed (ci-policy#3)

test('C4: git-ignored files in scope are left out of the manifest, so a fresh clone agrees with the signed copy', async (t) => {
  const project = setup(t, { tier: 'T2' })
  initGit(project.root)
  fs.appendFileSync(project.file('.gitignore'), 'code/dist/\ncode/.env\n')
  project.write('code/README.md', 'base\n')
  commitAll(project.root, 'baseline')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  project.write('code/dist/bundle.js', 'built output\n')
  project.write('code/.env', 'SECRET=1\n')
  project.write('code/node_modules/x.js', 'not ignored here, so it counts\n')
  project.write('code/untracked.txt', 'not ignored, not committed yet\n')
  const files = listScopeFiles(project.root, ['code/**'])
  assert.deepEqual(files, ['code/README.md', 'code/node_modules/x.js', 'code/untracked.txt'])
  assert.equal(currentEntry(project.root, 'code/dist/bundle.js'), null)
  fs.rmSync(project.file('code/node_modules'), { recursive: true })
  fs.rmSync(project.file('code/untracked.txt'))

  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  proveAndReview(project, id, { dev })
  await signChange(project.human('ana'), id, { as: 'ana' })
  commitAll(project.root, 'approved, not closed')
  const local = await ci(project)
  assert.ok(local.ok, local.problems.map((problem) => problem.message).join('\n'))

  const clone = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-clone-')))
  t.after(() => fs.rmSync(clone, { recursive: true, force: true }))
  git(os.tmpdir(), 'clone', '-q', '--no-local', project.root, clone)
  git(clone, 'checkout', '-q', 'feature')
  git(clone, 'branch', '-q', 'main', 'origin/main')
  assert.ok(!fs.existsSync(path.join(clone, 'code/dist')))
  const remote = await checkAll({ ...project.agent('ci'), root: clone, cwd: clone }, { base: 'main', require: 'approved', working: false })
  assert.ok(remote.ok, remote.problems.map((problem) => problem.message).join('\n'))
  assert.equal(inspectChange({ ...dev, root: clone, cwd: clone }, id).report.status, 'approved')
})

test('C4: outside a git repository every file in scope on disk is hashed, as before', (t) => {
  const project = setup(t, { tier: 'T2' })
  fs.writeFileSync(project.file('.gitignore'), 'code/dist/\n')
  project.write('code/a.txt', 'a\n')
  project.write('code/dist/b.js', 'b\n')
  assert.deepEqual(listScopeFiles(project.root, ['code/**']), ['code/a.txt', 'code/dist/b.js'])
})

test('ci-policy#3: a submodule entry added under an approved scope puts the approval out of date and is never covered', async (t) => {
  const { project, id, dev } = await approvedT2(t)
  commitAll(project.root, 'approved change')
  const head = git(project.root, 'rev-parse', 'HEAD')
  git(project.root, 'update-index', '--add', '--cacheinfo', `160000,${head},code/vendor`)
  git(project.root, 'commit', '-q', '-m', 'gitlink')
  assert.deepEqual(currentEntry(project.root, 'code/vendor')?.[2], 'g')
  // Still open: the approval was signed on a manifest without the gitlink.
  assert.notEqual(inspectChange(dev, id).report.status, 'approved')
  const open = await ci(project)
  assert.ok(!open.ok, 'an approved open change covered a gitlink added after approval')
  // Path missing on disk and in an empty folder (what a fresh checkout leaves): both fail.
  assert.ok(!fs.existsSync(project.file('code/vendor')))
  fs.mkdirSync(project.file('code/vendor'))
  assert.ok(!(await ci(project)).ok)
})

test('ci-policy#3: a gitlink added after a change was released is not covered, whether its folder exists or not', async (t) => {
  const { project, id, dev } = await approvedT2(t)
  closeChange(dev, id)
  commitAll(project.root, 'released')
  git(project.root, 'update-index', '--add', '--cacheinfo', `160000,${git(project.root, 'rev-parse', 'HEAD')},code/vendor`)
  git(project.root, 'commit', '-q', '-m', 'gitlink')
  let result = await ci(project)
  assert.ok(errorsOf(result).includes('uncovered code/vendor'), errorsOf(result).join('\n'))
  fs.mkdirSync(project.file('code/vendor'))
  result = await ci(project)
  assert.ok(errorsOf(result).includes('uncovered code/vendor'), errorsOf(result).join('\n'))
})

// ---------------------------------------------------------------------------------------------------------
// C5 (M7): change ids across branches, the collision check, and renumber

const T0_CHANGE = { reason: 'Testing two branches at once.' }
function t0Project(t) {
  const project = setup(t, { tier: 'T0' })
  initGit(project.root)
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'baseline')
  return project
}
function t0Change(project, branch, file) {
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { ...T0_CHANGE, title: `Change on ${branch}`, scope: [file] })
  project.write(file, `${branch}\n`)
  recordWork(dev, id, { summary: `Wrote ${file}.`, files: [file] })
  addEvidenceRun(dev, id, { command: 'node -e "process.exit(0)"' })
  return id
}

test('C5: open takes the next id above every id on any local or remote-tracking branch', (t) => {
  const project = t0Project(t)
  git(project.root, 'checkout', '-q', '-b', 'a')
  assert.equal(t0Change(project, 'a', 'code/a.txt'), 'CR-0001')
  commitAll(project.root, 'change a')
  git(project.root, 'checkout', '-q', 'main')
  git(project.root, 'checkout', '-q', '-b', 'b')
  assert.equal(t0Change(project, 'b', 'code/b.txt'), 'CR-0002')
  commitAll(project.root, 'change b')
  // A remote-tracking branch counts too.
  git(project.root, 'checkout', '-q', 'main')
  git(project.root, 'update-ref', 'refs/remotes/origin/far', git(project.root, 'rev-parse', 'b'))
  git(project.root, 'branch', '-q', '-D', 'b')
  assert.equal(cli(project, ['next', '--json']).json.next, 'CR-0003')
  git(project.root, 'checkout', '-q', '-b', 'c')
  assert.equal(t0Change(project, 'c', 'code/c.txt'), 'CR-0003')
  // Merging both branches gives no conflict inside the records.
  commitAll(project.root, 'change c')
  git(project.root, 'checkout', '-q', 'main')
  git(project.root, 'merge', '-q', '--no-edit', 'a')
  git(project.root, 'merge', '-q', '--no-edit', 'origin/far')
  git(project.root, 'merge', '-q', '--no-edit', 'c')
  assert.ok(verifyAll(project.agent('reader')).ok)
})

test('C5: check --base reports a change id the base holds for a different change, and names renumber', async (t) => {
  const project = t0Project(t)
  git(project.root, 'checkout', '-q', '-b', 'b')
  t0Change(project, 'b', 'code/b.txt')
  commitAll(project.root, 'change b')
  const branchHead = git(project.root, 'rev-parse', 'HEAD')
  git(project.root, 'checkout', '-q', 'main')
  git(project.root, 'branch', '-q', '-D', 'b')
  assert.equal(t0Change(project, 'main', 'code/a.txt'), 'CR-0001', 'branch b is gone, so main takes CR-0001 again')
  commitAll(project.root, 'change a on main')
  git(project.root, 'checkout', '-q', '-b', 'b', branchHead)
  const result = await checkAll(project.agent('ci'), { base: 'main', working: false })
  assert.deepEqual(errorsOf(result), ['id-collision qms/change-control/CR-0001.jsonl'])
  assert.match(messageOf(result, 'id-collision'), /Run \.\/franken renumber CR-0001 on this branch before merging main into it/)
})

test('C5: renumber moves a colliding change to the next free id, with its evidence, and the merge is clean', async (t) => {
  const project = t0Project(t)
  git(project.root, 'checkout', '-q', '-b', 'b')
  t0Change(project, 'b', 'code/b.txt')
  commitAll(project.root, 'change b')
  const branchHead = git(project.root, 'rev-parse', 'HEAD')
  git(project.root, 'checkout', '-q', 'main')
  git(project.root, 'branch', '-q', '-D', 'b')
  t0Change(project, 'main', 'code/a.txt')
  commitAll(project.root, 'change a on main')
  git(project.root, 'checkout', '-q', '-b', 'b', branchHead)
  const before = readStream(project.root, 'CR-0001')

  const run = cli(project, ['renumber', 'CR-0001', '--base', 'main'])
  assert.equal(run.status, 0, run.stdout + run.stderr)
  assert.match(run.stdout, /Renumbered CR-0001 as CR-0002 \(main holds another CR-0001\)/)
  const after = readStream(project.root, 'CR-0002')
  assert.equal(after.length, before.length + 1)
  assert.equal(after[0].data.title, 'Change on b')
  const evidence = after.find((event) => event.type === 'evidence.added')
  assert.equal(evidence.data.id, 'CR-0002.E1')
  assert.equal(evidence.data.artifact.path, 'qms/change-control/evidence/CR-0002/E1.log')
  assert.ok(fs.existsSync(project.file(evidence.data.artifact.path)))
  assert.ok(!fs.existsSync(project.file('qms/change-control/evidence/CR-0001')))
  assert.match(after.at(-1).data.text, /^Renumbered from CR-0001; 0 signature\(s\) made under CR-0001 no longer count\. main holds another CR-0001\./)
  assert.ok(verifyAll(project.agent('reader')).ok, verifyAll(project.agent('reader')).problems.map((problem) => problem.message).join('\n'))

  commitAll(project.root, 'renumber')
  git(project.root, 'merge', '-q', '--no-edit', 'main')
  const result = await checkAll(project.agent('ci'), { base: 'main', working: false })
  assert.ok(result.ok, result.problems.map((problem) => problem.message).join('\n'))
  assert.equal(readStream(project.root, 'CR-0001')[0].data.title, 'Change on main')
})

test('C5: renumber is refused for a record the base holds unchanged, and for a change with a human rejection', async (t) => {
  const project = t0Project(t)
  t0Change(project, 'main', 'code/a.txt')
  commitAll(project.root, 'change on main')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  addEvidenceRun(project.agent('implementer'), 'CR-0001', { command: 'node -e "process.exit(0)"' })
  const refused = cli(project, ['renumber', 'CR-0001', '--base', 'main'])
  assert.equal(refused.status, 1)
  assert.match(refused.stdout + refused.stderr, /main already holds CR-0001 unchanged/)
  assert.ok(fs.existsSync(streamFile(project.root, 'CR-0001')))

  const rejected = (await approvedT2(t))
  commitOnBranch(rejected.project.root, 'main', `qms/change-control/${rejected.id}.jsonl`, OTHER_FIRST_EVENT(rejected.id))
  await signChange(rejected.project.human('luis'), rejected.id, { as: 'luis', meaning: 'rejection', reason: 'The greeting is in the wrong language.' })
  assert.throws(() => renumberChange(rejected.project.agent('implementer'), rejected.id, { base: 'main' }), /holds a human rejection/)
})

test('C5: renumber drops signatures made under the old id, reopens a release that rested on them, and status says so', async (t) => {
  const { project, id, dev } = await approvedT2(t)
  closeChange(dev, id)
  commitAll(project.root, 'released')
  commitOnBranch(project.root, 'main', `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
  const result = renumberChange(project.agent('implementer'), id, { base: 'main' })
  assert.equal(result.to, 'CR-0002')
  assert.deepEqual(result.dropped, ['CR-0001.S1'])
  assert.ok(result.droppedClose)
  const reader = project.agent('reader')
  assert.ok(verifyAll(reader).ok, verifyAll(reader).problems.map((problem) => problem.message).join('\n'))
  const view = inspectChange(reader, 'CR-0002')
  assert.equal(view.agg.closed, null)
  assert.equal(view.agg.signatures.length, 0)
  assert.equal(view.report.status, 'in-review')
  const item = buildState(reader).inbox.find((entry) => entry.kind === 'renumbered')
  assert.ok(item, 'status does not say the signatures no longer count')
  assert.match(item.title, /CR-0002: renumbered from CR-0001; its 1 signature\(s\) no longer count/)
  const status = cli(project, ['status'])
  assert.match(status.stdout, /renumbered from CR-0001; its 1 signature\(s\) no longer count/)
  // Signing again clears it.
  await signChange(project.human('ana'), 'CR-0002', { as: 'ana' })
  assert.ok(!buildState(reader).inbox.some((entry) => entry.kind === 'renumbered'))
})

// ---------------------------------------------------------------------------------------------------------
// C6 (open major 3): a change below the project's tier covers nothing locally too, and status says so

test('C6: after a tier raise, local check and status both say a lower-tier change covers nothing', async (t) => {
  const project = setup(t, { tier: 'T1' })
  initGit(project.root)
  const { statement } = seedStatement(project)
  commitAll(project.root, 'baseline')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Low tier change', reason: 'Opened before the tier was raised.', scope: ['code/**'], sources: [statement] })
  const projectFile = project.file('qms/project.json')
  writeJson(projectFile, { ...readJson(projectFile), type: 'governance-template', tier: 'T2' })
  commitAll(project.root, 'raise the tier')
  project.write('code/x.txt', 'edited\n')
  const result = await checkAll(project.agent('reader'))
  assert.ok(!result.ok, 'local check passed a change below the project tier')
  assert.deepEqual(errorsOf(result), ['uncovered code/x.txt'])
  // The tier is the one committed on the default branch (CONTRACT C6 as sharpened in fix round 2).
  const why = `${id} was opened at tier T1, below tier T2 that qms/project.json on main sets, and a change below the project's tier covers nothing.`
  const uncovered = messageOf(result, 'uncovered')
  assert.ok(uncovered.includes(why), uncovered)
  assert.match(uncovered, new RegExp(`Cancel it \\(\\./franken cancel ${id}`))
  const item = buildState(project.agent('reader')).inbox.find((entry) => entry.kind === 'tier-below')
  assert.ok(item, 'status lists nothing about the tier gap')
  assert.equal(item.record, id)
  assert.ok(item.detail.includes(why))
  const status = cli(project, ['status'])
  assert.match(status.stdout, new RegExp(`${id}: opened at tier T1, below the project's tier T2`))
})

// ---------------------------------------------------------------------------------------------------------
// C7 (open major 2): the base's signers cannot meet the gate

test('C7: when the base has no signer who can approve, check --base names the one step outside the gate', async (t) => {
  const project = setup(t, { tier: 'T1', signers: [] })
  initGit(project.root)
  commitAll(project.root, 'baseline, no signers')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  project.write('code/x.txt', 'x\n')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'First change', reason: 'The first change of the project.', scope: ['code/**'] })
  addRequirement(dev, id, { text: 'The file exists and is right.', acceptance: 'A run shows it.', refs: ['test-std:1.1'] })
  recordWork(dev, id, { summary: 'Wrote it.', files: ['code/x.txt'] })
  commitAll(project.root, 'first change')
  const result = await ci(project)
  assert.ok(!result.ok)
  const message = messageOf(result, 'no-signers-on-base')
  assert.match(message, /the signers on main cannot meet the approval gate of tier T1 \(owner\)/)
  assert.match(message, /the repository admin commits the missing signers to qms\/signers\.json directly on the default branch, once, past the ruleset: the one step outside the gate/)
  // With signers on the base that can approve, the message is not there.
  const fine = setup(t, { tier: 'T1' })
  initGit(fine.root)
  commitAll(fine.root, 'baseline')
  git(fine.root, 'checkout', '-q', '-b', 'feature')
  fine.write('code/x.txt', 'x\n')
  commitAll(fine.root, 'edit')
  assert.equal(messageOf(await ci(fine), 'no-signers-on-base'), '')
})

// Kept close to the scripts the verification ran: the real CLI against a project made with init --commit.
test('C5: two branches in a project made with init --commit get different ids and merge without conflict', { timeout: 120_000 }, (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-par-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.test' }
  for (const key of ['FRANKEN_ACTOR', 'FRANKEN_MODEL', 'FRANKEN_ROOT', 'FRANKEN_NOW', 'FRANKEN_EVIDENCE']) delete env[key]
  const root = path.join(dir, 'par')
  const run = (cmd, args, extra = {}) => spawnSync(cmd, args, { cwd: fs.existsSync(root) ? root : dir, env: { ...env, ...extra }, encoding: 'utf8' })
  const init = run(process.execPath, [path.resolve(import.meta.dirname, '../cli.mjs'), 'init', root, '--name', 'par', '--type', 'home-automation', '--commit'])
  assert.equal(init.status, 0, init.stdout + init.stderr)
  const g = (...args) => {
    const result = run('git', ['-c', 'commit.gpgsign=false', ...args])
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
    return result.stdout.trim()
  }
  const main = g('branch', '--show-current')
  const opened = []
  for (const branch of ['a', 'b']) {
    g('checkout', '-q', '-b', branch, main)
    const open = run(path.join(root, 'franken'), ['open', '--title', `Change ${branch} here`, '--reason', 'Testing two branches at once.', '--scope', `code/${branch}.txt`], { FRANKEN_ACTOR: 'agent:implementer' })
    assert.equal(open.status, 0, open.stdout + open.stderr)
    opened.push(/Opened (CR-\d+)/.exec(open.stdout)[1])
    g('add', '-A')
    g('commit', '-q', '-m', `change ${branch}`)
  }
  assert.deepEqual(opened, ['CR-0001', 'CR-0002'])
  g('checkout', '-q', main)
  g('merge', '-q', '--no-edit', 'a')
  g('merge', '-q', '--no-edit', 'b')
})

// references#13: check (so CI) runs the verification-mark rules of refs check.
test('references#13: check fails on a human-verified mark written by an agent or naming someone who is not a signer', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const file = project.file('qms/references/test-std.json')
  const library = readJson(file)
  const reader = project.agent('reader')
  assert.ok(!(await checkAll(reader)).problems.some((problem) => problem.code.startsWith('human-verified')))
  library.clauses[1].verification = { status: 'human-verified', by: 'agent:reference-librarian', at: '2026-01-01', method: 'read it' }
  writeJson(file, library)
  let result = await checkAll(reader)
  assert.ok(!result.ok)
  assert.ok(result.extensions.includes('references'))
  assert.match(messageOf(result, 'human-verified-by'), /test-std:1\.2: human-verified by "agent:reference-librarian"; only \.\/franken refs verify/)
  library.clauses[1].verification.by = 'human:nobody'
  writeJson(file, library)
  result = await checkAll(reader)
  assert.match(messageOf(result, 'human-verified-not-signer'), /human-verified by "human:nobody", who is not in qms\/signers\.json/)
})
