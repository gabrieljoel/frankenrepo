// Signatures and the human record: only a human signs, a signature covers one exact state, and what a
// human said is kept apart from what an agent wrote down for them.
//   RUN: node --test tools/franken/test/signatures.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { addNote, addRequirement, assessRisk, closeChange, inspectChange, openChange, recordPlan, recordWork, signChange, simulateSignature } from '../lib/changes.mjs'
import { verifyAll } from '../lib/check.mjs'
import { addStatement, attestStatements, loadHumanRecords, loadStatements, openHumanRecord, say, withdrawStatement } from '../lib/human.mjs'
import { appendEvent, readStream } from '../lib/ledger.mjs'
import { signaturePayload, sshSign, sshVerify } from '../lib/sign.mjs'
import { SIGNERS, defineAndBuild, makeProject, makeSshKey, proveAndReview, seedStatement, sshKeygenAvailable } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}

const readyForSignature = (project) => {
  const { statement } = seedStatement(project)
  const { id, dev } = defineAndBuild(project, { statement })
  proveAndReview(project, id, { dev })
  return { id, dev }
}

const signatureCount = (project, id) => readStream(project.root, id).filter((event) => event.type === 'signature').length

test('typed signature: the signer types their full name; anything else signs nothing', async (t) => {
  const signers = [...SIGNERS, { id: 'jose', name: 'José Pérez', email: 'jose@example.test', roles: ['owner'], status: 'active' }]
  const project = setup(t, { tier: 'T2', signers })
  const { id } = readyForSignature(project)
  await assert.rejects(signChange(project.human('ana', { types: 'Ana' }), id, { as: 'ana' }), /does not match the signer/)
  await assert.rejects(signChange(project.human('ana', { types: '' }), id, { as: 'ana' }), /does not match the signer/)
  assert.equal(signatureCount(project, id), 0)
  // Case, accents and extra spaces are forgiven; a different name is not.
  const signed = await signChange(project.human('jose', { types: '  jose   perez ' }), id, { as: 'jose' })
  assert.equal(signed.method, 'typed')
  const event = readStream(project.root, id).at(-1)
  assert.deepEqual([event.actor.kind, event.actor.id, event.data.name, event.data.role, event.data.meaning], ['human', 'jose', 'José Pérez', 'owner', 'approval'])
  assert.equal(event.data.covers.head, event.prev)
  assert.equal(event.data.covers.manifest.sha256, inspectChange(project.agent('reader'), id).manifest.sha256)
  assert.equal(inspectChange(project.agent('reader'), id).report.status, 'approved')
})

test('who may sign: not an agent, not a stranger, not a revoked signer, and only in a role they hold', async (t) => {
  const signers = [...SIGNERS, { id: 'old', name: 'Old Signer', email: 'old@example.test', roles: ['owner'], status: 'revoked' }]
  const project = setup(t, { tier: 'T2', signers })
  const { id } = readyForSignature(project)
  await assert.rejects(signChange(project.agent('implementer'), id, { as: 'ana' }), /needs a human at an interactive terminal/)
  await assert.rejects(signChange(project.human('mallory'), id, { as: 'mallory' }), /is not in qms\/signers.json/)
  // With no --as, the engine looks for the git email among the signers. Nobody here matches.
  await assert.rejects(signChange(project.human('ana'), id), /does not match any signer/)
  await assert.rejects(signChange(project.human('old'), id, { as: 'old' }), /no longer an active signer/)
  await assert.rejects(signChange(project.human('luis'), id, { as: 'luis' }), /this signature needs owner/)
  await assert.rejects(signChange(project.human('eva'), id, { as: 'eva', role: 'quality' }), /is made as owner, not as quality/)
  assert.throws(() => simulateSignature(project.agent('demo'), id, 'ana'), /only in demo projects/)
  assert.equal(signatureCount(project, id), 0)
  await signChange(project.human('eva'), id, { as: 'eva' })
  assert.equal(signatureCount(project, id), 1)
})

test('a signature covers what the signer saw: if the record moves while they sign, nothing is signed', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const { id, dev } = readyForSignature(project)
  const ana = project.human('ana')
  const distracted = { ...ana, ask: async () => {
    addNote(dev, id, { text: 'Slipped in while the owner was reading.' })
    return 'Ana Rivera'
  } }
  await assert.rejects(signChange(distracted, id, { as: 'ana' }), /changed while this was being prepared/)
  assert.equal(signatureCount(project, id), 0)
  await signChange(ana, id, { as: 'ana' })
  assert.equal(signatureCount(project, id), 1)
})

test('SSH signatures: T3 approvals are signed with a key and anyone can check them', { skip: !sshKeygenAvailable() && 'ssh-keygen is not installed' }, async (t) => {
  const keys = fs.mkdtempSync(path.join(os.tmpdir(), 'franken-keys-'))
  t.after(() => fs.rmSync(keys, { recursive: true, force: true }))
  const anaKey = makeSshKey(keys, 'ana')
  const luisKey = makeSshKey(keys, 'luis')
  const signers = [
    { ...SIGNERS[0], ssh_public_key: anaKey.publicKey },
    { ...SIGNERS[1], ssh_public_key: luisKey.publicKey },
  ]
  const project = setup(t, { tier: 'T3', signers })
  const ana = project.human('ana')
  const luis = project.human('luis')
  const dev = project.agent('implementer')
  const { record, statement } = seedStatement(project)
  await attestStatements(ana, record, { as: 'ana' })
  const { id } = openChange(dev, { title: 'Lock the batch record after release', reason: 'A released record must not change.', scope: ['code/**'], sources: [statement] })
  addRequirement(dev, id, { text: 'A released batch record refuses every edit.', acceptance: 'A run tries to edit a released record and is refused.', sources: [statement] })
  await signChange(ana, id, { as: 'ana', meaning: 'requirements-approval', method: 'typed' })
  assessRisk(dev, id, { items: [{ hazard: 'An edit slips through', severity: 5, probability: 2, detectability: 3, mitigation: 'Refuse at the storage layer' }] })
  recordPlan(dev, id, { summary: 'Refuse edits to released records.', steps: ['add the check', 'test it'], rollback: 'Revert the commit.' })
  project.write('code/lock.js', 'export const canEdit = (record) => !record.released\n')
  recordWork(dev, id, { summary: 'Added the lock.', files: ['code/lock.js'] })
  proveAndReview(project, id, { dev })

  await assert.rejects(signChange(ana, id, { as: 'ana', method: 'typed' }), /signed with an SSH key/)
  await assert.rejects(signChange(ana, id, { as: 'ana', key: luisKey.privateKey }), /not the one registered for Ana Rivera/)
  await assert.rejects(signChange(ana, id, { as: 'ana', key: path.join(keys, 'missing') }), /No SSH private key/)
  const first = await signChange(ana, id, { as: 'ana', key: anaKey.privateKey })
  assert.equal(first.method, 'ssh')
  assert.equal(inspectChange(dev, id).report.status, 'in-review')
  await signChange(luis, id, { as: 'luis', key: luisKey.privateKey })
  assert.equal(inspectChange(dev, id).report.status, 'approved')
  closeChange(dev, id)
  const verified = verifyAll(dev)
  assert.ok(verified.ok, verified.problems.map((problem) => problem.message).join('\n'))

  // A forged approval: the chain is valid, but the signature was made with someone else's key.
  const forged = openChange(dev, { title: 'A second change to forge on', reason: 'Used to plant a forged signature.', scope: ['code/**'], sources: [statement] })
  const head = readStream(project.root, forged.id).at(-1).hash
  const covers = { head, manifest: null }
  const sig = sshSign(signaturePayload({ stream: forged.id, meaning: 'approval', signer: 'ana', role: 'owner', covers }), luisKey.privateKey)
  appendEvent(dev, forged.id, 'signature', { id: `${forged.id}.S1`, signer: 'ana', name: 'Ana Rivera', role: 'owner', meaning: 'approval', method: 'ssh', statement: 'Forged.', covers, sig }, { kind: 'human', id: 'ana', name: 'Ana Rivera' })
  const problems = verifyAll(dev).problems.map((problem) => problem.code)
  assert.ok(problems.includes('bad-signature'), problems.join())
})

test('SSH verify is exact: the right key over the right payload, nothing else', { skip: !sshKeygenAvailable() && 'ssh-keygen is not installed' }, (t) => {
  const keys = fs.mkdtempSync(path.join(os.tmpdir(), 'franken-keys-'))
  t.after(() => fs.rmSync(keys, { recursive: true, force: true }))
  const mine = makeSshKey(keys, 'mine')
  const other = makeSshKey(keys, 'other')
  const payload = signaturePayload({ stream: 'CR-0001', meaning: 'approval', signer: 'ana', role: 'owner', covers: { head: 'a'.repeat(64), manifest: null } })
  const sig = sshSign(payload, mine.privateKey)
  assert.ok(sshVerify(payload, sig, 'ana', mine.publicKey).ok)
  assert.ok(!sshVerify(payload, sig, 'ana', other.publicKey).ok)
  assert.ok(!sshVerify(payload.replace('approval', 'rejection'), sig, 'ana', mine.publicKey).ok)
  assert.ok(!sshVerify(payload, sig, 'ana', '').ok)
})

test('human record: an agent can write down what was said, but only the human can attest it', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const scribe = project.agent('scribe')
  const ana = project.human('ana')
  const { id: record } = openHumanRecord(scribe, { title: 'Kickoff call', kind: 'meeting-transcript', participants: ['Ana Rivera', 'Luis Ortiz'], note: 'Auto-transcribed; small talk left out.' })
  const first = addStatement(scribe, record, { text: 'Cada cambio tiene que tener un reasoning.', speaker: 'Ana Rivera', at: '16:58', lang: 'es' })
  const second = addStatement(scribe, record, { text: 'It was raining that day.', speaker: 'Luis Ortiz', kind: 'context' })
  assert.deepEqual([first.id, second.id], ['HS-0001', 'HS-0002'])
  assert.throws(() => addStatement(scribe, record, { text: 'I typed this myself.', speaker: 'Ana Rivera', origin: 'typed' }), /Only a human at a terminal/)
  let statements = loadStatements(project.root)
  assert.deepEqual([statements.get('HS-0001').origin, statements.get('HS-0001').attested, statements.get('HS-0001').recorded_by.kind], ['transcribed', false, 'agent'])

  await assert.rejects(attestStatements(scribe, record, {}), /needs a human at an interactive terminal/)
  await assert.rejects(attestStatements(project.human('ana', { types: 'someone else' }), record, { as: 'ana' }), /does not match the signer/)
  await assert.rejects(attestStatements(ana, record, { as: 'ana', ids: ['HS-0009'] }), /HS-0009 not found/)
  await attestStatements(ana, record, { as: 'ana', ids: ['HS-0001'] })
  statements = loadStatements(project.root)
  assert.deepEqual([statements.get('HS-0001').attested, statements.get('HS-0001').attested_by, statements.get('HS-0002').attested], [true, 'ana', false])

  withdrawStatement(scribe, record, { id: 'HS-0002', reason: 'Not relevant to the project.' })
  await assert.rejects(attestStatements(ana, record, { as: 'ana' }), /no statements waiting/)
  const { id: change } = openChange(scribe, { title: 'Use the statement', reason: 'Checks that a withdrawn statement cannot back a requirement.' })
  assert.throws(() => addRequirement(scribe, change, { text: 'A requirement built on a withdrawn statement.', sources: ['HS-0002'] }), /was withdrawn/)
  assert.ok(verifyAll(scribe).ok)
})

test('human record: what a human types at the terminal is attested as it is written', (t) => {
  const project = setup(t, { tier: 'T2' })
  assert.throws(() => say(project.agent('implementer'), 'Ship it.', { as: 'ana' }), /needs a human at an interactive terminal/)
  const ana = project.human('ana')
  const one = say(ana, 'Marketing posts never state a health claim without a source.', { as: 'ana' })
  const two = say(ana, 'I prefer short reports.', { as: 'ana', kind: 'context' })
  assert.equal(one.record, two.record)
  const [record] = loadHumanRecords(project.root)
  assert.equal(record.kind, 'typed')
  assert.deepEqual(record.statements.map((statement) => [statement.id, statement.origin, statement.attested, statement.attested_by, statement.kind]), [
    ['HS-0001', 'typed', true, 'ana', 'directive'],
    ['HS-0002', 'typed', true, 'ana', 'context'],
  ])
  assert.ok(verifyAll(ana).ok)
})
