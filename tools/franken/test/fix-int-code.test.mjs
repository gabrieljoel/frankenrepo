// Fix round 2026-12-02, int-code: the handoffs the eleven fixers left for files they did not own, and the rules
// two of them wrote twice. Each test names the handoff it guards (fixer and number in briefs/handoffs.txt).
//   RUN: node --test tools/franken/test/fix-int-code.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { addEvidenceRun, addRequirement, assessRisk, cancelChange, inspectChange, openChange, recordPlan, recordReview, recordWork, simulateSignature } from '../lib/changes.mjs'
import { loadTaxonomy, tierOf } from '../lib/config.mjs'
import { samePerson } from '../lib/fold.mjs'
import { signerGap } from '../lib/gates.mjs'
import { attestStatements } from '../lib/human.mjs'
import { signerGap as initSignerGap } from '../lib/init.mjs'
import { appendEvent, readStream } from '../lib/ledger.mjs'
import { agentScorecards } from '../lib/metrics.mjs'
import { visible as serveVisible } from '../lib/serve.mjs'
import { buildState } from '../lib/state.mjs'
import { visible } from '../lib/text.mjs'
import { EDIT_TOOLS } from '../hooks/guard.mjs'
import { statusLines } from '../hooks/session-start.mjs'
import { WRITE_TOOLS } from '../lib/agent-edit.mjs'
import adminCommands from '../commands/admin.mjs'
import { PASSING, REPO, SIGNERS, defineAndBuild, makeProject, proveAndReview, seedStatement } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}
const REJECT = { verdict: 'reject', reasoning: 'The greeting is unsafe.', lens: 'safety', findings: [{ severity: 'blocker', claim: 'unsafe', proof: 'ran it' }] }

// ---------------------------------------------------------------------------------------------------------
// engine-sign 2: the approval gate compares people, not ids (CONTRACT C11), for records written before work
// needed a registered signer id.

test('engine-sign 2: at T3 an approval by the person who did the work does not count, whatever id the work is under', async (t) => {
  const project = setup(t, { tier: 'T3', demo: true })
  const { record, statement } = seedStatement(project)
  await attestStatements(project.human('ana'), record, { as: 'ana' })
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Fix a label', reason: 'The label had a typo that mattered.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id, { text: 'The label reads Batch number.', acceptance: 'A run greps for the label.', sources: [statement] })
  simulateSignature(project.agent('demo'), id, 'ana', { meaning: 'requirements-approval' })
  assessRisk(dev, id, { items: [{ hazard: 'Wrong label', severity: 2, probability: 1, detectability: 1, mitigation: 'Grep' }] })
  recordPlan(dev, id, { summary: 'Edit the label.', steps: ['edit'], rollback: 'Revert.' })
  project.write('code/label.txt', 'Batch number\n')
  // An old record: Ana's work is under human:ana-rivera, not under her signer id "ana".
  appendEvent(project.base, id, 'work.recorded', { summary: 'Fixed the label by hand.', files: ['code/label.txt'] }, { kind: 'human', id: 'ana-rivera', name: 'Ana Rivera' })
  proveAndReview(project, id, { dev: project.agent('test-engineer') })
  simulateSignature(project.agent('demo'), id, 'luis', { meaning: 'approval' })
  // Today's sign refuses Ana; an approval written past it (an old record) must not count either.
  const luis = readStream(project.root, id).at(-1)
  const count = readStream(project.root, id).filter((event) => event.type === 'signature').length
  appendEvent(project.base, id, 'signature', { ...luis.data, id: `${id}.S${count + 1}`, signer: 'ana', name: 'Ana Rivera', role: 'owner' }, { kind: 'human', id: 'ana', name: 'Ana Rivera', role: 'owner' })
  const approval = inspectChange(project.agent('reader'), id).report.gates.find((gate) => gate.key === 'approval')
  assert.notEqual(approval.status, 'done', 'Ana did the work, so her approval does not fill the owner role')
  assert.match(approval.missing.join(), /needs an approval signature as owner.*not by an author of the work/)
  assert.ok(samePerson({ kind: 'human', id: 'ana-rivera', name: 'Ana Rivera' }, { id: 'ana', name: 'Ana Rivera' }))
})

// ---------------------------------------------------------------------------------------------------------
// engine-sign 4 and control-room 3: next_step is a command alone; who runs it is in next_note. An inherited
// rejection is named by its full id, and the reviews view says where it came from. engine-sign 5: metrics
// count a carried rejection once.

test('control-room 3, engine-sign 4 and 5: the next step after an inherited rejection is a command, and the rejection counts once', (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  recordReview(project.agent('skeptic'), id, REJECT)
  // Before rework: the work command alone, and the note says who must not do it.
  const before = buildState(project.agent('reader')).changes.find((change) => change.id === id)
  assert.equal(before.next_step, `./franken work ${id} --summary "<what was reworked>" --files <path>`)
  assert.equal(before.next_note, 'By someone other than agent:skeptic; then the reviewer reviews again.')
  cancelChange(dev, id, { reason: 'Starting over cleanly.' })

  const { id: id2 } = openChange(dev, { title: 'Add a greeting', reason: 'The owner asked for a greeting on the home page.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id2, { text: 'The page greets the visitor by saying hello.', acceptance: 'A run shows it.', sources: [statement] })
  assessRisk(dev, id2, { items: [{ hazard: 'h', severity: 2, probability: 2, mitigation: 'm' }] })
  recordPlan(dev, id2, { summary: 's', steps: ['a'], rollback: 'undo', test_strategy: 't' })
  project.write('code/hello.txt', 'hello\n')
  recordWork(dev, id2, { summary: 'Same greeting.', files: ['code/hello.txt'] })
  addEvidenceRun(dev, id2, { command: PASSING, covers: ['R1'] })

  const state = buildState(project.agent('reader'))
  const change = state.changes.find((item) => item.id === id2)
  assert.equal(change.status, 'rejected')
  assert.equal(change.next_step, `./franken review ${id2} --verdict approve --lens safety --reasoning "<what was checked>"`)
  assert.equal(change.next_note, `By agent:skeptic, whose rejection ${id}.V1 stands.`, 'the full id: V1 alone would name a review of this change')
  assert.deepEqual(change.reviews.map((review) => [review.id, review.inherited_from]), [[`${id}.V1`, id]])

  const cards = agentScorecards([id, id2].map((each) => inspectChange(project.agent('reader'), each)))
  assert.equal(cards.find((card) => card.id === 'skeptic').reviews_given.reject, 1, 'the carried rejection was given once, on the cancelled change')
})

// ---------------------------------------------------------------------------------------------------------
// engine-out to engine-sign: signer add refuses control and bidi characters in the name at registration (C2).

test('engine-out: signer add refuses a name with a bidi control, and says which character and where', (t) => {
  const project = setup(t, { tier: 'T1', signers: [] })
  const signerAdd = adminCommands.find((command) => command.name === 'signer add')
  const human = project.human('ana-rivera')
  assert.throws(() => signerAdd.run(human, { opts: { name: 'Ana ‮Rivera', email: 'ana@example.test', role: ['owner'] } }), /signer name contains U\+202E \(right-to-left override, a bidi control\) at character 5/)
  assert.throws(() => signerAdd.run(human, { opts: { name: 'Ana\u001b[2K', email: 'ana@example.test', role: ['owner'] } }), /U\+001B \(escape/)
  assert.equal(signerAdd.run(human, { opts: { name: 'Ana Rivera', email: 'ana@example.test', role: ['owner'] } }).data.id, 'ana-rivera')
})

// ---------------------------------------------------------------------------------------------------------
// engine-out to org: the session-start hook prints titles and inbox lines through visible(). control-room 1: the
// server uses the same visible().

test('engine-out, control-room 1: session-start and the server log show control and bidi characters escaped', (t) => {
  const project = setup(t, { tier: 'T1' })
  const dev = project.agent('implementer')
  // A record written before the check (C2): the title holds a right-to-left override.
  const { id } = openChange(dev, { title: 'Plain title', reason: 'A reason long enough to pass.', scope: ['code/**'] })
  const state = buildState(project.agent('reader'))
  state.changes.find((change) => change.id === id).title = 'Evil ‮title'
  state.inbox.push({ for: 'human', priority: 'action', title: 'Sign \u001b[2Kthis', command: './franken sign CR-0001' })
  const text = statusLines(state, {}).join('\n')
  assert.doesNotMatch(text, /[‮\u001b]/)
  assert.match(text, /Evil <U\+202E>title/)
  assert.match(text, /Sign <U\+001B>\[2Kthis/)
  assert.equal(serveVisible, visible, 'one helper, re-exported by lib/serve.mjs')
})

// ---------------------------------------------------------------------------------------------------------
// Rules written twice, now in one place.

test('one signer rule for init --commit and check --base (signerGap in lib/gates.mjs)', () => {
  const taxonomy = loadTaxonomy(REPO)
  const t3 = tierOf(taxonomy, 'T3')
  const [ana, luis] = SIGNERS
  assert.equal(initSignerGap, signerGap, 'init re-exports the one in gates')
  // Without keys, init (which needs them at T3) sees a gap; check --base (keys: false) does not.
  assert.match(signerGap(t3, [ana, luis]), /SSH key/)
  assert.equal(signerGap(t3, [ana, luis], { keys: false, requirements: false }), null)
  assert.match(signerGap(t3, [ana], { keys: false, requirements: false }), /2 different people/)
})

test('wiki to agent-edit: the guard and the verifier rule share one list of editing tools', () => {
  assert.equal(EDIT_TOOLS, WRITE_TOOLS)
  assert.deepEqual([...WRITE_TOOLS].sort(), ['Edit', 'MultiEdit', 'NotebookEdit', 'Write'])
})
