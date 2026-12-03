// Fix round 2026-12-02, engine-gates: regression tests for the evidence and review gates, the status text and
// the engine messages. Each test names the finding ids it answers (lens#index in the verification results).
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  addEvidenceNote,
  addEvidenceRun,
  addRequirement,
  assessRisk,
  inspectChange,
  openChange,
  recordDeviation,
  recordPlan,
  recordReview,
  recordWork,
  signChange,
} from '../lib/changes.mjs'
import { attestStatements } from '../lib/human.mjs'
import { buildState } from '../lib/state.mjs'
import { FAILING, PASSING, cli, defineAndBuild, makeProject, seedStatement } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(() => project.cleanup())
  return project
}
const gate = (project, id, key) => inspectChange(project.base, id).report.gates.find((item) => item.key === key)
const view = (project, id) => buildState(project.agent('reader')).changes.find((change) => change.id === id)

// T2 change with work recorded, and a statement to cite.
function t2Change(t, options = {}) {
  const project = setup(t, { tier: 'T2', ...options })
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  return { project, id, dev, statement }
}

test('M1 engine#1: at an executed-evidence tier, an inspection note does not clear a later failing run', async (t) => {
  const { project, id, dev } = t2Change(t)
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  recordReview(project.agent('skeptic'), id, { verdict: 'approve', reasoning: 'Re-ran the check.' })
  assert.equal(gate(project, id, 'evidence').status, 'done')
  addEvidenceRun(dev, id, { command: FAILING, covers: ['R1'] })
  addEvidenceNote(dev, id, { text: 'I looked again and it is fine.', result: 'pass', covers: ['R1'] })
  const evidence = gate(project, id, 'evidence')
  assert.equal(evidence.status, 'open')
  assert.match(evidence.missing.join('\n'), /CR-0001\.R1: its latest run, CR-0001\.E2, failed; only a later passing run clears it/)
  await assert.rejects(signChange(project.human('ana'), id, { as: 'ana' }), /latest run, CR-0001\.E2, failed/)
  // A later passing run clears it, and the approval recorded before the failure still counts.
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  assert.equal(gate(project, id, 'evidence').status, 'done')
  assert.equal(gate(project, id, 'review').status, 'done')
  await signChange(project.human('ana'), id, { as: 'ana' })
  assert.equal(inspectChange(project.base, id).report.status, 'approved')
})

test('M1 engine#1: at an executed-evidence tier a failed note or file is superseded only by a later passing run', (t) => {
  const { project, id, dev } = t2Change(t)
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  addEvidenceNote(dev, id, { text: 'The page looked wrong.', result: 'fail', covers: ['R1'] })
  addEvidenceNote(dev, id, { text: 'Now it looks right.', result: 'pass', covers: ['R1'] })
  assert.match(gate(project, id, 'evidence').missing.join('\n'), /CR-0001\.E2 failed and nothing later supersedes it \(at this tier only a later passing run does\)/)
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  assert.equal(gate(project, id, 'evidence').status, 'done')
})

test('M1 engine#1: below the executed tiers a later passing note still supersedes a failure', (t) => {
  const project = setup(t, { tier: 'T1' })
  const { id, dev } = defineAndBuild(project, { tier: 'T1' })
  addEvidenceNote(dev, id, { text: 'Broken.', result: 'fail', covers: ['R1'] })
  addEvidenceNote(dev, id, { text: 'Fixed and checked.', result: 'pass', covers: ['R1'] })
  assert.equal(gate(project, id, 'evidence').status, 'done')
})

test('references#3: an approval recorded before the evidence was complete does not count; a failing run after it shows', (t) => {
  const { project, id, dev } = t2Change(t)
  recordReview(project.agent('skeptic'), id, { verdict: 'approve', reasoning: 'Approved before any evidence existed.' })
  addEvidenceRun(dev, id, { command: FAILING, covers: ['R1'] })
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  assert.equal(gate(project, id, 'evidence').status, 'done')
  let review = gate(project, id, 'review')
  assert.equal(review.status, 'open')
  assert.match(review.missing.join('\n'), /CR-0001\.V1 was recorded before the evidence was complete, so it does not count; agent:skeptic reviews again/)
  recordReview(project.agent('skeptic'), id, { verdict: 'approve', reasoning: 'Read the passing run.' })
  assert.equal(gate(project, id, 'review').status, 'done')
  // A failure after the approval is shown in the review gate; a later passing re-run does not undo the approval.
  addEvidenceRun(dev, id, { command: FAILING, covers: ['R1'] })
  review = gate(project, id, 'review')
  assert.match(review.detail, /CR-0001\.E3 failed after the approval/)
  assert.equal(gate(project, id, 'evidence').status, 'open')
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  assert.equal(gate(project, id, 'review').status, 'done')
  assert.match(gate(project, id, 'review').detail, /E3 failed after the approval/)
  assert.match(view(project, id).gates.find((item) => item.key === 'review').detail, /E3 failed after the approval/)
})

test('references#4: an approval from an agent that did not say who it is does not count, and the command says so', (t) => {
  const { project, id, dev } = t2Change(t)
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  const run = cli(project, ['review', id, '--verdict', 'approve', '--reasoning', 'Looked fine.'], { actor: null, env: { FRANKEN_ACTOR: '' } })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /recorded as agent:unattributed, so this approval does not count at the review gate/)
  const review = gate(project, id, 'review')
  assert.equal(review.status, 'open')
  assert.match(review.missing.join('\n'), /CR-0001\.V1 was recorded by an agent that did not say who it is, so it does not count/)
  assert.equal(cli(project, ['gate', id, '--require', 'ready-for-approval']).status, 1)
  // The CLI writes with the real clock, so the named review goes through it too.
  assert.equal(cli(project, ['review', id, '--verdict', 'approve', '--reasoning', 'Re-ran the check.'], { actor: 'agent:skeptic' }).status, 0)
  assert.equal(cli(project, ['gate', id, '--require', 'ready-for-approval']).status, 0)
})

test('org#6: the review role comes from the reviewer\'s definition in org/agents', (t) => {
  const agents = [
    { id: 'content-writer', role: 'specialist', department: 'marketing' },
    { id: 'skeptic', role: 'verifier', department: 'quality' },
    { id: 'quality-director', role: 'director', department: 'quality' },
  ]
  const { project, id, dev } = t2Change(t, { agents })
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  assert.throws(() => recordReview(project.agent('content-writer'), id, { verdict: 'approve', reasoning: 'Looked fine.', role: 'skeptic' }), /content-writer is a specialist .* reviews as peer, not as skeptic/)
  recordReview(project.agent('content-writer'), id, { verdict: 'comment', reasoning: 'Reads well.' })
  recordReview(project.agent('skeptic'), id, { verdict: 'comment', reasoning: 'Tried to break it.' })
  recordReview(project.agent('quality-director'), id, { verdict: 'comment', reasoning: 'Checked the process.' })
  recordReview(project.agent('unlisted'), id, { verdict: 'comment', reasoning: 'No definition.' })
  assert.deepEqual(inspectChange(project.base, id).agg.reviews.map((review) => review.role), ['peer', 'skeptic', 'director', 'skeptic'])
})

test('requirements#10: a deviation with no corrective change shows in status until a change corrects it', (t) => {
  const { project, id } = t2Change(t)
  const dev = project.agent('implementer')
  recordDeviation(dev, id, { summary: 'The greeting was shown twice.', root_cause: 'No test for repeats.' })
  let item = buildState(project.agent('reader')).inbox.find((entry) => entry.kind === 'deviation')
  assert.ok(item)
  assert.match(item.title, /CR-0001\.D1: no change corrects this deviation yet/)
  assert.match(item.command, /\.\/franken open --corrects CR-0001/)
  openChange(dev, { title: 'Show the greeting once', reason: 'D1 of CR-0001.', scope: ['code/**'], corrects: id })
  item = buildState(project.agent('reader')).inbox.find((entry) => entry.kind === 'deviation')
  assert.equal(item, undefined)
})

test('engine#11: a bad --timeout-ms and a finding with no severity are refused with what to type', (t) => {
  const { project, id } = t2Change(t)
  for (const value of ['-1', '0.5', '0']) {
    const run = cli(project, ['evidence', 'run', id, '--covers', 'R1', '--timeout-ms', value, '--', PASSING])
    assert.equal(run.status, 2, `${value}: ${run.stderr}`)
    assert.match(run.stderr, /--timeout-ms is a whole number of milliseconds above 0/)
    assert.doesNotMatch(run.stderr, /RangeError|unexpected error/)
  }
  const run = cli(project, ['review', id, '--verdict', 'reject', '--reasoning', 'Broken.', '--finding', 'claim=x; proof=y'], { actor: 'agent:skeptic' })
  assert.equal(run.status, 2, run.stderr)
  assert.match(run.stderr, /finding 1 has no severity.*--finding "severity=major; claim=<what is wrong>; proof=<how you know>"/)
  assert.doesNotMatch(run.stderr, /data\.findings/)
})

test('engine#13 qms-docs#6 clean-clone#12: at T0 the next step names no requirement', (t) => {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Turn the lights on', reason: 'The owner wants the lights on at dusk.', scope: ['code/**'] })
  project.write('code/lights.txt', 'on\n')
  recordWork(dev, id, { summary: 'Wrote it.', files: ['code/lights.txt'] })
  const next = view(project, id).next_step
  assert.equal(next, `./franken evidence run ${id} -- <command that proves it>`)
  // Following it works.
  const run = cli(project, ['evidence', 'run', id, '--', PASSING])
  assert.equal(run.status, 0, run.stderr)
})

test('qms-docs#7: the next step names the requirement that actually lacks evidence', (t) => {
  const { project, id, dev } = t2Change(t, {})
  // A second requirement before work: retire nothing, just add R2 (it puts risk and plan out of date, so redo them).
  addRequirement(dev, id, { text: 'The greeting is in English.', acceptance: 'A run checks the word.', refs: ['test-std:1.1'] })
  assessRisk(dev, id, { items: [{ hazard: 'Wrong language', severity: 2, probability: 2, mitigation: 'A run checks it' }] })
  recordPlan(dev, id, { summary: 'Check both.', steps: ['run'], rollback: 'Delete the file.' })
  recordWork(dev, id, { summary: 'Checked the language.', files: ['code/hello.txt'] })
  assert.match(view(project, id).next_step, /evidence run CR-0001 --covers R1 --/)
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  assert.match(view(project, id).next_step, /evidence run CR-0001 --covers R2 --/)
  addEvidenceRun(dev, id, { command: FAILING, covers: ['R1'] })
  assert.match(view(project, id).next_step, /evidence run CR-0001 --covers R1 --/)
})

test('engine#14 qms-docs#8 clean-clone#13: at T3 status says approval needs two different people, neither an author', async (t) => {
  const project = setup(t, { tier: 'T3' })
  const { record, statement } = seedStatement(project)
  await attestStatements(project.human('luis'), record, { ids: [statement], as: 'luis' })
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Regulated change', reason: 'The owner asked for it in the kickoff.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id, { text: 'It works as asked.', acceptance: 'A run shows it.', sources: [statement] })
  await signChange(project.human('ana'), id, { as: 'ana', meaning: 'requirements-approval', method: 'typed' })
  assessRisk(dev, id, { items: [{ hazard: 'h', severity: 2, probability: 2, detectability: 2, mitigation: 'm' }] })
  recordPlan(dev, id, { summary: 's', steps: ['a'], rollback: 'undo' })
  project.write('code/x.txt', 'x\n')
  recordWork(dev, id, { summary: 'Did it.', files: ['code/x.txt'] })
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  recordReview(project.agent('skeptic'), id, { verdict: 'approve', reasoning: 'Re-ran it.' })
  const shown = view(project, id)
  assert.equal(shown.phase, 'approval')
  const approval = shown.gates.find((item) => item.key === 'approval')
  assert.match(approval.missing.join(), /needs an approval signature as owner and as quality, by two different people, neither of them an author of the work/)
  assert.equal(shown.next_step, './franken sign CR-0001', 'the next step is a command alone, so it can be copied')
  assert.equal(shown.next_note, 'Owner and quality sign as two different people, neither of them an author of the work.')
  const text = cli(project, ['status', id]).stdout
  assert.match(text, /two different people/)
})

test('qms-docs#11: --overall lower than the derived level needs --rationale', (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Change the data import', reason: 'The owner asked for a new import.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id, { text: 'The import keeps every row.', acceptance: 'A run counts the rows.', sources: [statement] })
  const items = [{ hazard: 'wrong data', severity: 5, probability: 5, mitigation: 'tests' }]
  assert.throws(() => assessRisk(dev, id, { items, overall: 'low' }), /--overall low is lower than high.*severity x probability = 25.*--rationale/)
  assert.equal(assessRisk(dev, id, { items, overall: 'low', rationale: 'Only test data is touched.' }).data.overall, 'low')
  assert.equal(assessRisk(dev, id, { items: [{ hazard: 'typo', severity: 1, probability: 1, mitigation: 'read it' }], overall: 'high' }).data.overall, 'high')
  const run = cli(project, ['risk', id, '--item', 'hazard=wrong data; severity=5; probability=5; mitigation=tests', '--overall', 'low'])
  assert.equal(run.status, 2, run.stderr)
})

test('qms-docs#15: classify --write warns when it lowers the tier', (t) => {
  const project = setup(t, { tier: 'T2' })
  const run = cli(project, ['classify', '--type', 'home-automation', '--write'], { actor: 'agent:quality-director' })
  assert.equal(run.status, 0, run.stderr)
  assert.match(run.stdout, /Warning: this lowers the project's tier from T2 to T0/)
  const same = cli(project, ['classify', '--write'], { actor: 'agent:quality-director' })
  assert.doesNotMatch(same.stdout, /lowers/)
})

test('clean-clone#9: the FMEA refusal says to add detectability', (t) => {
  const project = setup(t, { tier: 'T3' })
  const { record, statement } = seedStatement(project)
  return attestStatements(project.human('luis'), record, { ids: [statement], as: 'luis' }).then(() => {
    const dev = project.agent('implementer')
    const { id } = openChange(dev, { title: 'Regulated change', reason: 'The owner asked for it in the kickoff.', scope: ['code/**'], sources: [statement] })
    addRequirement(dev, id, { text: 'The import keeps every row.', acceptance: 'A run counts the rows.', sources: [statement] })
    assert.throws(() => assessRisk(dev, id, { items: [{ hazard: 'h', severity: 2, probability: 2, mitigation: 'm' }] }), /Missing on: K1\. Add detectability=<1-5> to each --item/)
  })
})

test('clean-clone#15: a T0 project is not told to verify clauses or register a signer', (t) => {
  const quiet = setup(t, { tier: 'T0', signers: [] })
  const titles = buildState(quiet.agent('reader')).inbox.map((item) => item.title)
  assert.ok(!titles.some((title) => /reference clause|No one can sign/.test(title)), titles.join('; '))
  // T2 still is: it traces requirements to clauses and needs a signature.
  const strict = setup(t, { tier: 'T2', signers: [] })
  const strictTitles = buildState(strict.agent('reader')).inbox.map((item) => item.title)
  assert.ok(strictTitles.some((title) => /reference clause/.test(title)), strictTitles.join('; '))
  assert.ok(strictTitles.includes('No one can sign yet'), strictTitles.join('; '))
  // T1 needs a signature, and shows only the clauses its open changes cite.
  const t1 = setup(t, { tier: 'T1', signers: [] })
  assert.ok(!buildState(t1.agent('reader')).inbox.some((item) => /reference clause/.test(item.title)))
  defineAndBuild(t1, { tier: 'T1' })
  const t1Titles = buildState(t1.agent('reader')).inbox.map((item) => item.title)
  assert.ok(t1Titles.includes('1 reference clause not verified by a human'), t1Titles.join('; '))
  assert.ok(t1Titles.includes('No one can sign yet'))
})

test('a standing failure is listed even when a later evidence id starts with its id (E1 and E12)', (t) => {
  const { project, id, dev } = t2Change(t)
  addEvidenceRun(dev, id, { command: 'node -e "process.exit(4)"' })
  for (let index = 0; index < 10; index += 1) addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  addEvidenceRun(dev, id, { command: FAILING, covers: ['R1'] })
  const missing = gate(project, id, 'evidence').missing.join('\n')
  assert.match(missing, /latest evidence, CR-0001\.E12, failed/)
  assert.match(missing, /CR-0001\.E1 failed and nothing later supersedes it/)
})
