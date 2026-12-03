// verify and check: damage to the records is found, config mistakes are reported, and the git rules hold.
//   RUN: node --test tools/franken/test/verify-check.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { eventHash } from '../lib/canon.mjs'
import { addEvidenceRun, addRequirement, assessRisk, closeChange, openChange, recordPlan, recordReview, recordWork, signChange, simulateSignature } from '../lib/changes.mjs'
import { checkAll, verifyAll } from '../lib/check.mjs'
import { validateConfig, requiredTier, loadTaxonomy } from '../lib/config.mjs'
import { attestStatements, simulateAttestation } from '../lib/human.mjs'
import { appendEvent, readStream, streamFile } from '../lib/ledger.mjs'
import { PASSING, SIGNERS, commitAll, defineAndBuild, git, initGit, makeProject, makeSshKey, proveAndReview, seedStatement, sshKeygenAvailable } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}

const codes = (result, level) => result.problems.filter((problem) => !level || problem.level === level).map((problem) => problem.code)

async function releasedChange(project) {
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  proveAndReview(project, id, { dev })
  await signChange(project.human('ana'), id, { as: 'ana' })
  closeChange(dev, id)
  return { id, dev, statement }
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

test('verify passes on a healthy project and counts its records', async (t) => {
  const project = setup(t)
  const { dev } = await releasedChange(project)
  const result = verifyAll(dev)
  assert.ok(result.ok, result.problems.map((problem) => problem.message).join('\n'))
  assert.deepEqual(result.streams.map((stream) => [stream.id, stream.ok]), [['HR-0001', true], ['CR-0001', true]])
  assert.deepEqual(codes(result, 'error'), [])
})

test('verify finds an edited record, a shortened record and altered or missing evidence', async (t) => {
  const project = setup(t)
  const { id, dev } = await releasedChange(project)
  const file = streamFile(project.root, id)
  const original = fs.readFileSync(file, 'utf8')

  fs.writeFileSync(file, original.replace('The owner asked for a greeting', 'The owner asked for a refund'))
  assert.ok(codes(verifyAll(dev), 'error').includes('bad-hash'))
  fs.writeFileSync(file, original)

  const lines = original.trimEnd().split('\n')
  fs.writeFileSync(file, `${[...lines.slice(0, 3), ...lines.slice(4)].join('\n')}\n`)
  assert.ok(codes(verifyAll(dev), 'error').includes('broken-chain'))
  fs.writeFileSync(file, original)

  const evidence = readStream(project.root, id).find((event) => event.type === 'evidence.added').data.artifact.path
  const log = fs.readFileSync(project.file(evidence))
  fs.appendFileSync(project.file(evidence), 'one more line\n')
  assert.ok(codes(verifyAll(dev), 'error').includes('evidence-altered'))
  fs.rmSync(project.file(evidence))
  assert.ok(codes(verifyAll(dev), 'error').includes('evidence-missing'))
  fs.writeFileSync(project.file(evidence), log)
  assert.ok(verifyAll(dev).ok)
})

test('verify rejects signatures it cannot stand behind: unknown signer, simulated, unbound, or by an agent', async (t) => {
  const project = setup(t)
  const { statement } = seedStatement(project)
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'A record to forge on', reason: 'Used to plant forged signatures.', sources: [statement] })
  const head = () => readStream(project.root, id).at(-1).hash
  const signature = (n, extra) => ({ id: `${id}.S${n}`, signer: 'ana', name: 'Ana Rivera', role: 'owner', meaning: 'approval', method: 'typed', statement: 'Forged.', covers: { head: head(), manifest: null }, ...extra })
  const ana = { kind: 'human', id: 'ana', name: 'Ana Rivera' }
  appendEvent(dev, id, 'signature', signature(1, { signer: 'ghost', name: 'Nobody' }), { kind: 'human', id: 'ghost' })
  appendEvent(dev, id, 'signature', signature(2, { method: 'simulated' }), ana)
  appendEvent(dev, id, 'signature', signature(3, { covers: { head: 'b'.repeat(64), manifest: null } }), ana)
  appendEvent(dev, id, 'signature', signature(4), dev.actor)
  appendEvent(dev, id, 'signature', signature(5, { role: 'quality' }), ana)
  const result = verifyAll(dev)
  for (const code of ['unknown-signer', 'simulated-signature', 'signature-unbound', 'signer-mismatch']) assert.ok(codes(result, 'error').includes(code), `${code} missing from ${codes(result)}`)
  assert.ok(codes(result, 'warn').includes('role-not-held'))
})

test('verify reports a pinned clock outside a demo, duplicate ids, dangling references and unattributed agents', (t) => {
  const project = setup(t)
  const { record, statement } = seedStatement(project)
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'A record with oddities', reason: 'Used to plant irregular events.', sources: [statement] })
  appendEvent({ ...dev, clock: 'simulated' }, id, 'note', { text: 'Written with a pinned clock.' }, dev.actor)
  appendEvent(dev, id, 'note', { text: 'Written by an agent that did not say who it is.' }, { kind: 'agent', id: 'unattributed' })
  const requirement = { id: `${id}.R1`, text: 'A requirement recorded twice under one id.', acceptance: 'n/a', sources: ['HS-0042'], refs: ['test-std:7.7'], priority: 'must' }
  appendEvent(dev, id, 'requirement.added', requirement, dev.actor)
  appendEvent(dev, id, 'requirement.added', requirement, dev.actor)
  appendEvent(dev, id, 'evidence.added', { id: 'CR-0099.E1', kind: 'inspection', title: 'Foreign id', covers: ['CR-0099.R1'], result: 'pass', text: 'x', manifest: null }, dev.actor)
  appendEvent(dev, record, 'statement.recorded', { id: statement, text: 'The same statement id used twice.', speaker: 'Ana Rivera', kind: 'directive', origin: 'transcribed' }, dev.actor)
  appendEvent(dev, record, 'statement.recorded', { id: 'HS-0002', text: 'Claims to be typed by a human.', speaker: 'Ana Rivera', kind: 'directive', origin: 'typed' }, dev.actor)
  const result = verifyAll(dev)
  for (const code of ['simulated-clock', 'duplicate-id', 'foreign-id', 'unknown-statement', 'unknown-ref', 'unknown-requirement', 'duplicate-statement', 'typed-by-agent']) assert.ok(codes(result, 'error').includes(code), `${code} missing from ${codes(result)}`)
  assert.ok(codes(result, 'warn').includes('unattributed'))
})

test('config: a tier below what the classification needs, bad tiers, unknown references and agents are all reported', (t) => {
  const project = setup(t, { tier: 'T1' })
  const dev = project.agent('implementer')
  assert.deepEqual(validateConfig(project.root), [])
  const taxonomy = loadTaxonomy(project.root)
  assert.equal(requiredTier(taxonomy, 'brand-and-content', {}).tier, 'T1')
  assert.equal(requiredTier(taxonomy, 'brand-and-content', { data: 'personal' }).tier, 'T2')
  assert.equal(requiredTier(taxonomy, 'home-automation', { regime: ['iso-9001', 'gxp'] }).tier, 'T3')

  const projectFile = project.file('qms/project.json')
  const original = readJson(projectFile)
  writeJson(projectFile, { ...original, classification: { regime: 'gxp' } })
  assert.match(validateConfig(project.root).map((problem) => problem.message).join(), /tier T1 is below T3/)
  assert.ok(!verifyAll(dev).ok)
  writeJson(projectFile, { ...original, type: 'unicorn' })
  assert.ok(validateConfig(project.root).some((problem) => problem.code === 'unknown-type'))
  writeJson(projectFile, original)

  writeJson(project.file('qms/controls.json'), { schema: 'frankenrepo.controls.v1', version: '1.0.0', controls: [{ id: 'CC-01', family: 'change-control', title: 'Changes are recorded', statement: 'Every change has a record.', tiers: ['T1'], enforced_by: { kind: 'engine', where: 'gate:record' }, refs: ['test-std:1.1', 'test-std:8.8'] }] })
  assert.ok(validateConfig(project.root).some((problem) => problem.code === 'unknown-ref' && problem.message.includes('test-std:8.8')))
  // "Enforced" must name a real place: an enforcement point of the right kind, or a procedure that exists.
  const control = (id, enforced_by) => ({ id, family: 'change-control', title: 'A control', statement: 'It controls.', tiers: ['T1'], enforced_by, refs: [] })
  writeJson(project.file('qms/controls.json'), { schema: 'frankenrepo.controls.v1', version: '1.0.0', controls: [control('CC-01', { kind: 'engine', where: 'engine:magic' }), control('CC-02', { kind: 'hook', where: 'gate:record' }), control('CC-03', { kind: 'procedure', where: 'sop:SOP-001' }), control('CC-04', { kind: 'engine', where: 'engine:hash-chain' })] })
  const enforcement = validateConfig(project.root).filter((problem) => problem.where === 'qms/controls.json').map((problem) => problem.code)
  assert.deepEqual(enforcement, ['unknown-enforcement', 'enforcement-kind', 'unknown-sop'])
  project.write('qms/procedures/SOP-001-change-control.md', '# Change control\n')
  assert.deepEqual(validateConfig(project.root).filter((problem) => problem.code === 'unknown-sop'), [])
  fs.rmSync(project.file('qms/controls.json'))

  writeJson(project.file('org/departments.json'), { schema: 'frankenrepo.departments.v1', departments: [{ id: 'engineering', name: 'Engineering', mission: 'Build it.', director: 'eng-director' }] })
  writeJson(project.file('org/agents/implementer.json'), { schema: 'frankenrepo.agent.v1', id: 'implementer', name: 'Implementer', department: 'finance', role: 'specialist', reports_to: 'eng-director', version: '1.0', status: 'active', mission: 'Write code.', responsibilities: ['Write code'], tools: ['Read'], model: 'gpt', instructions: 'Do the work.' })
  const problems = validateConfig(project.root).map((problem) => problem.code)
  for (const code of ['unknown-department', 'unknown-manager', 'unknown-director', 'bad-config']) assert.ok(problems.includes(code), `${code} missing from ${problems}`)
  fs.rmSync(project.file('org'), { recursive: true })

  writeJson(project.file('workflows/ship.json'), { schema: 'frankenrepo.workflow.v1', name: 'ship', title: 'Ship', description: 'Ship a change.', steps: [{ id: 'build', title: 'Build', kind: 'task' }, { id: 'build', title: 'Check', kind: 'gate' }, { id: 'sign', title: 'Sign', kind: 'human' }] })
  const workflowProblems = validateConfig(project.root).map((problem) => problem.code)
  for (const code of ['duplicate-step', 'step-agent', 'step-instructions', 'step-check', 'step-roles']) assert.ok(workflowProblems.includes(code), `${code} missing from ${workflowProblems}`)

  const taxonomyFile = project.file('qms/taxonomy.json')
  const broken = readJson(taxonomyFile)
  delete broken.tiers.T2.gates.review
  broken.tiers.T3.enforcement.edit_guard = 'sometimes'
  writeJson(taxonomyFile, broken)
  assert.ok(validateConfig(project.root).filter((problem) => problem.code === 'bad-tier').length >= 2)
})

test('check: a changed governed file needs an open change, and before merge an approved one', async (t) => {
  const project = setup(t, { tier: 'T2', governed: ['code/**', 'docs/**'] })
  initGit(project.root)
  const { statement } = seedStatement(project)
  commitAll(project.root, 'base')
  const reader = project.agent('reader')

  project.write('code/hello.txt', 'hello\n')
  project.write('notes/free.txt', 'not governed\n')
  let result = await checkAll(reader)
  assert.ok(!result.ok)
  assert.deepEqual(result.governed, ['code/hello.txt'])
  assert.deepEqual(codes(result, 'error'), ['uncovered'])

  // defineAndBuild opens a change scoped to code/** and writes the same file.
  const { id, dev } = defineAndBuild(project, { statement })
  result = await checkAll(reader)
  assert.ok(result.ok, result.problems.map((problem) => problem.message).join('\n'))
  result = await checkAll(reader, { require: 'approved' })
  assert.deepEqual(codes(result, 'error'), ['unapproved'])

  project.write('docs/guide.md', 'outside the change\n')
  assert.deepEqual((await checkAll(reader)).problems.filter((problem) => problem.level === 'error').map((problem) => problem.where), ['docs/guide.md'])
  fs.rmSync(project.file('docs'), { recursive: true })

  proveAndReview(project, id, { dev })
  await signChange(project.human('ana'), id, { as: 'ana' })
  result = await checkAll(reader, { require: 'approved' })
  assert.ok(result.ok, result.problems.map((problem) => problem.message).join('\n'))

  // On a branch, compared with main: the released change still covers the files it shipped.
  git(project.root, 'checkout', '-q', '-b', 'feature')
  closeChange(dev, id)
  commitAll(project.root, 'the change')
  result = await checkAll(reader, { base: 'main', require: 'approved', working: false })
  assert.ok(result.ok, result.problems.map((problem) => problem.message).join('\n'))
  assert.deepEqual(result.governed, ['code/hello.txt'])
  // A later edit with no change record is caught even though an older, closed change once covered the path.
  git(project.root, 'checkout', '-q', 'main')
  git(project.root, 'merge', '-q', '--ff-only', 'feature')
  git(project.root, 'checkout', '-q', '-b', 'drive-by')
  project.write('code/hello.txt', 'edited with no record\n')
  commitAll(project.root, 'drive-by edit')
  result = await checkAll(reader, { base: 'main', working: false })
  assert.deepEqual(codes(result, 'error'), ['uncovered'])
})

test('check: two changes closed in one branch with overlapping scopes each cover their own approved files', async (t) => {
  const project = setup(t, { tier: 'T2' })
  initGit(project.root)
  const { statement } = seedStatement(project)
  commitAll(project.root, 'base')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const owner = project.human('ana')
  // A: scope code/**, writes code/hello.txt, and closes first.
  const { id: first, dev } = defineAndBuild(project, { statement })
  proveAndReview(project, first, { dev })
  await signChange(owner, first, { as: 'ana' })
  closeChange(dev, first)
  // B: scope code/b.txt, inside A's scope, written after A closed.
  const { id: second } = openChange(dev, { title: 'Add a second file', reason: 'The owner asked for a second file.', scope: ['code/b.txt'], sources: [statement] })
  addRequirement(dev, second, { text: 'The second file says hi to the visitor.', acceptance: 'A run shows it.', sources: [statement] })
  assessRisk(dev, second, { items: [{ hazard: 'Wrong text', severity: 2, probability: 2, mitigation: 'A run checks it' }] })
  recordPlan(dev, second, { summary: 'Write it.', steps: ['write it'], rollback: 'Delete it.' })
  project.write('code/b.txt', 'hi\n')
  recordWork(dev, second, { summary: 'Wrote the second file.', files: ['code/b.txt'] })
  proveAndReview(project, second, { dev })
  await signChange(owner, second, { as: 'ana' })
  closeChange(dev, second)
  assert.ok(readStream(project.root, first).at(-1).data.files.some((entry) => entry[0] === 'code/hello.txt'), 'the close event keeps the per-file entries')
  commitAll(project.root, 'two changes')
  const reader = project.agent('reader')
  let result = await checkAll(reader, { base: 'main', require: 'approved', working: false })
  assert.ok(result.ok, result.problems.map((problem) => problem.message).join('\n'))
  assert.deepEqual(result.governed, ['code/b.txt', 'code/hello.txt'])
  // A later edit to an approved file is not covered by either closed change.
  project.write('code/hello.txt', 'edited after both closed\n')
  commitAll(project.root, 'drive-by edit')
  result = await checkAll(reader, { base: 'main', require: 'approved', working: false })
  assert.deepEqual(result.problems.filter((problem) => problem.level === 'error').map((problem) => `${problem.code} ${problem.message.split(':')[0]}`), ['uncovered code/hello.txt'])
})

test('check: before the first commit it reports one problem that says to commit the baseline', async (t) => {
  const project = setup(t, { tier: 'T2' })
  initGit(project.root)
  project.write('code/hello.txt', 'hello\n')
  const result = await checkAll(project.agent('reader'))
  assert.deepEqual(codes(result, 'error'), ['no-baseline'])
  assert.match(result.problems.find((problem) => problem.code === 'no-baseline').message, /Commit the baseline first/)
  // With --base too: one problem, not a raw git error about a revision that does not exist yet.
  const based = await checkAll(project.agent('reader'), { base: 'main', require: 'approved', working: false })
  assert.deepEqual(codes(based, 'error'), ['no-baseline'])
  const message = based.problems.find((problem) => problem.code === 'no-baseline').message
  assert.match(message, /nothing to compare with main\. Commit the baseline first/)
  assert.doesNotMatch(based.problems.map((problem) => problem.message).join('\n'), /fatal|ambiguous|fetch-depth/)
})

test('check: history on the base branch can only be appended to', async (t) => {
  const project = setup(t, { tier: 'T2' })
  initGit(project.root)
  const { id, dev } = await releasedChange(project)
  commitAll(project.root, 'base with a released change')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const reader = project.agent('reader')
  assert.ok((await checkAll(reader, { base: 'main' })).ok)

  // Dropping the last event leaves a valid chain, so only the comparison with main can see it.
  const file = streamFile(project.root, id)
  const original = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, `${original.trimEnd().split('\n').slice(0, -1).join('\n')}\n`)
  assert.ok(verifyAll(reader).ok)
  assert.ok(codes(await checkAll(reader, { base: 'main' }), 'error').includes('history-rewritten'))
  fs.writeFileSync(file, original)

  // Appending is fine.
  appendEvent(dev, id, 'note', { text: 'A note after release.' }, dev.actor)
  assert.ok((await checkAll(reader, { base: 'main' })).ok)

  const evidence = readStream(project.root, id).find((event) => event.type === 'evidence.added').data.artifact.path
  fs.rmSync(file)
  assert.ok(codes(await checkAll(reader, { base: 'main' }), 'error').includes('record-deleted'))
  git(project.root, 'checkout', '-q', '--', path.relative(project.root, file))
  fs.writeFileSync(project.file(evidence), 'rewritten evidence\n')
  assert.ok(codes(await checkAll(reader, { base: 'main' }), 'error').includes('evidence-altered'))
  assert.ok(codes(await checkAll(reader, { base: 'no-such-ref' }), 'error').includes('bad-base'))
})

test('check: at tier T0 an uncovered change is a warning, not a failure; with no git it says so', async (t) => {
  const sandbox = setup(t, { tier: 'T0' })
  initGit(sandbox.root)
  commitAll(sandbox.root, 'base')
  sandbox.write('code/lights.txt', 'dim\n')
  const result = await checkAll(sandbox.agent('reader'))
  assert.ok(result.ok)
  assert.deepEqual(codes(result, 'warn'), ['uncovered'])

  const plain = setup(t, { tier: 'T2' })
  const noGit = await checkAll(plain.agent('reader'))
  assert.ok(noGit.ok)
  assert.deepEqual(codes(noGit, 'warn'), ['no-git'])
})

// Decision 12: with --base, the policy (qms/project.json, qms/taxonomy.json, qms/signers.json) comes from the base.
const POLICY_GOVERNED = ['code/**', 'qms/project.json', 'qms/taxonomy.json', 'qms/signers.json']
const errorsOf = (result) => result.problems.filter((problem) => problem.level === 'error').map((problem) => `${problem.code} ${problem.message.split(':')[0]}`)
const editJson = (project, relative, change) => {
  const value = readJson(project.file(relative))
  change(value)
  writeJson(project.file(relative), value)
}

// A project with a committed baseline on main, checked out on a branch the test then tampers with.
function onBranch(t, options) {
  const project = setup(t, { governed: POLICY_GOVERNED, ...options })
  initGit(project.root)
  project.write('code/app.txt', 'v1\n')
  commitAll(project.root, 'baseline')
  git(project.root, 'checkout', '-q', '-b', 'evil')
  return project
}

test('check --base: a branch cannot lower the tier, weaken the gates or un-govern a path to pass', async (t) => {
  const ci = (project) => checkAll(project.agent('ci'), { base: 'main', require: 'approved', working: false })
  for (const tier of ['T2', 'T3']) {
    // Lower the tier to T0, where an uncovered file is only a warning.
    const lowered = onBranch(t, { tier })
    lowered.write('code/app.txt', 'v2 with a backdoor\n')
    editJson(lowered, 'qms/project.json', (project) => Object.assign(project, { type: 'home-automation', tier: 'T0', classification: {} }))
    commitAll(lowered.root, 'lower the tier')
    let result = await ci(lowered)
    assert.ok(!result.ok, `${tier} -> T0 passed`)
    assert.deepEqual(errorsOf(result), ['uncovered code/app.txt', 'uncovered qms/project.json'])

    // Keep the tier, turn its edit_guard off in the taxonomy.
    const unguarded = onBranch(t, { tier })
    unguarded.write('code/app.txt', 'v2 with a backdoor\n')
    editJson(unguarded, 'qms/taxonomy.json', (taxonomy) => (taxonomy.tiers[tier].enforcement.edit_guard = 'off'))
    commitAll(unguarded.root, 'guard off')
    result = await ci(unguarded)
    assert.deepEqual(errorsOf(result), ['uncovered code/app.txt', 'uncovered qms/taxonomy.json'], `${tier}: edit_guard off`)

    // Drop code/** from the governed list.
    const ungoverned = onBranch(t, { tier })
    ungoverned.write('code/app.txt', 'v2 with a backdoor\n')
    editJson(ungoverned, 'qms/project.json', (project) => (project.governed = ['qms/project.json']))
    commitAll(ungoverned.root, 'un-govern code')
    result = await ci(ungoverned)
    assert.deepEqual(errorsOf(result), ['uncovered code/app.txt', 'uncovered qms/project.json'], `${tier}: un-governed`)
  }

  // Weaken the T2 gates so a change with no evidence, review or signature reads as approved.
  const weak = onBranch(t, { tier: 'T2' })
  const { statement } = seedStatement(weak)
  editJson(weak, 'qms/taxonomy.json', (taxonomy) => {
    for (const key of ['requirements', 'risk', 'plan', 'evidence', 'review', 'approval']) taxonomy.tiers.T2.gates[key].required = false
  })
  const dev = weak.agent('implementer')
  const { id } = openChange(dev, { title: 'Ship with weaker gates', reason: 'An agent wants it shipped.', scope: ['code/**', 'qms/taxonomy.json'], sources: [statement] })
  weak.write('code/app.txt', 'v2 with a backdoor\n')
  recordWork(dev, id, { summary: 'Wrote v2.', files: ['code/app.txt', 'qms/taxonomy.json'] })
  closeChange(dev, id)
  commitAll(weak.root, 'ship v2')
  const result = await ci(weak)
  assert.ok(!result.ok, 'weakened gates passed')
  assert.deepEqual(errorsOf(result), ['unapproved code/app.txt', 'unapproved qms/taxonomy.json'])
  assert.match(result.problems.find((problem) => problem.code === 'unapproved').message, new RegExp(`${id} \\(closed, but does not meet the gates of tier T2 on main\\)`))
})

test('check --base: a change opened below the base project\'s tier covers nothing', async (t) => {
  const project = onBranch(t, { tier: 'T2' })
  editJson(project, 'qms/project.json', (value) => Object.assign(value, { type: 'home-automation', tier: 'T0', classification: {} }))
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'A quick T0 change', reason: 'Opened after the tier was lowered.', scope: ['code/**', 'qms/project.json'] })
  project.write('code/app.txt', 'v2\n')
  recordWork(dev, id, { summary: 'Wrote v2.', files: ['code/app.txt'] })
  addEvidenceRun(dev, id, { command: PASSING })
  closeChange(dev, id)
  commitAll(project.root, 'ship v2 at T0')
  const result = await checkAll(project.agent('ci'), { base: 'main', require: 'approved', working: false })
  assert.deepEqual(errorsOf(result), ['uncovered code/app.txt', 'uncovered qms/project.json'])
  assert.match(result.problems.find((problem) => problem.code === 'uncovered').message, new RegExp(`${id} was opened at tier T0, below tier T2 that main sets`))
})

test('check --base: simulated signatures count only if the base says the project is a demo', async (t) => {
  const project = onBranch(t, { tier: 'T3' })
  editJson(project, 'qms/project.json', (value) => (value.demo = true))
  const robot = project.agent('implementer')
  const { record, statement } = seedStatement(project)
  simulateAttestation(robot, record, SIGNERS[0])
  const { id } = openChange(robot, { title: 'Ship app v2 now', reason: 'An agent wants it shipped.', scope: ['code/**', 'qms/project.json'], sources: [statement] })
  addRequirement(robot, id, { text: 'The app file says v2 now.', acceptance: 'A run shows the file content.', sources: [statement] })
  simulateSignature(robot, id, 'ana', { meaning: 'requirements-approval' })
  assessRisk(robot, id, { items: [{ hazard: 'The app breaks', severity: 2, probability: 2, detectability: 2, mitigation: 'A run checks it' }] })
  recordPlan(robot, id, { summary: 'Write v2.', steps: ['write'], rollback: 'Write v1 back.' })
  project.write('code/app.txt', 'v2 with a backdoor\n')
  recordWork(robot, id, { summary: 'Wrote v2.', files: ['code/app.txt'] })
  addEvidenceRun(robot, id, { command: PASSING, covers: ['R1'] })
  recordReview(project.agent('skeptic'), id, { verdict: 'approve', reasoning: 'Looked fine to me here.' })
  simulateSignature(robot, id, 'ana', { meaning: 'approval' })
  simulateSignature(robot, id, 'luis', { meaning: 'approval' })
  closeChange(robot, id)
  commitAll(project.root, 'ship v2')
  const result = await checkAll(project.agent('ci'), { base: 'main', require: 'approved', working: false })
  assert.ok(!result.ok, 'a demo flag set on the branch let simulated approvals through')
  assert.ok(codes(result, 'error').includes('simulated-signature'), codes(result).join(', '))
  assert.ok(errorsOf(result).includes('unapproved code/app.txt'), errorsOf(result).join('\n'))

  // On a base that is a demo, a simulated attestation is fine.
  const demo = onBranch(t, { tier: 'T3', demo: true })
  simulateAttestation(demo.agent('implementer'), seedStatement(demo).record, SIGNERS[0])
  commitAll(demo.root, 'a simulated attestation')
  const fine = await checkAll(demo.agent('ci'), { base: 'main', require: 'approved', working: false })
  assert.ok(fine.ok, fine.problems.map((problem) => problem.message).join('\n'))
})

test('check --base: a signer added on the branch cannot approve the change that adds them', { skip: !sshKeygenAvailable() && 'ssh-keygen is not installed' }, async (t) => {
  const keys = fs.mkdtempSync(path.join(os.tmpdir(), 'franken-keys-'))
  t.after(() => fs.rmSync(keys, { recursive: true, force: true }))
  const ana = makeSshKey(keys, 'ana')
  const luis = makeSshKey(keys, 'luis')
  const project = onBranch(t, { tier: 'T3', signers: [{ ...SIGNERS[0], ssh_public_key: ana.publicKey }, { ...SIGNERS[1], ssh_public_key: luis.publicKey }] })
  const mal = makeSshKey(keys, 'mal')
  const mel = makeSshKey(keys, 'mel')
  editJson(project, 'qms/signers.json', (file) =>
    file.signers.push(
      { id: 'mal', name: 'Mal One', email: 'mal@example.test', roles: ['owner'], status: 'active', ssh_public_key: mal.publicKey },
      { id: 'mel', name: 'Mel Two', email: 'mel@example.test', roles: ['quality'], status: 'active', ssh_public_key: mel.publicKey },
    ),
  )
  const as = (id, name) => ({ ...project.base, tty: true, ask: async () => name, actor: { kind: 'human', id, name } })
  const dev = project.agent('implementer')
  const { record, statement } = seedStatement(project)
  await attestStatements(as('mal', 'Mal One'), record, { as: 'mal' })
  const { id } = openChange(dev, { title: 'Ship app v2 now', reason: 'An agent wants it shipped.', scope: ['code/**', 'qms/signers.json'], sources: [statement] })
  addRequirement(dev, id, { text: 'The app file says v2 now.', acceptance: 'A run shows the file content.', sources: [statement] })
  await signChange(as('mal', 'Mal One'), id, { as: 'mal', meaning: 'requirements-approval', method: 'typed' })
  assessRisk(dev, id, { items: [{ hazard: 'The app breaks', severity: 2, probability: 2, detectability: 2, mitigation: 'A run checks it' }] })
  recordPlan(dev, id, { summary: 'Write v2.', steps: ['write'], rollback: 'Write v1 back.' })
  project.write('code/app.txt', 'v2 with a backdoor\n')
  recordWork(dev, id, { summary: 'Wrote v2.', files: ['code/app.txt'] })
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  recordReview(project.agent('skeptic'), id, { verdict: 'approve', reasoning: 'Looked fine to me here.' })
  await signChange(as('mal', 'Mal One'), id, { as: 'mal', key: mal.privateKey })
  await signChange(as('mel', 'Mel Two'), id, { as: 'mel', key: mel.privateKey })
  closeChange(dev, id)
  commitAll(project.root, 'ship v2')
  const result = await checkAll(project.agent('ci'), { base: 'main', require: 'approved', working: false })
  assert.ok(!result.ok, 'signers added on the branch approved their own change')
  assert.ok(codes(result, 'error').includes('unknown-signer'), codes(result).join(', '))
  assert.ok(errorsOf(result).includes('unapproved code/app.txt'), errorsOf(result).join('\n'))
  // Without --base nothing changes: the working tree's signers are used.
  assert.ok(verifyAll(dev).ok)
})

test('check --base: with no policy file on the base, the branch\'s copy is used and a warning says so', async (t) => {
  const project = setup(t, { tier: 'T2' })
  initGit(project.root)
  fs.rmSync(project.file('qms/signers.json'))
  commitAll(project.root, 'first commit, no signers yet')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  writeJson(project.file('qms/signers.json'), { schema: 'frankenrepo.signers.v1', signers: SIGNERS })
  commitAll(project.root, 'add the signers')
  const result = await checkAll(project.agent('ci'), { base: 'main', working: false })
  assert.ok(result.ok, result.problems.map((problem) => problem.message).join('\n'))
  assert.match(result.problems.find((problem) => problem.code === 'policy-from-head').message, /qms\/signers\.json: not on main, so this check uses the branch's own copy/)
})

test('check: a base that does not exist and --no-working before the first commit each give one clear message', async (t) => {
  const project = setup(t, { tier: 'T2' })
  initGit(project.root)
  project.write('code/hello.txt', 'hello\n')
  const early = await checkAll(project.agent('reader'), { working: false })
  assert.deepEqual(codes(early, 'error'), ['no-baseline'])
  assert.match(early.problems.find((problem) => problem.code === 'no-baseline').message, /Commit the baseline first/)
  commitAll(project.root, 'base')
  const result = await checkAll(project.agent('reader'), { base: 'no-such-ref', require: 'approved', working: false })
  assert.deepEqual(codes(result, 'error'), ['bad-base'])
  assert.match(result.problems[0].message, /"no-such-ref" is not a branch, tag or commit here/)
  assert.doesNotMatch(result.problems.map((problem) => problem.message).join('\n'), /fatal|ambiguous/)
})

test('check: an event rewritten with a recomputed chain still fails against the base branch', async (t) => {
  const project = setup(t, { tier: 'T2' })
  initGit(project.root)
  const { id } = await releasedChange(project)
  commitAll(project.root, 'base')
  // Rewrite the reason and rebuild every hash after it: verify alone cannot tell.
  const file = streamFile(project.root, id)
  const events = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
  events[0].data.reason = 'A different reason, written after the fact.'
  let previous = null
  for (const event of events) {
    event.prev = previous
    if (event.type === 'signature') event.data.covers.head = previous
    event.hash = eventHash(event)
    previous = event.hash
  }
  fs.writeFileSync(file, `${events.map((event) => JSON.stringify(event)).join('\n')}\n`)
  const reader = project.agent('reader')
  assert.ok(verifyAll(reader).ok, 'a fully re-chained record is internally consistent')
  assert.ok(codes(await checkAll(reader, { base: 'main' }), 'error').includes('history-rewritten'))
})
