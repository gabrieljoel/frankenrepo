// Change control, tier by tier: what each tier demands, in what order, and what makes an approval go stale.
//   RUN: node --test tools/franken/test/change-control.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  addEvidenceFile,
  addEvidenceNote,
  addEvidenceRun,
  addNote,
  addRequirement,
  assessRisk,
  cancelChange,
  changeScope,
  closeChange,
  inspectChange,
  openChange,
  recordDeviation,
  recordPlan,
  recordReview,
  recordWork,
  retireRequirement,
  signChange,
  simulateSignature,
} from '../lib/changes.mjs'
import { verifyAll } from '../lib/check.mjs'
import { simulateAttestation } from '../lib/human.mjs'
import { FAILING, PASSING, defineAndBuild, makeProject, proveAndReview, seedStatement } from './helpers.mjs'

const gate = (project, id, key) => inspectChange(project.agent('reader'), id).report.gates.find((item) => item.key === key)
const status = (project, id) => inspectChange(project.agent('reader'), id).report.status
const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}

test('T0 sandbox: a reason, the work, one check, and it closes with no signature', (t) => {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Dim the porch light', reason: 'It is too bright at night.' })
  assert.equal(status(project, id), 'in-progress')
  assert.throws(() => closeChange(dev, id), /not ready to close/)
  assert.throws(() => addEvidenceNote(dev, id, { text: 'Looked.', result: 'pass' }), /no recorded work yet/)
  recordWork(dev, id, { summary: 'Lowered the brightness to 40%.' })
  assert.throws(() => closeChange(dev, id), /Verification evidence/)
  addEvidenceNote(dev, id, { text: 'Stood on the porch after dark: it no longer glares.', result: 'pass' })
  assert.equal(status(project, id), 'approved')
  closeChange(dev, id, { note: 'Done.' })
  assert.equal(status(project, id), 'released')
  assert.throws(() => recordWork(dev, id, { summary: 'One more tweak.' }), /is closed/)
  assert.ok(verifyAll(dev).ok)
})

test('T1 standard: no work before a requirement with an acceptance criterion; evidence per requirement; one approval', async (t) => {
  const project = setup(t, { tier: 'T1' })
  const dev = project.agent('implementer')
  const owner = project.human('ana')
  const { id } = openChange(dev, { title: 'Rewrite the headline', reason: 'The current headline does not name the offer.', kind: 'content', scope: ['code/**'] })
  assert.throws(() => recordWork(dev, id, { summary: 'Rewrote it.' }), /Requirements: needs at least 1 requirement/)
  addRequirement(dev, id, { text: 'The headline names the offer in plain words.' })
  assert.throws(() => recordWork(dev, id, { summary: 'Rewrote it.' }), /R1 has no acceptance criterion/)
  retireRequirement(dev, id, { requirement: 'R1', reason: 'Replaced by a version with an acceptance criterion.' })
  addRequirement(dev, id, { text: 'The headline names the offer in plain words.', acceptance: 'The owner reads it and can say what is being sold.' })
  // Risk and plan are optional at T1 but still recordable.
  assert.equal(gate(project, id, 'risk').status, 'na')
  project.write('code/headline.txt', 'Hand off one job, free.\n')
  recordWork(dev, id, { summary: 'Rewrote the headline.', files: ['code/headline.txt'] })
  await assert.rejects(signChange(owner, id, { as: 'ana' }), /R2 has no current evidence/)
  addEvidenceNote(dev, id, { text: 'Read the page: the headline names the offer.', result: 'pass', covers: ['R2'] })
  assert.equal(gate(project, id, 'review').status, 'na')
  assert.throws(() => closeChange(dev, id), /Human approval/)
  const signed = await signChange(owner, id, { as: 'ana' })
  assert.deepEqual([signed.meaning, signed.role, signed.method], ['approval', 'owner', 'typed'])
  assert.equal(status(project, id), 'approved')
  closeChange(dev, id)
  assert.equal(status(project, id), 'released')
  assert.ok(verifyAll(dev).ok)
})

test('T2 controlled: trace, risk and plan before work; executed evidence; an independent review; then the signature', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const dev = project.agent('implementer')
  const skeptic = project.agent('skeptic')
  const owner = project.human('ana')
  const { id } = openChange(dev, { title: 'Add a greeting', reason: 'The owner asked for a greeting on the home page.', scope: ['code/**'], sources: [statement] })

  addRequirement(dev, id, { text: 'The page greets the visitor by saying hello.', acceptance: 'A run shows the greeting.' })
  assert.match(gate(project, id, 'requirements').missing.join(), /not traced to a human statement or a reference clause/)
  retireRequirement(dev, id, { requirement: `${id}.R1`, reason: 'Untraced.' })
  addRequirement(dev, id, { text: 'The page greets the visitor by saying hello.', acceptance: 'A run shows the greeting.', sources: [statement], refs: ['test-std:1.1'] })
  assert.equal(gate(project, id, 'requirements').status, 'done')

  assert.throws(() => recordWork(dev, id, { summary: 'Too early.' }), /Risk assessment: record a risk assessment/)
  assessRisk(dev, id, { items: [{ hazard: 'The greeting is wrong', severity: 2, probability: 2, mitigation: 'A run checks it' }] })
  assert.throws(() => recordWork(dev, id, { summary: 'Too early.' }), /Plan: record a plan/)
  recordPlan(dev, id, { summary: 'Write the file.', steps: ['write'], rollback: '' })
  assert.throws(() => recordWork(dev, id, { summary: 'Too early.' }), /the plan has no rollback/)
  recordPlan(dev, id, { summary: 'Write the file.', steps: ['write'], rollback: 'Delete the file.' })

  project.write('code/hello.txt', 'hello\n')
  assert.throws(() => recordWork(dev, id, { summary: 'Wrote it.', files: ['docs/elsewhere.md'] }), /Outside the scope/)
  recordWork(dev, id, { summary: 'Wrote the greeting.', files: ['code/hello.txt'] })

  // An inspection in words is evidence, but this tier also wants a run the engine executed.
  addEvidenceNote(dev, id, { text: 'Opened the file.', result: 'pass', covers: ['R2'] })
  assert.match(gate(project, id, 'evidence').missing.join(), /at least one passing run executed by the engine/)
  const run = addEvidenceRun(dev, id, { command: PASSING, covers: ['R2'] })
  assert.equal(run.result, 'pass')
  assert.ok(fs.readFileSync(project.file(run.artifact), 'utf8').includes('# exit code: 0'))
  assert.equal(gate(project, id, 'evidence').status, 'done')

  assert.throws(() => recordReview(dev, id, { verdict: 'approve', reasoning: 'Looks fine to me.' }), /cannot review it/)
  await assert.rejects(signChange(owner, id, { as: 'ana' }), /Independent review/)
  recordReview(skeptic, id, { verdict: 'approve', reasoning: 'Read the file and re-ran the check.' })
  assert.equal(status(project, id), 'in-review')
  assert.ok(inspectChange(dev, id).report.ready.approval)

  // The file changes after it was verified: the evidence and the review no longer describe it.
  project.write('code/hello.txt', 'hello, world\n')
  assert.equal(gate(project, id, 'evidence').status, 'stale')
  assert.equal(gate(project, id, 'review').status, 'stale')
  await assert.rejects(signChange(owner, id, { as: 'ana' }), /not ready to be approved/)
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R2'] })
  recordReview(skeptic, id, { verdict: 'approve', reasoning: 'Checked the new text.' })
  await signChange(owner, id, { as: 'ana' })
  assert.equal(status(project, id), 'approved')

  // And the same after the signature: an approval covers exactly the files that were signed.
  project.write('code/hello.txt', 'hello, again\n')
  assert.equal(gate(project, id, 'approval').status, 'stale')
  assert.throws(() => closeChange(dev, id), /not ready to close/)
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R2'] })
  recordReview(skeptic, id, { verdict: 'approve', reasoning: 'Checked again.' })
  await signChange(owner, id, { as: 'ana' })
  closeChange(dev, id)
  assert.equal(status(project, id), 'released')
  // A closed change stays "released" even after the files move on under later changes.
  project.write('code/hello.txt', 'something else entirely\n')
  assert.equal(status(project, id), 'released')
  assert.ok(verifyAll(dev).ok)
})

test('T3 regulated: attested sources, signed requirements, FMEA, and two different people who did not do the work', (t) => {
  const project = setup(t, { tier: 'T3', demo: true })
  const { record, statement } = seedStatement(project, 'A reviewer must see every deviation in the batch record before release.')
  const dev = project.agent('implementer')
  const system = project.agent('demo')
  const { id } = openChange(dev, { title: 'Flag deviations in the batch record', reason: 'QA asked that no deviation can be missed at release.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id, { text: 'Every deviation in a batch record is listed on the review screen.', acceptance: 'A run over a record with three deviations lists all three.', sources: [statement] })
  assert.match(gate(project, id, 'requirements').missing.join(), /HS-0001, which no human has attested/)
  simulateAttestation(system, record, project.signers[0])
  assert.equal(gate(project, id, 'requirements').status, 'done')

  assert.throws(() => recordWork(dev, id, { summary: 'Too early.' }), /Requirements approval/)
  assert.throws(() => simulateSignature(system, id, 'luis', { meaning: 'requirements-approval' }), /this signature needs owner/)
  simulateSignature(system, id, 'ana', { meaning: 'requirements-approval' })
  assert.equal(gate(project, id, 'requirements_approval').status, 'done')

  assert.throws(() => assessRisk(dev, id, { items: [{ hazard: 'A deviation is not listed', severity: 5, probability: 2, mitigation: 'Test with known records' }] }), /rates detectability/)
  const risk = assessRisk(dev, id, { items: [{ hazard: 'A deviation is not listed', cause: 'Parser skips a row', effect: 'A bad batch is released', severity: 5, probability: 3, detectability: 4, mitigation: 'Test with known records', residual: 'medium' }] })
  assert.equal(risk.data.overall, 'high')
  recordPlan(dev, id, { summary: 'Parse the record and list deviations.', steps: ['parse', 'list', 'test'], rollback: 'Revert the commit; the screen falls back to the raw record.' })
  project.write('code/deviations.js', 'export const list = (record) => record.deviations\n')
  recordWork(dev, id, { summary: 'Listed deviations on the review screen.', files: ['code/deviations.js'] })
  proveAndReview(project, id, { dev })

  // Eva holds both roles, but one person cannot fill both: the second signature must be someone else.
  assert.ok(inspectChange(dev, id).report.ready.approval)
  simulateSignature(system, id, 'eva', { meaning: 'approval', role: 'owner' })
  assert.match(gate(project, id, 'approval').missing.join(), /as quality/)
  // Eva may also sign as quality, since Ana could still fill owner, but her two signatures never count as two people.
  simulateSignature(system, id, 'eva', { meaning: 'approval', role: 'quality' })
  assert.match(gate(project, id, 'approval').missing.join(), /same person cannot fill two approval roles/)
  simulateSignature(system, id, 'luis', { meaning: 'approval' })
  assert.equal(status(project, id), 'approved')
  closeChange(dev, id)
  const verified = verifyAll(dev)
  assert.ok(verified.ok, verified.problems.map((problem) => problem.message).join('\n'))
})

test('T3: changing the requirements after they were signed reopens their approval and stales risk and plan', (t) => {
  const project = setup(t, { tier: 'T3', demo: true })
  const { record, statement } = seedStatement(project)
  const dev = project.agent('implementer')
  const system = project.agent('demo')
  simulateAttestation(system, record, project.signers[0])
  const { id } = openChange(dev, { title: 'Add an audit export', reason: 'Auditors asked for a signature export.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id, { text: 'The export lists every signature with its meaning.', acceptance: 'A run over the demo records lists them.', sources: [statement] })
  simulateSignature(system, id, 'ana', { meaning: 'requirements-approval' })
  assessRisk(dev, id, { items: [{ hazard: 'A signature is left out', severity: 4, probability: 2, detectability: 3, mitigation: 'Count check' }] })
  recordPlan(dev, id, { summary: 'Write the export.', steps: ['write'], rollback: 'Remove the command.' })
  addRequirement(dev, id, { text: 'The export also lists who rejected what.', acceptance: 'A run shows rejections.', sources: [statement] })
  assert.equal(gate(project, id, 'requirements_approval').status, 'stale')
  assert.equal(gate(project, id, 'risk').status, 'stale')
  assert.equal(gate(project, id, 'plan').status, 'stale')
  assert.throws(() => recordWork(dev, id, { summary: 'Too early.' }), /requirements changed after they were approved|needs a requirements-approval signature/)
})

test('T3: a human who did the work cannot approve it', (t) => {
  const project = setup(t, { tier: 'T3', demo: true })
  const { record, statement } = seedStatement(project)
  const system = project.agent('demo')
  simulateAttestation(system, record, project.signers[0])
  const ana = project.human('ana')
  const { id } = openChange(ana, { title: 'Fix a label by hand', reason: 'The label had a typo that mattered.', scope: ['code/**'], sources: [statement] })
  addRequirement(ana, id, { text: 'The label reads "Batch number".', acceptance: 'A run greps for the label.', sources: [statement] })
  simulateSignature(system, id, 'eva', { meaning: 'requirements-approval', role: 'owner' })
  assessRisk(ana, id, { items: [{ hazard: 'Wrong label', severity: 2, probability: 1, detectability: 1, mitigation: 'Grep' }] })
  recordPlan(ana, id, { summary: 'Edit the label.', steps: ['edit'], rollback: 'Revert.' })
  project.write('code/label.txt', 'Batch number\n')
  recordWork(ana, id, { summary: 'Fixed the label.', files: ['code/label.txt'] })
  proveAndReview(project, id, { dev: project.agent('test-engineer') })
  assert.throws(() => simulateSignature(system, id, 'ana', { meaning: 'approval' }), /the approver cannot be an author/)
  simulateSignature(system, id, 'eva', { meaning: 'approval', role: 'owner' })
  simulateSignature(system, id, 'luis', { meaning: 'approval' })
  assert.equal(status(project, id), 'approved')
})

test('rejections: a reviewer sends it back, then a human does, and each needs new work before it can pass', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  const skeptic = project.agent('skeptic')
  const owner = project.human('ana')
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  assert.throws(() => recordReview(skeptic, id, { verdict: 'reject', reasoning: 'Not convinced.' }), /needs at least one finding/)
  recordReview(skeptic, id, { verdict: 'reject', reasoning: 'The check does not look at the greeting.', findings: [{ severity: 'major', claim: 'The run would pass with an empty file.', proof: 'Emptied the file and the command still exits 0.' }] })
  assert.equal(status(project, id), 'rejected')
  assert.equal(gate(project, id, 'review').status, 'rejected')
  await assert.rejects(signChange(owner, id, { as: 'ana' }), /not ready to be approved/)

  // Rework: new content, new evidence, and the same reviewer approves the new content.
  project.write('code/hello.txt', 'hello, visitor\n')
  recordWork(dev, id, { summary: 'Made the greeting explicit.', files: ['code/hello.txt'] })
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  recordReview(skeptic, id, { verdict: 'approve', reasoning: 'The new check reads the file.' })
  assert.equal(status(project, id), 'in-review')

  await assert.rejects(signChange(owner, id, { as: 'ana', meaning: 'rejection' }), /needs a reason/)
  await signChange(owner, id, { as: 'ana', meaning: 'rejection', reason: 'The greeting must also be in Spanish.' })
  assert.equal(status(project, id), 'rejected')
  assert.equal(gate(project, id, 'approval').status, 'rejected')
  // The old evidence and the old approval came before the rejection: they no longer count.
  await assert.rejects(signChange(owner, id, { as: 'ana' }), /evidence recorded after new work that answers Ana Rivera's rejection \(CR-0001.S1\), and there is none yet/)

  project.write('code/hello.txt', 'hello / hola\n')
  recordWork(dev, id, { summary: 'Added the Spanish greeting.', files: ['code/hello.txt'] })
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  recordReview(skeptic, id, { verdict: 'approve', reasoning: 'Both languages are there.' })
  await signChange(owner, id, { as: 'ana' })
  assert.equal(status(project, id), 'approved')
  closeChange(dev, id)
  assert.ok(verifyAll(dev).ok)
})

test('evidence: a failed run blocks until a later pass supersedes it, and its output is kept', (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  const failed = addEvidenceRun(dev, id, { command: FAILING, covers: ['R1'], title: 'Greeting check' })
  assert.deepEqual([failed.result, failed.exit_code], ['fail', 3])
  const log = fs.readFileSync(project.file(failed.artifact), 'utf8')
  assert.match(log, /# exit code: 3/)
  assert.match(log, /boom/)
  assert.match(gate(project, id, 'evidence').missing.join(), /its latest evidence, CR-0001.E1, failed/)
  // A pass that covers nothing does not clear a failure that covered R1.
  addEvidenceRun(dev, id, { command: PASSING })
  assert.equal(gate(project, id, 'evidence').status, 'open')
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  assert.equal(gate(project, id, 'evidence').status, 'done')
  assert.throws(() => addEvidenceRun(dev, id, { command: PASSING, covers: ['R9'] }), /Not an active requirement/)
  assert.throws(() => addEvidenceRun(dev, id, { command: '   ' }), /Give the command/)
})

test('evidence: an attached file is copied into the record and hashed', (t) => {
  const project = setup(t, { tier: 'T1' })
  const { id, dev } = defineAndBuild(project, { tier: 'T1' })
  project.write('shot.txt', 'pretend this is a screenshot')
  const attached = addEvidenceFile(dev, id, { file: 'shot.txt', result: 'pass', covers: ['R1'], title: 'Home page' })
  assert.match(attached.artifact, /evidence\/CR-0001\/E1-shot\.txt$/)
  assert.equal(fs.readFileSync(project.file(attached.artifact), 'utf8'), 'pretend this is a screenshot')
  assert.throws(() => addEvidenceFile(dev, id, { file: 'missing.png', result: 'pass' }), /No such file/)
  assert.equal(gate(project, id, 'evidence').status, 'done')
})

test('opening: sources and corrected records must exist, and a change can ask for more rigor but never less', (t) => {
  const project = setup(t, { tier: 'T1' })
  const dev = project.agent('implementer')
  assert.throws(() => openChange(dev, { title: 'Bad source', reason: 'Cites a statement that is not there.', sources: ['HS-0099'] }), /Unknown human statement/)
  assert.throws(() => openChange(dev, { title: 'Bad correction', reason: 'Corrects a change that is not there.', corrects: 'CR-0099' }), /does not exist/)
  assert.throws(() => openChange(dev, { title: 'Less rigor', reason: 'Tries to skip the rules.', tier: 'T0' }), /never less/)
  assert.throws(() => openChange(dev, { title: 'No', reason: 'short' }), /cannot record cr.opened/)
  const strict = openChange(dev, { title: 'A sensitive change', reason: 'Touches the payment code, so more rigor.', tier: 'T2' })
  assert.equal(inspectChange(dev, strict.id).agg.tier, 'T2')
  assert.equal(gate(project, strict.id, 'risk').required, true)
  assert.throws(() => addRequirement(dev, strict.id, { text: 'It cites a clause that is not in the library.', refs: ['test-std:9.9'] }), /Not in the reference library/)
})

test('scope, notes, cancel and deviations', (t) => {
  const project = setup(t, { tier: 'T1' })
  const { id, dev } = defineAndBuild(project, { tier: 'T1' })
  project.write('docs/readme.md', 'docs')
  assert.throws(() => recordWork(dev, id, { summary: 'Docs too.', files: ['docs/readme.md'] }), /Outside the scope/)
  changeScope(dev, id, { add: ['docs/**'], reason: 'The docs describe the greeting.' })
  recordWork(dev, id, { summary: 'Documented the greeting.', files: ['docs/readme.md'] })
  assert.deepEqual(inspectChange(dev, id).agg.scope, ['code/**', 'docs/**'])
  assert.throws(() => changeScope(dev, id, { add: ['docs/**'], reason: 'Again.' }), /nothing to add or remove/)
  addNote(dev, id, { text: 'Waiting on the owner.' })

  const second = openChange(dev, { title: 'A change nobody wants', reason: 'Raised by mistake during planning.' })
  cancelChange(dev, second.id, { reason: 'Raised by mistake.' })
  assert.equal(status(project, second.id), 'cancelled')
  assert.throws(() => addRequirement(dev, second.id, { text: 'Too late for requirements now.' }), /is closed/)

  // A deviation can be written against a closed record, and names the change that fixes it.
  assert.throws(() => recordDeviation(dev, second.id, { summary: 'Something broke.', root_cause: 'Unknown.', corrective: 'CR-0077' }), /CR-0077 does not exist/)
  const fix = openChange(dev, { title: 'Fix what broke', reason: 'The cancelled change left a stale file.', corrects: second.id })
  const deviation = recordDeviation(dev, second.id, { summary: 'A stale file was left behind.', root_cause: 'The cancel did not clean up.', severity: 'major', attributed_to: 'agent:implementer', corrective: fix.id })
  assert.equal(deviation.id, `${second.id}.D1`)
  assert.equal(inspectChange(dev, second.id).agg.deviations.length, 1)
  assert.ok(verifyAll(dev).ok)
})
