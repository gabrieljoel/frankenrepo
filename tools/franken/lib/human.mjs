// The human record: what a human actually said, word for word, kept apart from anything an agent wrote.
// A statement is either typed by the human at a terminal (attested as it is written) or transcribed by
// someone else and marked "not attested" until a human signs for it. Requirements trace back to these.
import { hashOf } from './canon.mjs'
import { foldHumanRecord } from './fold.mjs'
import { appendEvent, createStream, listStreamIds, readStream, withLock } from './ledger.mjs'
import { defaultKeyPath, requireHumanSigner, signaturePayload, sshSign, sshVerify, typedConfirmation } from './sign.mjs'
import { asArray, fail, pad } from './util.mjs'

const STATEMENT_NUMBER = /^HS-(\d{4,})$/
const PREVIEW_COUNT = 5
const PREVIEW_CHARS = 100

export function loadHumanRecords(root) {
  return listStreamIds(root, 'HR').map((id) => foldHumanRecord(readStream(root, id)))
}

export function loadStatements(root) {
  const statements = new Map()
  for (const record of loadHumanRecords(root)) for (const statement of record.statements) statements.set(statement.id, statement)
  return statements
}

export function openHumanRecord(ctx, { title, kind = 'meeting-transcript', occurred_at = null, participants = [], note = '' }) {
  return createStream(ctx, 'HR', { title, kind, occurred_at, participants: asArray(participants), note }, ctx.actor)
}

// Statement numbers are global across records, so "HS-0012" means one thing everywhere.
function nextStatementId(root) {
  let highest = 0
  for (const statement of loadStatements(root).values()) highest = Math.max(highest, Number(STATEMENT_NUMBER.exec(statement.id)[1]))
  return `HS-${pad(highest + 1)}`
}

export function addStatement(ctx, recordId, { text, speaker, at, lang, kind = 'directive', origin }) {
  const interactiveHuman = ctx.actor.kind === 'human' && ctx.tty
  const chosen = origin ?? (interactiveHuman ? 'typed' : 'transcribed')
  if (chosen === 'typed' && !interactiveHuman) fail('not-human', 'Only a human at a terminal can record a "typed" statement. Record what a human said elsewhere as "transcribed" or "typed-to-agent"; it stays unattested until they sign for it.')
  return withLock(ctx.root, 'new-HS', () => {
    const id = nextStatementId(ctx.root)
    const data = { id, text, speaker: speaker ?? ctx.actor.name ?? ctx.actor.id, kind, origin: chosen, ...(at ? { at } : {}), ...(lang ? { lang } : {}) }
    const event = appendEvent(ctx, recordId, 'statement.recorded', data, ctx.actor)
    return { id, event }
  })
}

export function withdrawStatement(ctx, recordId, { id, reason }) {
  const record = foldHumanRecord(readStream(ctx.root, recordId))
  if (!record.statements.some((statement) => statement.id === id)) fail('unknown-statement', `${id} is not in ${recordId}.`)
  return appendEvent(ctx, recordId, 'statement.withdrawn', { id, reason }, ctx.actor)
}

function attestation(recordId, record, targets, signer, { method, sig, statement }) {
  const digest = hashOf(targets.map((item) => [item.id, item.text]))
  const covers = { head: record.head, manifest: null, digest }
  const data = {
    id: `${recordId}.S${record.attestations + 1}`,
    ids: targets.map((item) => item.id),
    signer: signer.id,
    name: signer.name,
    method,
    statement,
    covers,
    ...(sig ? { sig } : {}),
  }
  return { data, covers }
}

// A human signs for statements someone else wrote down: "yes, that is what I said".
export async function attestStatements(ctx, recordId, { ids, method = 'typed', key, as } = {}) {
  const signer = requireHumanSigner(ctx, { as })
  const record = foldHumanRecord(readStream(ctx.root, recordId))
  const wanted = asArray(ids)
  const open = record.statements.filter((statement) => !statement.withdrawn && !statement.attested)
  const targets = wanted.length ? record.statements.filter((statement) => wanted.includes(statement.id)) : open
  const unknown = wanted.filter((id) => !record.statements.some((statement) => statement.id === id))
  if (unknown.length) fail('unknown-statement', `${unknown.join(', ')} not found in ${recordId}.`)
  if (!targets.length) fail('nothing-to-attest', `${recordId} has no statements waiting for attestation.`)
  const withdrawn = targets.filter((statement) => statement.withdrawn)
  if (withdrawn.length) fail('withdrawn', `${withdrawn.map((statement) => statement.id).join(', ')} was withdrawn and cannot be attested.`)
  const statement = `${signer.name} attests that ${targets.length === 1 ? 'this statement is' : `these ${targets.length} statements are`} what was said, as recorded in ${recordId}.`
  const draft = attestation(recordId, record, targets, signer, { method, statement })
  let sig
  if (method === 'ssh') {
    const payload = signaturePayload({ stream: recordId, meaning: 'attestation', signer: signer.id, role: 'speaker', covers: draft.covers })
    sig = sshSign(payload, key ?? defaultKeyPath())
    const checked = sshVerify(payload, sig, signer.id, signer.ssh_public_key)
    if (!checked.ok) fail('wrong-key', `That key is not the one registered for ${signer.name}: ${checked.detail}`)
  } else {
    const preview = targets.slice(0, PREVIEW_COUNT).map((item) => `  ${item.id}  "${item.text.slice(0, PREVIEW_CHARS)}${item.text.length > PREVIEW_CHARS ? '…' : ''}"`)
    const more = targets.length > PREVIEW_COUNT ? [`  …and ${targets.length - PREVIEW_COUNT} more (./franken human list ${recordId})`] : []
    await typedConfirmation(ctx, signer, [`Record:  ${recordId}  ${record.title}`, `Attest:  ${targets.length} statement(s) as what was actually said`, ...preview, ...more])
  }
  const { data } = attestation(recordId, record, targets, signer, { method, sig, statement })
  const actor = { kind: 'human', id: signer.id, name: signer.name }
  return appendEvent(ctx, recordId, 'statement.attested', data, actor, { expectHead: record.head })
}

// A human types a statement directly. Typing it at the terminal is the attestation.
export function say(ctx, text, { kind = 'directive', as } = {}) {
  const signer = requireHumanSigner(ctx, { as })
  const actor = { kind: 'human', id: signer.id, name: signer.name }
  const human = { ...ctx, actor }
  const today = ctx.now().toISOString().slice(0, 10)
  const title = `Typed statements, ${signer.name}, ${today}`
  const existing = loadHumanRecords(ctx.root).find((record) => record.kind === 'typed' && record.title === title)
  const recordId = existing?.id ?? openHumanRecord(human, { title, kind: 'typed', occurred_at: today, participants: [signer.name], note: 'Typed directly by the signer at an interactive terminal.' }).id
  const added = addStatement(human, recordId, { text, speaker: signer.name, kind, origin: 'typed' })
  const record = foldHumanRecord(readStream(ctx.root, recordId))
  const target = record.statements.find((statement) => statement.id === added.id)
  const statement = `Typed directly by ${signer.name} at an interactive terminal.`
  const { data } = attestation(recordId, record, [target], signer, { method: 'typed', statement })
  appendEvent(ctx, recordId, 'statement.attested', data, actor, { expectHead: record.head })
  return { id: added.id, record: recordId }
}

// Demo projects only: a simulated human attests. verify rejects simulated signatures outside a demo.
export function simulateAttestation(ctx, recordId, signer) {
  const record = foldHumanRecord(readStream(ctx.root, recordId))
  const targets = record.statements.filter((statement) => !statement.withdrawn && !statement.attested)
  if (!targets.length) return null
  const statement = `${signer.name} attests these statements (simulated).`
  const { data } = attestation(recordId, record, targets, signer, { method: 'simulated', statement })
  return appendEvent(ctx, recordId, 'statement.attested', data, { kind: 'human', id: signer.id, name: signer.name })
}
