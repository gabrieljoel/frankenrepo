// State: one JSON picture of the whole project, derived from the records and the config.
// The dashboard, the wiki export and `./franken status` all read this and nothing else.
// Print it with `./franken state --json`; a sample lives in tools/franken/test/fixtures/.
//
// Top-level keys:
//   engine, generated_at, project, tiers, taxonomy, integrity, inbox, changes, human, trace,
//   references, controls, org, scorecards, allocation, critique, workflows, signers
import fs from 'node:fs'
import { attentionItems, belowTierWarning } from './attention.mjs'
import { governingTier } from './base-branch.mjs'
import { clauseIndex, loadAgents, loadControls, loadDepartments, loadProject, loadReferences, loadSigners, loadTaxonomy, loadWorkflows, tierOf, tierRank } from './config.mjs'
import { inspectChange } from './changes.mjs'
import { verifyAll } from './check.mjs'
import { TIERS } from './events.mjs'
import { actorRef, foldHumanRecord } from './fold.mjs'
import { assignDistinct, currency, standingVerdicts } from './gates.mjs'
import { listStreamIds, readStream } from './ledger.mjs'
import { agentScorecards, buildAllocation, critique, humanScorecards } from './metrics.mjs'
import { DIRS, at } from './paths.mjs'
import { readUsage } from './telemetry.mjs'
import { ENGINE } from './version.mjs'

const MS_PER_DAY = 86_400_000
const SUMMARY_CHARS = 160
const HUMAN_PHASES = ['requirements_approval', 'approval']

const clip = (value, length = SUMMARY_CHARS) => {
  const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > length ? `${flat.slice(0, length - 1)}…` : flat
}
const local = (id) => id.split('.').at(-1)

const SUMMARIES = {
  'cr.opened': (data) => `Opened: ${data.title}`,
  'scope.changed': (data) => `Scope changed: ${[...data.add.map((glob) => `+${glob}`), ...data.remove.map((glob) => `-${glob}`)].join(' ')}`,
  'requirement.added': (data) => `Requirement ${local(data.id)}: ${data.text}`,
  'requirement.retired': (data) => `Retired ${local(data.id)}: ${data.reason}`,
  'risk.assessed': (data) => `Risk assessed: ${data.items.length} risk(s), overall ${data.overall}`,
  'plan.recorded': (data) => `Plan: ${data.summary}`,
  'work.recorded': (data) => `Work: ${data.summary}`,
  'evidence.added': (data) => `Evidence ${local(data.id)} ${data.result === 'pass' ? 'passed' : 'failed'}: ${data.title}`,
  'review.recorded': (data) => `Review ${local(data.id)}, ${data.verdict}: ${data.reasoning}`,
  signature: (data) => `${data.name} signed ${data.meaning} as ${data.role}`,
  'cr.closed': (data) => `Closed: ${data.outcome}${data.note ? ` (${data.note})` : ''}`,
  'deviation.recorded': (data) => `Deviation ${local(data.id)} (${data.severity}): ${data.summary}`,
  note: (data) => data.text,
}

// The command that moves a change forward from each phase. Shown in status, the inbox and the dashboard.
const NEXT_STEP = {
  requirements_approval: (id) => `./franken sign ${id} --meaning requirements-approval`,
  risk: (id) => `./franken risk ${id} --item "hazard=<what could go wrong>; severity=3; probability=2; mitigation=<what we do about it>"`,
  plan: (id) => `./franken plan ${id} --summary "<approach>" --step "<step>" --rollback "<how to undo>"`,
  implementation: (id) => `./franken work ${id} --summary "<what was done>" --files <path>`,
  // The first requirement that still lacks evidence; none named when there is none (a T0 change has no requirements).
  evidence: (id, { report }) => `./franken evidence run ${id}${report.uncovered?.length ? ` --covers ${local(report.uncovered[0])}` : ''} -- <command that proves it>`,
  review: (id) => `./franken review ${id} --verdict approve --reasoning "<what was checked>"`,
  approval: (id) => `./franken sign ${id}`,
  approved: (id) => `./franken close ${id}`,
}
// Who runs the next step, apart from the command (next_note), so a Copy button copies a command a shell parses.
const NEXT_NOTE = {
  review: () => 'By an agent or person who did not do the work.',
  approval: ({ tier }) => approvalWho(tier.gates.approval),
}

// Who may sign, where the tier restricts it (T3: owner and quality, two different people, neither an author).
function approvalWho(gate) {
  if (!gate?.required) return null
  const roles = gate.roles ?? []
  const several = gate.distinct && roles.length > 1
  const parts = []
  if (several) parts.push(`${roles.join(' and ')} sign as ${roles.length === 2 ? 'two' : roles.length} different people`)
  if (gate.distinct_from_author) parts.push(several ? `${roles.length === 2 ? 'neither' : 'none'} of them an author of the work` : 'not an author of the work')
  return parts.length ? `${parts.join(', ').replace(/^./, (first) => first.toUpperCase())}.` : null
}

// What unblocks the requirements gate depends on what it is waiting for: a human attesting a source, a
// requirement that needs a standing source or an acceptance criterion, or a first requirement (and perhaps a
// statement to cite). A requirement is never edited: a wrong one is retired and added again.
function requirementsStep(agg, gate, statements) {
  const active = agg.requirements.filter((requirement) => !requirement.retired)
  const sourceOf = (id) => statements.get(id)
  const unattested = active.flatMap((requirement) => requirement.sources).map(sourceOf).find((statement) => statement && !statement.withdrawn && !statement.attested)
  const usable = [...statements.values()].filter((statement) => !statement.withdrawn)
  const citable = (usable.filter((statement) => statement.attested).at(-1) ?? usable.at(-1))?.id
  const flags = (sources = [], refs = []) => [...sources.map((id) => ` --source ${id}`), ...refs.map((ref) => ` --ref ${ref}`)].join('')
  const add = (sources, refs) => `./franken req add ${agg.id} --text "<what must be true>" --acceptance "<how we will know>"${flags(sources, refs)}`
  const retire = (requirement, why) => `./franken req retire ${agg.id} --id ${local(requirement.id)} --reason "${why}"`
  const recordStatement = `./franken human new --title "<the meeting or message that asked for this>", then ./franken human add HR-<id> --text "<their exact words>" --speaker "<who>"`
  const broken = active.find((requirement) => requirement.sources.some((id) => sourceOf(id)?.withdrawn) || (gate.trace && !requirement.sources.length && !requirement.refs.length))
  if (broken) {
    const standing = broken.sources.filter((id) => sourceOf(id) && !sourceOf(id).withdrawn)
    const sources = standing.length || broken.refs.length ? standing : citable ? [citable] : []
    if (gate.trace && !sources.length && !broken.refs.length) return { awaiting: 'agent', command: `${recordStatement}, then ${retire(broken, '<why>')}, then ${add(['HS-<the new statement>'])}` }
    return { awaiting: 'agent', command: `${retire(broken, '<why>')}, then ${add(sources, broken.refs)}` }
  }
  const noAcceptance = gate.acceptance && active.find((requirement) => !requirement.acceptance.trim())
  if (noAcceptance) return { awaiting: 'agent', command: `${retire(noAcceptance, 'it has no acceptance criterion')}, then ${add(noAcceptance.sources, noAcceptance.refs)}` }
  if (gate.sources_attested && unattested) return { awaiting: 'human', command: `./franken human attest ${unattested.record}` }
  if (!active.length || active.length < gate.min) {
    if (gate.trace && !citable) return { awaiting: 'agent', command: recordStatement }
    return { awaiting: 'agent', command: add(gate.trace ? [citable] : []) }
  }
  return { awaiting: 'agent', command: `./franken status ${agg.id}` }
}

// A rejection asks for rework before anything else. A human rejection: new work first. A reviewer's rejection:
// rework by someone other than that reviewer, then the reviewer records a later approve or reject in the same lens.
// It returns the command alone (so a Copy button copies something a shell parses) and, apart, a note that says who
// runs it. An inherited rejection (CONTRACT C10) is named by its full id, since it belongs to the cancelled change.
function rejectionStep(agg, report) {
  const gateOf = (key) => report.gates.find((gate) => gate.key === key)
  const work = `./franken work ${agg.id} --summary "<what was reworked>" --files <path>`
  if (gateOf('approval').status === 'rejected') return { command: work, note: null }
  if (report.phase !== 'review' || gateOf('review').status !== 'rejected') return null
  const rejections = standingVerdicts(agg).filter((review) => review.verdict === 'reject')
  const reviewers = [...new Set(rejections.map((review) => actorRef(review.actor)))].join(', ')
  if (rejections.some((review) => !agg.work.some((entry) => entry.seq > review.seq))) return { command: work, note: `By someone other than ${reviewers}; then the reviewer reviews again.` }
  const [first] = rejections
  return {
    command: `./franken review ${agg.id} --verdict approve${first.lens ? ` --lens ${first.lens}` : ''} --reasoning "<what was checked>"`,
    note: `By ${actorRef(first.actor)}, whose rejection ${first.inherited_from ? first.id : local(first.id)} stands.`,
  }
}

function changeView(inspected, { now, statements, clauses }) {
  const { agg, report, manifest, tier, events } = inspected
  const { isCurrent } = currency(agg, tier, manifest)
  const requirementEvidence = (requirement) => {
    const covering = agg.evidence.filter((item) => item.covers.includes(requirement.id))
    const latest = covering.filter(isCurrent).at(-1)
    if (latest) return { status: latest.result, id: latest.id }
    return covering.length ? { status: 'stale', id: covering.at(-1).id } : { status: 'none', id: null }
  }
  const phase = report.phase
  const requirements = phase === 'requirements' ? requirementsStep(agg, tier.gates.requirements, statements) : null
  const rework = agg.closed || requirements ? null : rejectionStep(agg, report)
  return {
    id: agg.id,
    title: agg.title,
    kind: agg.kind,
    tier: agg.tier,
    reason: agg.reason,
    requested_by: agg.requested_by,
    opened_at: agg.opened_at,
    opened_by: actorRef(agg.opened_by),
    updated_at: agg.updated_at,
    days_open: Math.max(0, Math.floor(((agg.closed ? new Date(agg.closed.ts) : now) - new Date(agg.opened_at)) / MS_PER_DAY)),
    scope: agg.scope,
    sources: agg.sources,
    corrects: agg.corrects,
    external_ref: agg.external_ref,
    status: report.status,
    phase,
    awaiting: agg.closed ? null : requirements ? requirements.awaiting : rework ? 'agent' : HUMAN_PHASES.includes(phase) && (phase !== 'approval' || report.ready.approval) ? 'human' : 'agent',
    next_step: agg.closed ? null : (requirements?.command ?? rework?.command ?? NEXT_STEP[phase]?.(agg.id, { report, tier }) ?? null),
    next_note: agg.closed || requirements ? null : rework ? rework.note : (NEXT_NOTE[phase]?.({ report, tier }) ?? null),
    gates: report.gates,
    ready: report.ready,
    currency: report.currency,
    manifest,
    authors: [...new Set(agg.work.map((work) => actorRef(work.actor)))],
    requirements: agg.requirements.map((requirement) => ({
      id: requirement.id,
      text: requirement.text,
      acceptance: requirement.acceptance,
      priority: requirement.priority,
      sources: requirement.sources,
      refs: requirement.refs,
      retired: requirement.retired,
      retired_reason: requirement.retired_reason,
      evidence: requirementEvidence(requirement),
      unattested_sources: requirement.sources.filter((source) => !statements.get(source)?.attested),
      unknown_refs: requirement.refs.filter((ref) => !clauses.has(ref)),
    })),
    risk: agg.risk && { method: agg.risk.method, overall: agg.risk.overall, rationale: agg.risk.rationale ?? null, items: agg.risk.items, by: actorRef(agg.risk.actor), at: agg.risk.ts },
    plan: agg.plan && { summary: agg.plan.summary, steps: agg.plan.steps, rollback: agg.plan.rollback, test_strategy: agg.plan.test_strategy, by: actorRef(agg.plan.actor), at: agg.plan.ts },
    work: agg.work.map((work) => ({ summary: work.summary, files: work.files, commit: work.commit ?? null, by: actorRef(work.actor), agent_version: work.actor.agent_version ?? null, at: work.ts })),
    evidence: agg.evidence.map((item) => ({ id: item.id, kind: item.kind, title: item.title, result: item.result, covers: item.covers, command: item.command ?? null, exit_code: item.exit_code ?? null, artifact: item.artifact?.path ?? null, text: item.text ?? null, current: isCurrent(item), by: actorRef(item.actor), at: item.ts })),
    reviews: agg.reviews.map((review) => ({ id: review.id, role: review.role, lens: review.lens ?? null, verdict: review.verdict, reasoning: review.reasoning, findings: review.findings, current: isCurrent(review), by: actorRef(review.actor), model: review.actor.model ?? null, at: review.ts, inherited_from: review.inherited_from ?? null })),
    signatures: agg.signatures.map((signature) => ({ id: signature.id, signer: signature.signer, name: signature.name, role: signature.role, meaning: signature.meaning, method: signature.method, statement: signature.statement, reason: signature.reason ?? null, at: signature.ts })),
    deviations: agg.deviations.map((deviation) => ({ id: deviation.id, summary: deviation.summary, severity: deviation.severity, root_cause: deviation.root_cause, detected_by: deviation.detected_by, attributed_to: deviation.attributed_to, corrective: deviation.corrective, at: deviation.ts })),
    closed: agg.closed && { outcome: agg.closed.outcome, note: agg.closed.note ?? '', commit: agg.closed.commit ?? null, at: agg.closed.ts, by: actorRef(agg.closed.actor) },
    events: agg.events,
    head: agg.head,
    timeline: events.map((event) => ({ seq: event.seq, at: event.ts, type: event.type, by: actorRef(event.actor), model: event.actor.model ?? null, summary: clip(SUMMARIES[event.type]?.(event.data) ?? event.type) })),
  }
}

function withTierWarning(view, governing) {
  const warning = belowTierWarning(view, governing)
  if (!warning) return { ...view, below_tier: null }
  return { ...view, awaiting: 'agent', next_step: warning.command, next_note: `${warning.why} ${warning.then}`, below_tier: warning }
}

// Who can sign, measured against what the tier's approval gate needs: no signer at all, a role no active signer
// holds, roles that need different people when too few people hold them, and, where approvals are signed with
// SSH keys, a signer with no key. A demo project signs with simulated signatures, so it needs no keys.
function signerSetup({ signers, tier, tierDef, demo }) {
  const items = []
  const active = signers.filter((signer) => signer.status === 'active')
  const ssh = tierDef.enforcement?.signature_method === 'ssh'
  const keyOption = ssh ? ' --ssh-key <path to .pub>' : ''
  const approval = tierDef.gates?.approval
  // A tier that needs no human signature (T0) has nothing to set up here.
  if (!approval?.required && !tierDef.gates?.requirements_approval?.required) return items
  const roles = approval?.required ? (approval.roles ?? []) : []
  const distinct = Boolean(approval?.distinct) && roles.length > 1
  const needs = roles.length ? ` Tier ${tier} approval needs ${roles.join(' and ')}${distinct ? `, held by ${roles.length} different people` : ''}.` : ''
  if (!active.length) {
    items.push({ kind: 'setup', priority: 'alert', for: 'human', record: null, title: 'No one can sign yet', detail: `qms/signers.json has no active signer, so nothing can be approved.${needs}`, command: `./franken signer add --name "<full name>" --email <git email> --role ${roles[0] ?? 'owner'}${keyOption}` })
    return items
  }
  const unheld = roles.filter((needed) => !active.some((signer) => signer.roles.includes(needed)))
  for (const role of unheld) {
    items.push({ kind: 'setup', priority: 'alert', for: 'human', record: null, title: `No active signer holds the ${role} role`, detail: `Tier ${tier} approval needs ${roles.join(' and ')}, so nothing can be approved until someone holds ${role}.`, command: `./franken signer add --name "<full name>" --email <git email> --role ${role}${keyOption}` })
  }
  // Every role is held, but by too few people: one person cannot fill two roles where the gate needs distinct signers.
  if (distinct && !unheld.length) {
    const holders = new Map(roles.map((role) => [role, active.filter((signer) => signer.roles.includes(role)).map((signer) => signer.id)]))
    if (!assignDistinct(roles, holders)) {
      const short = roles.find((role) => holders.get(role).length === 1) ?? roles.at(-1)
      const people = [...new Set(roles.flatMap((role) => holders.get(role)))].map((id) => active.find((signer) => signer.id === id).name)
      items.push({ kind: 'setup', priority: 'alert', for: 'human', record: null, title: `The approval roles need ${roles.length} different people`, detail: `Tier ${tier} approval needs ${roles.join(' and ')} signed by different people, and only ${people.join(' and ')} ${people.length === 1 ? 'holds' : 'hold'} them, so nothing can be approved.`, command: `./franken signer add --name "<full name>" --email <git email> --role ${short}${keyOption}` })
    }
  }
  if (ssh && !demo) {
    for (const signer of active.filter((item) => !item.ssh_public_key)) {
      items.push({ kind: 'setup', priority: 'alert', for: 'human', record: null, title: `${signer.name} has no SSH key`, detail: `Tier ${tier} approvals are signed with SSH keys, so ${signer.name} cannot sign one until a key is registered.`, command: `./franken signer key --id ${signer.id} --ssh-key <path to .pub>` })
    }
  }
  return items
}

function buildInbox({ changes, humanRecords, references, integrity, signers, tier, governing, tierDef, demo }) {
  const items = []
  const errors = integrity.problems.filter((problem) => problem.level === 'error')
  if (errors.length) items.push({ kind: 'integrity', priority: 'alert', for: 'human', record: null, title: `${errors.length} integrity problem${errors.length === 1 ? '' : 's'} in the records`, detail: clip(errors[0].message), command: './franken verify' })
  items.push(...signerSetup({ signers, tier, tierDef, demo }))
  // A change below the project's tier, or renumbered with signatures that no longer count (lib/attention.mjs).
  const attention = attentionItems(changes, governing)
  items.push(...attention.items)
  for (const change of changes) {
    if (change.closed || attention.skip.has(change.id)) continue
    const approval = change.gates.find((gate) => gate.key === 'approval')
    if (change.phase === 'requirements_approval' && change.gates.find((gate) => gate.key === 'requirements').status === 'done') {
      items.push({ kind: 'requirements-approval', priority: 'action', for: 'human', record: change.id, title: `${change.id}: approve the requirements`, detail: change.title, command: `./franken sign ${change.id} --meaning requirements-approval` })
    } else if (change.phase === 'approval' && change.ready.approval && approval.status !== 'rejected') {
      items.push({ kind: 'approval', priority: 'action', for: 'human', record: change.id, title: `${change.id}: ready for your signature`, detail: `${change.title}. ${approval.missing.join('; ')}`, command: `./franken sign ${change.id}` })
    } else if (change.status === 'approved') {
      items.push({ kind: 'close', priority: 'action', for: 'anyone', record: change.id, title: `${change.id}: approved, close it`, detail: change.title, command: `./franken close ${change.id}` })
    } else if (change.status === 'rejected') {
      const why = change.gates.filter((gate) => gate.status === 'rejected').flatMap((gate) => gate.missing.length ? gate.missing : [gate.detail])
      items.push({ kind: 'rework', priority: 'action', for: 'agent', record: change.id, title: `${change.id}: rejected, needs rework`, detail: clip(why.join('; ')), command: `./franken status ${change.id}` })
    }
  }
  // A mistake is recorded together with the change that corrects it (R3, SOP-004). A deviation with no corrective
  // change, and no later change opened with --corrects, is waiting for one.
  for (const change of changes) {
    for (const deviation of change.deviations.filter((item) => !item.corrective)) {
      const answered = changes.some((other) => other.corrects === change.id && other.status !== 'cancelled' && other.opened_at >= deviation.at)
      if (!answered) items.push({ kind: 'deviation', priority: 'action', for: 'agent', record: change.id, title: `${deviation.id}: no change corrects this deviation yet`, detail: clip(deviation.summary), command: `./franken open --corrects ${change.id} --title "<the fix>" --reason "${local(deviation.id)}: <what went wrong>"` })
    }
  }
  for (const record of humanRecords) {
    const pending = record.statements.filter((statement) => !statement.attested && !statement.withdrawn)
    if (pending.length) items.push({ kind: 'attestation', priority: 'action', for: 'human', record: record.id, title: `${record.id}: ${pending.length} statement${pending.length === 1 ? '' : 's'} not attested`, detail: `"${record.title}" was written down by someone else. Read it and sign for what you said.`, command: `./franken human attest ${record.id}` })
  }
  // Clauses matter where the tier traces requirements to them (T2, T3). Below that, only the clauses a requirement
  // of an open change cites are worth a human's time.
  const cited = new Set(changes.filter((change) => !change.closed).flatMap((change) => change.requirements.filter((requirement) => !requirement.retired).flatMap((requirement) => requirement.refs)))
  const traced = Boolean(tierDef.gates?.requirements?.trace)
  const unverified = references.flatMap((reference) => reference.clauses ?? []).filter((clause) => clause.verification?.status !== 'human-verified' && (traced || cited.has(clause.id))).length
  if (unverified) items.push({ kind: 'references', priority: 'info', for: 'human', record: null, title: `${unverified} reference clause${unverified === 1 ? '' : 's'} not verified by a human`, detail: 'Check each clause against the licensed source before relying on it in an audit.', command: './franken refs list --unverified' })
  const order = { alert: 0, action: 1, info: 2 }
  return items.sort((a, b) => order[a.priority] - order[b.priority])
}

function buildTrace({ changes, statements, clauses }) {
  const rows = []
  const cited = new Set()
  for (const change of changes) {
    // A cancelled change addresses nothing: what it cited is open again.
    if (change.status === 'cancelled') continue
    for (const source of change.sources) cited.add(source)
    for (const requirement of change.requirements) {
      if (requirement.retired) continue
      for (const source of requirement.sources) cited.add(source)
      const complete = requirement.evidence.status === 'pass' && ['approved', 'released'].includes(change.status)
      rows.push({
        requirement: requirement.id,
        text: requirement.text,
        acceptance: requirement.acceptance,
        change: change.id,
        change_title: change.title,
        change_status: change.status,
        sources: requirement.sources.map((id) => ({ id, text: clip(statements.get(id)?.text), attested: Boolean(statements.get(id)?.attested), record: statements.get(id)?.record ?? null })),
        refs: requirement.refs.map((id) => ({ id, title: clauses.get(id)?.title ?? null, standard: clauses.get(id)?.standard_short ?? null, locator: clauses.get(id)?.locator ?? null, verification: clauses.get(id)?.verification?.status ?? 'unknown' })),
        evidence: requirement.evidence,
        complete,
      })
    }
  }
  const unaddressed = [...statements.values()].filter((statement) => statement.kind === 'directive' && !statement.withdrawn && !cited.has(statement.id)).map((statement) => ({ id: statement.id, record: statement.record, text: clip(statement.text), attested: statement.attested }))
  return { rows, unaddressed, totals: { requirements: rows.length, complete: rows.filter((row) => row.complete).length, statements: statements.size, unaddressed: unaddressed.length } }
}

export function buildState(ctx, { manifests = true } = {}) {
  const root = ctx.root
  const now = ctx.now()
  const integrity = verifyAll(ctx)
  const intact = new Set(integrity.streams.filter((stream) => stream.ok).map((stream) => stream.id))
  const project = loadProject(root)
  const taxonomy = loadTaxonomy(root)
  const signers = loadSigners(root)
  const references = loadReferences(root)
  const controls = loadControls(root).controls ?? []
  const departments = loadDepartments(root)
  const agents = loadAgents(root)
  const workflows = loadWorkflows(root)
  const clauses = clauseIndex(references)
  const humanRecords = listStreamIds(root, 'HR').filter((id) => intact.has(id)).map((id) => foldHumanRecord(readStream(root, id)))
  const statements = new Map(humanRecords.flatMap((record) => record.statements.map((statement) => [statement.id, statement])))
  // One change that cannot be evaluated (a scope that no longer resolves, a tier the taxonomy lost) is reported
  // as a warning; it must not take the state of every other change down with it.
  const inspected = listStreamIds(root, 'CR')
    .filter((id) => intact.has(id))
    .flatMap((id) => {
      try {
        return [inspectChange(ctx, id, { manifest: manifests, taxonomy, statements })]
      } catch (error) {
        integrity.problems.push({ level: 'warn', code: 'change-unreadable', where: id, message: `${id}: cannot be evaluated: ${error.message}` })
        return []
      }
    })
  // The tier a change is judged against (CONTRACT C6): the default branch's, never an uncommitted edit. An open
  // change below it covers nothing, so its next step is to cancel it and open a new one, never to sign it.
  const governing = governingTier(root, project)
  const changes = inspected.map((item) => withTierWarning(changeView(item, { now, statements, clauses }), governing))
  const usage = readUsage(root)
  const cards = agentScorecards(inspected)
  const cardById = new Map(cards.map((card) => [card.id, card]))
  const allocation = buildAllocation({ usage, changes: inspected, agents, departments })
  const usedClauses = new Map()
  const cite = (clauseId, by) => usedClauses.set(clauseId, [...(usedClauses.get(clauseId) ?? []), by])
  for (const change of changes) for (const requirement of change.requirements) for (const ref of requirement.refs) cite(ref, requirement.id)
  for (const control of controls) for (const ref of control.refs ?? []) cite(ref, control.id)
  const tierDef = tierOf(taxonomy, project.tier)

  return {
    engine: ENGINE,
    generated_at: now.toISOString(),
    project: { ...project, tier_name: tierDef.name, tier_summary: tierDef.summary, type_label: taxonomy.project_types?.[project.type]?.label ?? project.type },
    tiers: TIERS.map((id) => ({ id, ...taxonomy.tiers[id], current: id === project.tier })),
    taxonomy: { version: taxonomy.version, dimensions: taxonomy.dimensions, project_types: taxonomy.project_types, stages: taxonomy.stages ?? {} },
    integrity: { ok: integrity.ok, streams: integrity.streams, errors: integrity.problems.filter((problem) => problem.level === 'error'), warnings: integrity.problems.filter((problem) => problem.level === 'warn') },
    inbox: buildInbox({ changes, humanRecords, references, integrity, signers, tier: project.tier, governing, tierDef, demo: project.demo === true }),
    changes,
    human: {
      records: humanRecords.map((record) => ({
        id: record.id,
        title: record.title,
        kind: record.kind,
        occurred_at: record.occurred_at,
        participants: record.participants,
        note: record.note,
        opened_by: actorRef(record.opened_by),
        opened_at: record.opened_at,
        statements: record.statements.map((statement) => ({ id: statement.id, text: statement.text, speaker: statement.speaker, at: statement.at ?? null, lang: statement.lang ?? null, kind: statement.kind, origin: statement.origin, recorded_by: actorRef(statement.recorded_by), recorded_at: statement.recorded_at, attested: statement.attested, attested_by: statement.attested_by, attested_at: statement.attested_at, withdrawn: statement.withdrawn })),
      })),
      totals: { statements: statements.size, attested: [...statements.values()].filter((statement) => statement.attested).length },
    },
    trace: buildTrace({ changes, statements, clauses }),
    references: references.map((reference) => ({
      id: reference.id,
      title: reference.title,
      short: reference.short,
      publisher: reference.publisher,
      edition: reference.edition,
      kind: reference.kind,
      jurisdiction: reference.jurisdiction ?? null,
      url: reference.url ?? null,
      license: reference.license ?? null,
      status: reference.status,
      clauses: (reference.clauses ?? []).map((clause) => ({ ...clause, used_by: usedClauses.get(clause.id) ?? [] })),
    })),
    controls: controls.map((control) => ({ ...control, applies: control.tiers.includes(project.tier), refs: (control.refs ?? []).map((id) => ({ id, title: clauses.get(id)?.title ?? null, standard: clauses.get(id)?.standard_short ?? null, locator: clauses.get(id)?.locator ?? null })) })),
    org: {
      departments: departments.map((department) => ({ ...department, agents: agents.filter((agent) => agent.department === department.id).map((agent) => agent.id) })),
      agents: agents.map((agent) => ({ id: agent.id, name: agent.name, department: agent.department, role: agent.role, reports_to: agent.reports_to, version: agent.version, status: agent.status, model: agent.model, effort: agent.effort ?? null, mission: agent.mission, responsibilities: agent.responsibilities, never: agent.never ?? [], tools: agent.tools, qualification: agent.qualification ?? [], kpis: agent.kpis ?? [], compiled: fs.existsSync(at(root, DIRS.claudeAgents, `${agent.id}.md`)), scorecard: cardById.get(agent.id) ?? null })),
      unregistered: cards.filter((card) => !agents.some((agent) => agent.id === card.id)).map((card) => card.id),
    },
    scorecards: { agents: cards, humans: humanScorecards(inspected, humanRecords) },
    allocation,
    critique: critique({ allocation, project, taxonomy, changes: inspected, departments, now }),
    workflows: workflows.map((workflow) => ({ ...workflow, compiled: fs.existsSync(at(root, DIRS.claudeWorkflows, `${workflow.name}.js`)) })),
    signers: signers.map((signer) => ({ id: signer.id, name: signer.name, roles: signer.roles, status: signer.status, has_ssh_key: Boolean(signer.ssh_public_key), github: signer.github ?? null })),
    tier_rank: tierRank(project.tier),
  }
}
