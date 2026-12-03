// Fix round 5 (2026-12-03), fix5: overlap decided from the scopes alone (check4 regression 1, case D1), sign and close
// refuse records verify rejects (check4 regression 3), --base prefers a remote-tracking branch over a local namesake
// (check4 regression 4), and SOP-001 states the limit the owner must decide (check4 R2). Each test marked
// "regression" fails on the engine as it was before this round.
//   RUN: node --test tools/franken/test/fix5.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as manifest from '../lib/manifest.mjs'
import { addEvidenceRun, cancelChange, closeChange, inspectChange, openChange, recordReview, recordWork, signChange } from '../lib/changes.mjs'
import { checkAll, verifyAll } from '../lib/check.mjs'
import { renumberChange } from '../lib/renumber.mjs'
import { OTHER_FIRST_EVENT, PASSING, REPO, commitAll, commitOnBranch, defineAndBuild, git, initGit, makeProject, proveAndReview, seedStatement, templateOnly } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}

// ---------------------------------------------------------------------------------------------------------
// Item 1. Overlap comes from the scopes, never from the files on disk.

const REJECT = { verdict: 'reject', reasoning: 'The wiring is unsafe.', findings: [{ severity: 'major', claim: 'The wire is bare.' }] }
const carries = (ctx, id, from) => inspectChange(ctx, id).agg.reviews.some((review) => review.inherited_from === from)

// A T0 project with a change over `scope`, work on `workFile`, rejected by the skeptic and cancelled.
function cancelledRejection(t, scope, workFile) {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const origin = openChange(dev, { title: 'The rejected change', reason: 'Testing the carry-over.', scope }).id
  project.write(workFile, 'work\n')
  recordWork(dev, origin, { summary: 'Did the work.', files: [workFile] })
  recordReview(project.agent('skeptic'), origin, REJECT)
  cancelChange(dev, origin, { reason: 'Start over.' })
  fs.rmSync(project.file(workFile))
  return { project, dev, origin }
}

test('C10 regression (fix5 item 1, D1): deleting the only shared file does not drop a carried rejection', (t) => {
  const { project, dev, origin } = cancelledRejection(t, ['code/a/**'], 'code/a/y.txt')
  project.write('code/a/x.txt', 'old\n')
  const next = openChange(dev, { title: 'Remove x files', reason: 'The owner asked for it again.', scope: ['**/x.txt'] }).id
  assert.ok(carries(dev, next, origin), 'code/a/** and **/x.txt share code/a/x.txt')
  fs.rmSync(project.file('code/a/x.txt'))
  recordWork(dev, next, { summary: 'Deleted it.', files: ['code/a/x.txt'] })
  recordReview(project.agent('peer'), next, { verdict: 'approve', reasoning: 'Looks fine.' })
  assert.ok(carries(dev, next, origin), 'deleting the shared file dropped the carried rejection')
  assert.equal(inspectChange(dev, next).report.status, 'rejected')
})

test('C10 regression (fix5 item 1): scopes that could share a path overlap with no file on disk at all', (t) => {
  const { dev, origin } = cancelledRejection(t, ['code/a/**'], 'code/a/y.txt')
  const next = openChange(dev, { title: 'Add z files', reason: 'The owner asked for it.', scope: ['**/z.txt'] }).id
  assert.ok(carries(dev, next, origin), 'code/a/** and **/z.txt could both name code/a/z.txt')
})

test('fix5 item 1: unrelated scopes still do not overlap', (t) => {
  const { dev, origin } = cancelledRejection(t, ['code/**'], 'code/y.txt')
  const docs = openChange(dev, { title: 'Docs only', reason: 'The owner asked for it.', scope: ['docs/**'] }).id
  assert.ok(!carries(dev, docs, origin), 'code/** and docs/** share no path')
})

test('fix5 item 1: globsIntersect decides from the globs alone, erring on the side of overlap', () => {
  const { globsIntersect } = manifest
  assert.equal(typeof globsIntersect, 'function')
  const yes = [
    ['code/a/**', '**/x.txt'],
    ['code', 'code/x.txt'],
    ['code/', 'code/deep/x'],
    ['code/*.md', 'code/*x*'], // two wildcard segments meet unless their literal ends rule it out (fix6 item 3)
    ['code/?/x', 'code/a/x'],
    ['a/**/b', 'a/c/d/b'],
    ['code/**.txt', 'code/a/b/c.txt'],
    ['**', 'docs/x.md'],
    ['./code/x.txt', 'code/x.txt'],
  ]
  const no = [
    ['code/**', 'docs/**'],
    ['code/a/**', 'code/b/**'],
    ['code/*.md', 'code/a.txt'],
    ['code/*.md', 'code/*.txt'], // different literal suffixes (fix6 item 3)
    ['code/?/x', 'code/ab/x'],
    ['docs/x.md', 'docs/y.md'],
  ]
  for (const [a, b] of yes) {
    assert.ok(globsIntersect(a, b), `${a} and ${b}`)
    assert.ok(globsIntersect(b, a), `${b} and ${a}`)
  }
  for (const [a, b] of no) {
    assert.ok(!globsIntersect(a, b), `${a} and ${b}`)
    assert.ok(!globsIntersect(b, a), `${b} and ${a}`)
  }
})

// ---------------------------------------------------------------------------------------------------------
// Item 2. sign and close refuse while verify fails for a change record.

const SIMULATED_CLOCK = /written with an overridden clock, which only a demo project may do/

// A T2 change ready for its signature, and a second change opened with an overridden clock (as FRANKEN_NOW does).
function readyWithBackdatedRecord(t) {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  proveAndReview(project, id, { dev })
  return {
    project,
    id,
    dev,
    backdate: () => openChange({ ...dev, clock: 'simulated' }, { title: 'Backdated', reason: 'Written with a pinned clock.', scope: ['docs/**'] }).id,
  }
}

test('sign regression (fix5 item 2): sign refuses with verify\'s message while a change record has an overridden clock', async (t) => {
  const { project, id, backdate } = readyWithBackdatedRecord(t)
  const other = backdate()
  const verified = verifyAll(project.base)
  const problem = verified.problems.find((item) => item.code === 'simulated-clock')
  assert.ok(problem, 'verify should reject the overridden clock')
  assert.match(problem.message, new RegExp(`^${other}#1: `))
  await assert.rejects(
    () => signChange(project.human('ana'), id, { as: 'ana' }),
    (error) => error.code === 'records-unverified' && error.message.includes(problem.message) && SIMULATED_CLOCK.test(error.message),
  )
  assert.equal(inspectChange(project.base, id).agg.signatures?.length ?? 0, 0)
})

test('close regression (fix5 item 2): close refuses while a change record has an overridden clock', async (t) => {
  const { project, id, dev, backdate } = readyWithBackdatedRecord(t)
  await signChange(project.human('ana'), id, { as: 'ana' })
  backdate()
  assert.throws(() => closeChange(dev, id, {}), (error) => error.code === 'records-unverified' && SIMULATED_CLOCK.test(error.message))
})

test('fix5 item 2: a demo project may hold an overridden clock, so close still works there', (t) => {
  const project = setup(t, { tier: 'T0', demo: true })
  const dev = project.agent('implementer')
  const pinned = { ...dev, clock: 'simulated' }
  const id = openChange(pinned, { title: 'Demo change', reason: 'A demo runs on a pinned clock.', scope: ['code/**'] }).id
  project.write('code/a.txt', 'a\n')
  recordWork(pinned, id, { summary: 'Wrote a.', files: ['code/a.txt'] })
  addEvidenceRun(pinned, id, { command: PASSING, title: 'Runs' })
  assert.equal(closeChange(pinned, id, {}).type, 'cr.closed')
})

// ---------------------------------------------------------------------------------------------------------
// Item 3. --base <name> means refs/remotes/<name> when it exists, whatever local branch shares the name.

function branchProject(t) {
  const project = setup(t, { tier: 'T1' })
  initGit(project.root)
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'baseline')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Branch-only change', reason: 'Never reached main.', scope: ['code/a.txt'] })
  commitAll(project.root, 'change on feature')
  return { project, dev, id }
}
// A remote-tracking origin/main at main, plus a local branch named origin/main. `collide` puts a record with the
// change's id but another first event on 'remote' (the fetched branch) or 'local' (the namesake).
function namesakes(project, id, collide) {
  git(project.root, 'branch', 'remote-copy', 'main')
  if (collide === 'remote') commitOnBranch(project.root, 'remote-copy', `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
  git(project.root, 'update-ref', 'refs/remotes/origin/main', git(project.root, 'rev-parse', 'remote-copy'))
  git(project.root, 'branch', 'origin/main', 'main')
  if (collide === 'local') commitOnBranch(project.root, 'origin/main', `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
}

test('renumber regression (fix5 item 3): --base origin/main means the remote-tracking branch, past a local namesake', (t) => {
  const { project, dev, id } = branchProject(t)
  namesakes(project, id, 'local')
  assert.throws(
    () => renumberChange(dev, id, { base: 'origin/main' }),
    (error) => error.code === 'no-collision' && /^origin\/main holds no CR-0001/.test(error.message) && !/is not the default branch \(origin\/main\)/.test(error.message),
  )
  assert.ok(fs.existsSync(project.file(`qms/change-control/${id}.jsonl`)), 'the forged local namesake decided a collision')
})

test('renumber regression (fix5 item 3): a real collision on the remote-tracking branch is renumbered with --base origin/main', (t) => {
  const { project, dev, id } = branchProject(t)
  namesakes(project, id, 'remote')
  const result = renumberChange(dev, id, { base: 'origin/main' })
  assert.equal(result.to, 'CR-0002')
  assert.equal(result.base, 'origin/main')
})

test('fix5 item 3: a local branch named origin/main alone is refused, and the refusal says what it is', (t) => {
  const { project, dev, id } = branchProject(t)
  git(project.root, 'branch', 'origin/main', 'main')
  assert.throws(
    () => renumberChange(dev, id, { base: 'origin/main' }),
    (error) => error.code === 'bad-base' && /"origin\/main" is the local branch refs\/heads\/origin\/main\. It is neither the default branch \(main\) nor a remote-tracking branch/.test(error.message),
  )
})

test('check regression (fix5 item 3): check --base origin/main reads the remote-tracking branch, past a local namesake', async (t) => {
  const { project, id } = branchProject(t)
  namesakes(project, id, 'local')
  const result = await checkAll(project.base, { base: 'origin/main' })
  assert.equal(result.base, 'refs/remotes/origin/main')
  assert.ok(!result.problems.some((problem) => problem.code === 'id-collision' || /renumber/.test(problem.message)), JSON.stringify(result.problems))
})

// ---------------------------------------------------------------------------------------------------------
// Item 4. SOP-001 states the limit of C10 the owner must decide.

test('fix5 item 4: SOP-001 names the open-rejection and replaced-approve limit within the line cap', templateOnly('the template\'s own documents'), () => {
  const text = fs.readFileSync(path.join(REPO, 'qms/procedures/SOP-001-change-control.md'), 'utf8')
  const limits = text.slice(text.indexOf('## Limits')).replace(/\s+/g, ' ')
  assert.match(limits, /carried only once its change is cancelled/)
  assert.match(limits, /blocks no other open change/)
  assert.match(limits, /later replaced by the same reviewer's reject still stops the carrying/)
  assert.ok(text.split('\n').length <= 140, 'counted as procedures.test.mjs counts')
})
