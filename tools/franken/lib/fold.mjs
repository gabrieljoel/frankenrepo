// Folding: turn a stream of events into the current picture of a record.
// The events are the truth; everything here is derived and can be rebuilt at any time.

import { sameName, slug } from './util.mjs'

export const actorRef = (actor) => `${actor.kind}:${actor.id}`

// Is this actor the same person as this signer (CONTRACT C11)? Ids first. A human actor recorded under another
// id (a record written before work needed a registered signer, or a git name that became an id) still matches by
// name. Used by sign (signoff.mjs) and by the approval gate (gates.mjs).
export function samePerson(actor, signer) {
  if (!actor || !signer || actor.kind !== 'human') return false
  if (actor.id === signer.id) return true
  return sameName(actor.name, signer.name) || (slug(signer.name) !== '' && actor.id === slug(signer.name))
}

// When a signature goes out of date (CONTRACT C13). After a signature, these events change what it approved: the
// work, the evidence for it, a review of it, the requirements, the risk, the plan and the scope. Another signature,
// a note, a deviation and the close do not. A human rejection also counts: it asks for rework, so an approval made
// before it no longer stands. A requirements approval is judged by lastRequirementChangeSeq instead, so risk, plan
// and work recorded after it (the T3 order) leave it standing.
export const INVALIDATING_EVENTS = ['scope.changed', 'requirement.added', 'requirement.retired', 'risk.assessed', 'plan.recorded', 'work.recorded', 'evidence.added', 'review.recorded']
const invalidates = (event) => INVALIDATING_EVENTS.includes(event.type) || (event.type === 'signature' && event.data?.meaning === 'rejection')

export function foldChange(events) {
  const first = events[0]
  const last = events.at(-1)
  const agg = {
    id: first.stream,
    title: first.data.title,
    kind: first.data.kind,
    reason: first.data.reason,
    requested_by: first.data.requested_by,
    tier: first.data.tier,
    scope: [...first.data.scope],
    sources: [...first.data.sources],
    corrects: first.data.corrects ?? null,
    external_ref: first.data.external_ref ?? null,
    opened_at: first.ts,
    opened_by: first.actor,
    updated_at: last.ts,
    head: last.hash,
    events: events.length,
    requirements: [],
    risk: null,
    plan: null,
    work: [],
    evidence: [],
    reviews: [],
    signatures: [],
    deviations: [],
    notes: [],
    closed: null,
    // Sequence numbers the gates compare against.
    lastRequirementChangeSeq: 0,
    lastWorkSeq: 0,
    // The last event that makes an earlier approval meaningless: the content, the plan or the verdicts moved.
    lastInvalidatingSeq: 0,
  }
  for (const event of events.slice(1)) {
    const meta = { seq: event.seq, ts: event.ts, actor: event.actor }
    const data = event.data
    if (invalidates(event)) agg.lastInvalidatingSeq = event.seq
    switch (event.type) {
      case 'scope.changed':
        agg.scope = [...agg.scope.filter((glob) => !data.remove.includes(glob)), ...data.add.filter((glob) => !agg.scope.includes(glob))]
        break
      case 'requirement.added':
        agg.requirements.push({ ...data, retired: false, retired_reason: null, ...meta })
        agg.lastRequirementChangeSeq = event.seq
        break
      case 'requirement.retired': {
        const requirement = agg.requirements.find((item) => item.id === data.id)
        if (requirement) {
          requirement.retired = true
          requirement.retired_reason = data.reason
        }
        agg.lastRequirementChangeSeq = event.seq
        break
      }
      case 'risk.assessed':
        agg.risk = { ...data, ...meta }
        break
      case 'plan.recorded':
        agg.plan = { ...data, ...meta }
        break
      case 'work.recorded':
        agg.work.push({ ...data, ...meta })
        agg.lastWorkSeq = event.seq
        break
      case 'evidence.added':
        agg.evidence.push({ ...data, ...meta })
        break
      case 'review.recorded':
        agg.reviews.push({ ...data, ...meta })
        break
      case 'signature':
        agg.signatures.push({ ...data, ...meta })
        break
      case 'deviation.recorded':
        agg.deviations.push({ ...data, ...meta })
        break
      case 'note':
        agg.notes.push({ ...data, ...meta })
        break
      case 'cr.closed':
        agg.closed = { ...data, ...meta }
        break
      default:
        break
    }
  }
  return agg
}

export function foldHumanRecord(events) {
  const first = events[0]
  const record = {
    id: first.stream,
    title: first.data.title,
    kind: first.data.kind,
    occurred_at: first.data.occurred_at,
    participants: first.data.participants,
    note: first.data.note,
    opened_at: first.ts,
    opened_by: first.actor,
    head: events.at(-1).hash,
    events: events.length,
    attestations: 0,
    statements: [],
  }
  for (const event of events.slice(1)) {
    const data = event.data
    if (event.type === 'statement.recorded') {
      record.statements.push({
        ...data,
        record: record.id,
        seq: event.seq,
        recorded_at: event.ts,
        recorded_by: event.actor,
        attested: false,
        attested_by: null,
        attested_at: null,
        attested_method: null,
        withdrawn: false,
        withdrawn_reason: null,
      })
    } else if (event.type === 'statement.attested') {
      record.attestations += 1
      for (const statement of record.statements) {
        if (!data.ids.includes(statement.id)) continue
        statement.attested = true
        statement.attested_by = data.signer
        statement.attested_at = event.ts
        statement.attested_method = data.method
      }
    } else if (event.type === 'statement.withdrawn') {
      const statement = record.statements.find((item) => item.id === data.id)
      if (statement) {
        statement.withdrawn = true
        statement.withdrawn_reason = data.reason
      }
    }
  }
  return record
}
