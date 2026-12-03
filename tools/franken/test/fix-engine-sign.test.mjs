// Fix round 2026-12-02, engine-sign: signing, signers, cancel and reopen, and signatures going out of date.
// Each test names the finding it guards (lens#index in the verification results) and the contract rule.
//   RUN: node --test tools/franken/test/fix-engine-sign.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { addEvidenceRun, addNote, addRequirement, assessRisk, cancelChange, inspectChange, openChange, recordPlan, recordReview, recordWork, signChange, simulateSignature } from '../lib/changes.mjs'
import { resolveActor } from '../lib/actor.mjs'
import { attestStatements } from '../lib/human.mjs'
import { appendEvent } from '../lib/ledger.mjs'
import { keyFingerprint, publicKeyProblem } from '../lib/sign.mjs'
import { PASSING, SIGNERS, cli, defineAndBuild, git, initGit, makeProject, makeSshKey, proveAndReview, seedStatement, sshKeygenAvailable } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}
const gateOf = (project, id, key) => inspectChange(project.agent('reader'), id).report.gates.find((gate) => gate.key === key)
const statusOf = (project, id) => inspectChange(project.agent('reader'), id).report.status
const noActor = () => {
  const env = { ...process.env }
  for (const name of ['FRANKEN_ACTOR', 'FRANKEN_MODEL', 'FRANKEN_NOW', 'FRANKEN_EVIDENCE', 'FRANKEN_ROOT']) delete env[name]
  return env
}

// The same work again, on a new change over the same files: what an author does after cancelling a rejected change.
function reopen(project, dev, statement, { scope = ['code/**'], file = 'code/hello.txt' } = {}) {
  const { id } = openChange(dev, { title: 'Add a greeting', reason: 'The owner asked for a greeting on the home page.', scope, sources: [statement] })
  addRequirement(dev, id, { text: 'The page greets the visitor by saying hello.', acceptance: 'A run shows it.', sources: [statement] })
  assessRisk(dev, id, { items: [{ hazard: 'h', severity: 2, probability: 2, detectability: 2, mitigation: 'm' }] })
  recordPlan(dev, id, { summary: 's', steps: ['a'], rollback: 'undo', test_strategy: 't' })
  project.write(file, 'hello\n')
  recordWork(dev, id, { summary: 'Same greeting.', files: [file] })
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  return id
}

const REJECT = { verdict: 'reject', reasoning: 'The greeting is unsafe.', lens: 'safety', findings: [{ severity: 'blocker', claim: 'unsafe', proof: 'ran it' }] }

// ---------------------------------------------------------------------------------------------------------
// engine#3 (M3), CONTRACT C10: a standing rejection survives cancel and reopen

test('M3: a rejection that stood when a change was cancelled carries over to a later change over the same files', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  recordReview(project.agent('skeptic'), id, REJECT)
  const cancelled = cancelChange(dev, id, { reason: 'Starting over cleanly.' })
  assert.deepEqual(cancelled.carried, [{ id: `${id}.V1`, by: 'agent:skeptic', lens: 'safety' }])

  const id2 = reopen(project, dev, statement)
  recordReview(project.agent('peer'), id2, { verdict: 'approve', reasoning: 'Looks fine.' })
  // The new change is rejected, says why, and cannot be signed.
  assert.equal(statusOf(project, id2), 'rejected')
  const review = gateOf(project, id2, 'review')
  assert.equal(review.status, 'rejected')
  assert.match(review.missing.join(), /CR-0001\.V1 by agent:skeptic \(safety lens\) rejected: The greeting is unsafe\. \[carried over from CR-0001, which was cancelled/)
  await assert.rejects(signChange(project.human('ana'), id2, { as: 'ana' }), /CR-0001\.V1 by agent:skeptic/)
  // status (all changes) and status CR-0002 both show it.
  const all = cli(project, ['status'], { actor: null, env: noActor() })
  assert.match(all.stdout, /CR-0002: rejected, needs rework/)
  const one = cli(project, ['status', id2], { actor: null, env: noActor() })
  assert.match(one.stdout, /carried over from CR-0001/)
  // The rejecting reviewer does not do the rework on the new change either.
  assert.throws(() => recordWork(project.agent('skeptic'), id2, { summary: 'I fix it myself.' }), /rejected .* and that rejection stands/)

  // Another reviewer, or the same reviewer in another lens, does not lift it.
  recordReview(project.agent('peer'), id2, { verdict: 'approve', reasoning: 'Still fine.', lens: 'safety' })
  recordReview(project.agent('skeptic'), id2, { verdict: 'approve', reasoning: 'Fine in another lens.', lens: 'style' })
  assert.equal(statusOf(project, id2), 'rejected')
  // The same reviewer in the same lens, on the new change, does.
  recordReview(project.agent('skeptic'), id2, { verdict: 'approve', reasoning: 'Rechecked: the greeting is safe now.', lens: 'safety' })
  assert.equal(gateOf(project, id2, 'review').status, 'done')
  // The signing prompt shows what was carried over and what answered it.
  let prompt = ''
  const ana = { ...project.human('ana'), ask: async (text) => ((prompt = text), 'Ana Rivera') }
  const signed = await signChange(ana, id2, { as: 'ana' })
  assert.match(prompt, /Carried: {2}CR-0001\.V1 by agent:skeptic \(safety lens\) rejected CR-0001, which was cancelled; answered here by CR-0002\.V4/)
  assert.equal(signed.carried.length, 1)
  assert.equal(statusOf(project, id2), 'approved')
})

test('M3: the carry-over follows the files, passes through a second cancel, and spares a change over other files', (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  recordReview(project.agent('skeptic'), id, REJECT)
  cancelChange(dev, id, { reason: 'Starting over.' })
  // A change over other files inherits nothing.
  const other = reopen(project, dev, statement, { scope: ['docs/**'], file: 'docs/x.txt' })
  assert.notEqual(statusOf(project, other), 'rejected')
  // A change over a single file the cancelled one covered inherits it; cancelled again, the next one does too.
  const second = reopen(project, dev, statement, { scope: ['code/hello.txt'] })
  assert.equal(statusOf(project, second), 'rejected')
  const carried = cancelChange(dev, second, { reason: 'Starting over again.' })
  assert.deepEqual(carried.carried.map((item) => item.id), [`${id}.V1`])
  const third = reopen(project, dev, statement, { scope: ['code/hello.txt'] })
  assert.match(gateOf(project, third, 'review').missing.join(), /CR-0001\.V1/)
  // The cancel command says what carries over.
  const fourth = reopen(project, dev, statement)
  const out = cli(project, ['cancel', fourth, '--reason', 'Not needed after all.'])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /standing rejection carries over to every change whose scope overlaps CR-0005, open now or opened later/)
})

// ---------------------------------------------------------------------------------------------------------
// engine#5 (M5), CONTRACT C11: at T3 the author check compares people, not ids

const t3Ready = async (project, { work } = {}) => {
  const { record, statement } = seedStatement(project)
  await attestStatements(project.human('ana'), record, { as: 'ana' })
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Fix a label', reason: 'The label had a typo that mattered.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id, { text: 'The label reads Batch number.', acceptance: 'A run greps for the label.', sources: [statement] })
  simulateSignature(project.agent('demo'), id, 'ana', { meaning: 'requirements-approval' })
  assessRisk(dev, id, { items: [{ hazard: 'Wrong label', severity: 2, probability: 1, detectability: 1, mitigation: 'Grep' }] })
  recordPlan(dev, id, { summary: 'Edit the label.', steps: ['edit'], rollback: 'Revert.' })
  project.write('code/label.txt', 'Batch number\n')
  work(id)
  proveAndReview(project, id, { dev: project.agent('test-engineer') })
  return id
}

test('M5: a human whose git email matches no signer cannot record work under a made-up id', (t) => {
  const project = setup(t, { tier: 'T3', demo: true })
  initGit(project.root)
  git(project.root, 'config', 'user.name', 'Ana Rivera')
  git(project.root, 'config', 'user.email', 'ana.personal@example.org')
  const actor = resolveActor({ root: project.root, env: { ...noActor(), HOME: project.root }, tty: true })
  assert.deepEqual(actor, { kind: 'human', id: 'ana-rivera', name: 'Ana Rivera' })
  const { statement } = seedStatement(project)
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Fix a label', reason: 'The label had a typo that mattered.', scope: ['code/**'], sources: [statement] })
  assert.throws(() => recordWork({ ...project.base, tty: true, actor }, id, { summary: 'By hand.' }), /no signer in qms\/signers.json has the id "ana-rivera".*git config user.email/)
})

test('M5: a T3 approver who did the work is refused under any id: a name match, or the person at the terminal', async (t) => {
  // A record written before work needed a registered id: Ana's work is under human:ana-rivera.
  const project = setup(t, { tier: 'T3', demo: true })
  const id = await t3Ready(project, { work: (change) => appendEvent(project.base, change, 'work.recorded', { summary: 'Fixed the label by hand.', files: ['code/label.txt'] }, { kind: 'human', id: 'ana-rivera', name: 'Ana Rivera' }) })
  assert.throws(() => simulateSignature(project.agent('demo'), id, 'ana', { meaning: 'approval' }), /Ana Rivera did work on CR-0001\. At tier T3 the approver cannot be an author/)
  await assert.rejects(signChange(project.human('ana'), id, { as: 'ana' }), /Ana Rivera did work on CR-0001/)

  // Work under a registered id, then the same person signs --as someone else: refused by who is at the terminal.
  const second = setup(t, { tier: 'T3', demo: true })
  const id2 = await t3Ready(second, { work: (change) => recordWork(second.human('ana'), change, { summary: 'Fixed the label by hand.', files: ['code/label.txt'] }) })
  const anaAsEva = { ...second.human('ana'), ask: async () => 'Eva Soto' }
  await assert.rejects(signChange(anaAsEva, id2, { as: 'eva' }), /Eva Soto did work on CR-0001 \(recorded as human:ana, the person at this terminal\)/)
})

test('M5: at a terminal, a signer is also recognized by their SSH key pair when the git email does not match', { skip: !sshKeygenAvailable() && 'ssh-keygen is not installed' }, (t) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-home-')))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  fs.mkdirSync(path.join(home, '.ssh'))
  const key = makeSshKey(path.join(home, '.ssh'), 'id_ed25519')
  const signers = SIGNERS.map((signer) => (signer.id === 'ana' ? { ...signer, ssh_public_key: key.publicKey } : signer))
  const project = setup(t, { tier: 'T3', signers })
  initGit(project.root)
  git(project.root, 'config', 'user.email', 'ana.personal@example.org')
  assert.deepEqual(resolveActor({ root: project.root, env: { ...noActor(), HOME: home }, tty: true }), { kind: 'human', id: 'ana', name: 'Ana Rivera' })
})

// ---------------------------------------------------------------------------------------------------------
// engine#9 and qms-docs#14: a role the signer does not hold

test('engine#9, qms-docs#14: a signature in a role the signer does not hold is refused, and the error says who holds it', async (t) => {
  const project = setup(t, { tier: 'T3', demo: true })
  const id = await t3Ready(project, { work: (change) => recordWork(project.agent('implementer'), change, { summary: 'Fixed the label.', files: ['code/label.txt'] }) })
  assert.throws(() => simulateSignature(project.agent('demo'), id, 'ana', { meaning: 'approval', role: 'quality' }), /Ana Rivera does not hold the quality role; Ana Rivera holds owner\. The quality role is held by Luis Ortiz, Eva Soto\. Sign in a role you hold \(--role owner\)/)
  assert.throws(() => simulateSignature(project.agent('demo'), id, 'luis', { meaning: 'rejection', role: 'owner', reason: 'Luis rejects as owner, a role he lacks.' }), /Luis Ortiz does not hold the owner role.*held by Ana Rivera, Eva Soto/)
  const rejected = simulateSignature(project.agent('demo'), id, 'luis', { meaning: 'rejection', reason: 'The label is still wrong in the PDF.' })
  assert.equal(rejected.role, 'quality')
})

// ---------------------------------------------------------------------------------------------------------
// engine#10: a valid distinct assignment is found, not refused

const twoRoleSigners = [
  { id: 'ana', name: 'Ana Rivera', email: 'ana@example.test', roles: ['owner'], status: 'active' },
  { id: 'eva', name: 'Eva Soto', email: 'eva@example.test', roles: ['owner', 'quality'], status: 'active' },
]

// A T3 change ready for its approvals; `approver` signs the requirements.
async function t3Built(project, approver) {
  const { record, statement } = seedStatement(project)
  await attestStatements(project.human(approver), record, { as: approver })
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'T3 change', reason: 'Regulated thing to do.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id, { text: 'The thing works as asked.', acceptance: 'A run shows it.', sources: [statement] })
  simulateSignature(project.agent('demo'), id, approver, { meaning: 'requirements-approval' })
  assessRisk(dev, id, { items: [{ hazard: 'h', severity: 2, probability: 2, detectability: 2, mitigation: 'm' }] })
  recordPlan(dev, id, { summary: 's', steps: ['a'], rollback: 'undo' })
  project.write('code/x.txt', 'x\n')
  recordWork(dev, id, { summary: 'w', files: ['code/x.txt'] })
  proveAndReview(project, id, { dev })
  return id
}

test('engine#10: at T3 a signer who holds two roles is placed, with no --role, where the gate can still be met', async (t) => {
  const project = setup(t, { tier: 'T3', demo: true, signers: twoRoleSigners })
  const id = await t3Built(project, 'ana')
  const system = project.agent('demo')
  // Eva holds owner and quality; only she can fill quality, so that is where she goes.
  assert.equal(simulateSignature(system, id, 'eva').role, 'quality')
  assert.equal(simulateSignature(system, id, 'ana').role, 'owner')
  assert.equal(statusOf(project, id), 'approved')
})

test('engine#10: Eva as owner, then Ana as owner, then Eva as quality is accepted and meets the gate', async (t) => {
  const project = setup(t, { tier: 'T3', demo: true, signers: twoRoleSigners })
  const id = await t3Built(project, 'ana')
  const system = project.agent('demo')
  simulateSignature(system, id, 'eva', { role: 'owner' })
  simulateSignature(system, id, 'ana', { role: 'owner' })
  assert.equal(statusOf(project, id), 'in-review')
  assert.equal(simulateSignature(system, id, 'eva', { role: 'quality' }).role, 'quality')
  assert.equal(statusOf(project, id), 'approved')
})

test('engine#10: a second role is refused only when no one else is left for the other role, and the error names the next step', async (t) => {
  // Eva holds owner and quality, Ana only quality. Eva as owner and as quality would leave no one for owner.
  const project = setup(t, { tier: 'T3', demo: true, signers: [twoRoleSigners[1], { id: 'ana', name: 'Ana Rivera', email: 'ana@example.test', roles: ['quality'], status: 'active' }] })
  const id = await t3Built(project, 'eva')
  const system = project.agent('demo')
  simulateSignature(system, id, 'eva', { role: 'owner' })
  assert.throws(() => simulateSignature(system, id, 'eva', { role: 'quality' }), /Eva Soto already signed this as owner\. At tier T3 each approval role needs a different person, and with Eva Soto as quality no one else is left to sign as owner\. Another person signs as owner; to register one: \.\/franken signer add/)
  simulateSignature(system, id, 'ana')
  assert.equal(statusOf(project, id), 'approved')
})

// ---------------------------------------------------------------------------------------------------------
// clean-clone#10: no second identical signature

test('clean-clone#10: the same signer cannot add an identical approval, requirements approval or rejection', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  proveAndReview(project, id, { dev })
  await signChange(project.human('ana'), id, { as: 'ana' })
  await assert.rejects(signChange(project.human('ana'), id, { as: 'ana' }), /Ana Rivera already approved CR-0001 as owner \(CR-0001\.S1\)/)
  await signChange(project.human('luis'), id, { as: 'luis', meaning: 'rejection', reason: 'The greeting is in the wrong language.' })
  await assert.rejects(signChange(project.human('luis'), id, { as: 'luis', meaning: 'rejection', reason: 'Still the wrong language.' }), /already rejected CR-0001 \(CR-0001\.S2\)/)

  const t3 = setup(t, { tier: 'T3', demo: true })
  const { record, statement: source } = seedStatement(t3)
  await attestStatements(t3.human('ana'), record, { as: 'ana' })
  const change = openChange(t3.agent('implementer'), { title: 'T3 change', reason: 'Regulated thing to do.', scope: ['code/**'], sources: [source] }).id
  addRequirement(t3.agent('implementer'), change, { text: 'The thing works as asked.', acceptance: 'A run shows it.', sources: [source] })
  simulateSignature(t3.agent('demo'), change, 'ana', { meaning: 'requirements-approval' })
  assert.throws(() => simulateSignature(t3.agent('demo'), change, 'ana', { meaning: 'requirements-approval' }), /already approved the requirements of CR-0001 as owner/)
})

// ---------------------------------------------------------------------------------------------------------
// engine#15, references#10: signer key parses the key

test('engine#15: a line that only looks like an SSH public key is refused, and a real key gets its fingerprint', { skip: !sshKeygenAvailable() && 'ssh-keygen is not installed' }, (t) => {
  assert.match(publicKeyProblem('ssh-ed25519 AAAAthisisnotakeyatall'), /not a usable SSH public key/)
  assert.match(publicKeyProblem('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIKeyForAnaOnly ana'), /ends too early/)
  assert.match(publicKeyProblem('ssh-rsa AAAAC3NzaC1lZDI1NTE5AAAAIEtleUZvckFuYU9ubHkAAAAAAAAAAAAAAAAAAAAAAAAA'), /does not start with its key type ssh-rsa/)
  const extra = Buffer.concat([Buffer.from('AAAAC3NzaC1lZDI1NTE5AAAAIEtleUZvckFuYU9ubHkAAAAAAAAAAAAAAAAAAAAAAAAA', 'base64'), Buffer.from([1, 2, 3])]).toString('base64')
  assert.match(publicKeyProblem(`ssh-ed25519 ${extra}`), /bytes left over/)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'franken-keys-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  for (const type of ['ed25519', 'ecdsa', 'rsa']) {
    const file = path.join(dir, type)
    spawnSync('ssh-keygen', ['-t', type, '-N', '', '-q', '-C', type, '-f', file])
    const publicKey = fs.readFileSync(`${file}.pub`, 'utf8').trim()
    assert.equal(publicKeyProblem(publicKey), null, type)
    const printed = spawnSync('ssh-keygen', ['-l', '-f', `${file}.pub`], { encoding: 'utf8' }).stdout.split(' ')[1]
    assert.equal(keyFingerprint(publicKey), printed, type)
  }
  // signer key prints the fingerprint.
  const project = setup(t, { tier: 'T3', demo: true })
  const ed = fs.readFileSync(path.join(dir, 'ed25519.pub'), 'utf8').trim()
  const signerKey = cli(project, ['signer', 'key', '--id', 'ana', '--ssh-key', path.join(dir, 'ed25519.pub')], { actor: null, env: noActor() })
  // No terminal in a subprocess: refused before the key is read. The fingerprint shows in signer list once a key is there.
  assert.equal(signerKey.status, 1)
  const signers = JSON.parse(fs.readFileSync(project.file('qms/signers.json'), 'utf8'))
  signers.signers[0].ssh_public_key = ed
  fs.writeFileSync(project.file('qms/signers.json'), JSON.stringify(signers))
  assert.match(cli(project, ['signer', 'list'], { actor: null, env: noActor() }).stdout, new RegExp(`ssh key ${keyFingerprint(ed).replace(/[+/]/g, '\\$&')}`))
})

// ---------------------------------------------------------------------------------------------------------
// requirements#11, CONTRACT C13: what puts a signature out of date

test('C13: evidence, a review or work after a signature puts it out of date; a note and a second signature do not', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  proveAndReview(project, id, { dev })
  await signChange(project.human('ana'), id, { as: 'ana' })
  assert.equal(statusOf(project, id), 'approved')
  addNote(dev, id, { text: 'A note changes nothing that was approved.' })
  assert.equal(statusOf(project, id), 'approved')
  addEvidenceRun(dev, id, { command: PASSING, covers: ['R1'] })
  assert.equal(gateOf(project, id, 'approval').status, 'stale')
  await signChange(project.human('eva'), id, { as: 'eva' })
  assert.equal(statusOf(project, id), 'approved')
  recordReview(project.agent('peer'), id, { verdict: 'comment', reasoning: 'One more look.' })
  assert.equal(gateOf(project, id, 'approval').status, 'stale')

  // T3: the second approval does not put the first out of date.
  const t3 = setup(t, { tier: 'T3', demo: true })
  const change = await t3Ready(t3, { work: (cr) => recordWork(t3.agent('implementer'), cr, { summary: 'Fixed the label.', files: ['code/label.txt'] }) })
  simulateSignature(t3.agent('demo'), change, 'ana')
  simulateSignature(t3.agent('demo'), change, 'luis')
  assert.equal(statusOf(t3, change), 'approved')
  addNote(t3.agent('implementer'), change, { text: 'Noted.' })
  assert.equal(statusOf(t3, change), 'approved')
})
