// Gates: what a change must show before it can move on. Which gates apply, and how strict each is,
// comes from the tier in qms/taxonomy.json. This file is pure: same inputs, same answer, no I/O.
import { actorRef, samePerson } from './fold.mjs'

export const GATES = [
  { key: 'record', label: 'Change record' },
  { key: 'requirements', label: 'Requirements' },
  { key: 'requirements_approval', label: 'Requirements approval' },
  { key: 'risk', label: 'Risk assessment' },
  { key: 'plan', label: 'Plan' },
  { key: 'implementation', label: 'Implementation' },
  { key: 'evidence', label: 'Verification evidence' },
  { key: 'review', label: 'Independent review' },
  { key: 'approval', label: 'Human approval' },
]

const BEFORE_WORK = ['requirements', 'requirements_approval', 'risk', 'plan']
const REVIEW_PHASES = ['review', 'approval']
const WORK_PHASES = ['implementation', 'evidence']
const CRYPTOGRAPHIC = ['ssh', 'simulated'] // "simulated" exists only in demo projects; verify rejects it anywhere else
// The actor an agent is recorded as when it did not say who it is (UNATTRIBUTED in lib/actor.mjs). Repeated here
// so this file stays free of I/O imports.
const UNATTRIBUTED_ACTOR = 'agent:unattributed'
const NUMBER_WORDS = ['no', 'one', 'two', 'three', 'four', 'five']
const inWords = (count) => NUMBER_WORDS[count] ?? String(count)

const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`
// Whether a line names this record id, and not a longer one that starts with it (E1 is not E12).
const mentions = (line, id) => line.split(id).slice(1).some((after) => !/^\d/.test(after))

// Pick one signer per required role so that no person fills two roles. Small search: roles are few.
export function assignDistinct(roles, candidatesByRole, used = new Set()) {
  if (!roles.length) return []
  const [role, ...rest] = roles
  for (const signer of candidatesByRole.get(role) ?? []) {
    if (used.has(signer)) continue
    const tail = assignDistinct(rest, candidatesByRole, new Set([...used, signer]))
    if (tail) return [{ role, signer }, ...tail]
  }
  return null
}

// Whether these signers can meet a tier's approval gates the way the approval gate counts signatures: active,
// holding the role, with an SSH key where the tier signs with one, and different people where the gate says
// distinct. Returns null when they can, or what is missing. One rule for `init --commit` (lib/init.mjs) and for
// `check --base` (lib/check.mjs). The check passes `keys: false` and `requirements: false`: on the base a signer
// with no SSH key is a missing key, which status names, not a missing signer, and it judges the approval only.
const SSH_METHOD = 'ssh' // tiers.*.enforcement.signature_method in qms/taxonomy.json
export function signerGap(tierDef, signers = [], { keys = true, requirements = true } = {}) {
  const ssh = keys && tierDef.enforcement?.signature_method === SSH_METHOD
  const able = signers.filter((signer) => signer.status === 'active' && (!ssh || signer.ssh_public_key))
  const byRole = new Map()
  for (const signer of able) for (const role of signer.roles ?? []) byRole.set(role, [...(byRole.get(role) ?? []), signer.id])
  const gaps = []
  const approval = tierDef.gates?.approval
  if (approval?.required && approval.roles?.length) {
    const met = approval.distinct ? assignDistinct(approval.roles, byRole) : approval.roles.every((role) => byRole.has(role))
    if (!met) gaps.push(`an approval needs ${approval.distinct && approval.roles.length > 1 ? `${approval.roles.length} different people, as ${approval.roles.join(' and as ')}` : `a signer as ${approval.roles.join(' and as ')}`}`)
  }
  const reqApproval = tierDef.gates?.requirements_approval
  if (requirements && reqApproval?.required && !reqApproval.roles.some((role) => byRole.has(role))) gaps.push(`approving the requirements needs a signer as ${reqApproval.roles.join(' or ')}`)
  if (!gaps.length) return null
  return `${gaps.join(', and ')}${ssh ? ', each with an SSH key' : ''}`
}

// What the evidence gate still misses, judged over `items` (the evidence that counts, oldest first), and which
// active requirements still lack evidence, in order (status builds its next step from the first of them).
// Where the tier asks for executed evidence (VV-02 in qms/controls.json), evidence is run, not claimed: each
// requirement needs a passing run, its latest run must pass, and only a later passing run supersedes a failure.
// An inspection note or an attached file may add to a run, never replace it or clear a failed one.
export function evidenceFindings(items, { gate, activeRequirements, retired, sinceRejection = '' }) {
  const missing = []
  const uncovered = []
  if (!gate.required) return { missing, uncovered }
  const passing = items.filter((item) => item.result === 'pass')
  const isRun = (item) => item.kind === 'run'
  if (passing.length < gate.min) missing.push(`needs ${plural(gate.min, 'passing evidence item')} for the current content${sinceRejection}; has ${passing.length}`)
  if (gate.cover_requirements) {
    for (const requirement of activeRequirements) {
      const covering = items.filter((item) => item.covers.includes(requirement.id))
      const latest = covering.at(-1)
      const latestRun = covering.filter(isRun).at(-1)
      const before = missing.length
      if (!latest) missing.push(`${requirement.id} has no current evidence${sinceRejection}`)
      else if (latest.result !== 'pass') missing.push(`${requirement.id}: its latest evidence, ${latest.id}, failed`)
      else if (gate.executed && !latestRun) missing.push(`${requirement.id} has no passing run that covers it; notes and attached files do not count as executed evidence`)
      else if (gate.executed && latestRun.result !== 'pass') missing.push(`${requirement.id}: its latest run, ${latestRun.id}, failed; only a later passing run clears it, not a note or an attached file`)
      if (missing.length > before) uncovered.push(requirement.id)
    }
  }
  if (gate.executed && !passing.some(isRun)) missing.push(`needs at least one passing run executed by the engine${sinceRejection}`)
  // A failure stands until a later pass repeats the same command or covers the same requirements. At an
  // executed-evidence tier that later pass must be a run. Requirements retired since then no longer need
  // covering: a failure that covered only those is moot.
  const superseders = gate.executed ? passing.filter(isRun) : passing
  for (const failure of items.filter((item) => item.result === 'fail')) {
    const stillActive = failure.covers.filter((id) => !retired.has(id))
    if (failure.covers.length > 0 && stillActive.length === 0) continue
    const superseded = superseders.some(
      (item) =>
        item.seq > failure.seq &&
        ((isRun(failure) && isRun(item) && item.command === failure.command) || (stillActive.length > 0 && stillActive.every((id) => item.covers.includes(id)))),
    )
    const text = `${failure.id} failed and nothing later supersedes it${gate.executed ? ' (at this tier only a later passing run does)' : ''}`
    if (!superseded && !missing.some((line) => mentions(line, failure.id))) missing.push(text)
  }
  return { missing, uncovered }
}

// With manifest binding, "current" means recorded against exactly the files as they are now.
// Without it (tier T0, or no manifest available), it means recorded after the last piece of work.
export function currency(agg, tier, manifest = null) {
  const bound = Boolean(tier.enforcement.manifest_binding && manifest)
  const isCurrent = (item) => (bound ? item.manifest?.sha256 === manifest.sha256 : item.seq > agg.lastWorkSeq)
  return { bound, isCurrent }
}

export function evaluateGates(agg, tier, { manifest = null, statements = new Map() } = {}) {
  const cfg = tier.gates
  const { bound, isCurrent } = currency(agg, tier, manifest)
  const activeRequirements = agg.requirements.filter((requirement) => !requirement.retired)
  const authors = new Set(agg.work.map((work) => actorRef(work.actor)))
  const results = {}
  const set = (key, required, status, detail, missing = []) => {
    results[key] = { key, required, status, detail, missing }
  }

  set('record', true, 'done', `${agg.kind} change, tier ${agg.tier}`)

  // Requirements
  {
    const gate = cfg.requirements
    const missing = []
    if (gate.required) {
      if (activeRequirements.length < gate.min) missing.push(`needs at least ${plural(gate.min, 'requirement')}; has ${activeRequirements.length}`)
      for (const requirement of activeRequirements) {
        if (gate.acceptance && !requirement.acceptance.trim()) missing.push(`${requirement.id} has no acceptance criterion`)
        if (gate.trace && !requirement.sources.length && !requirement.refs.length) missing.push(`${requirement.id} is not traced to a human statement or a reference clause`)
        // A withdrawn statement was recorded wrongly: it backs nothing, whenever it was withdrawn.
        for (const source of requirement.sources) {
          const statement = statements.get(source)
          if ((gate.trace || gate.sources_attested) && statement?.withdrawn) missing.push(`${requirement.id} cites ${source}, which was withdrawn`)
          else if (gate.sources_attested && !statement?.attested) missing.push(`${requirement.id} cites ${source}, which no human has attested`)
        }
      }
    }
    const detail = plural(activeRequirements.length, 'requirement')
    set('requirements', gate.required, !gate.required ? 'na' : missing.length ? 'open' : 'done', detail, missing)
  }

  // Requirements approval: a human agrees the requirements are right before any work starts.
  {
    const gate = cfg.requirements_approval
    if (!gate.required) set('requirements_approval', false, 'na', 'not required at this tier')
    else {
      const all = agg.signatures.filter((signature) => signature.meaning === 'requirements-approval')
      const valid = all.filter((signature) => signature.seq > agg.lastRequirementChangeSeq && gate.roles.includes(signature.role))
      if (results.requirements.status !== 'done') set('requirements_approval', true, 'open', 'requirements are not complete yet', ['complete the requirements first'])
      else if (valid.length) set('requirements_approval', true, 'done', `signed by ${valid.map((signature) => signature.name).join(', ')}`)
      else set('requirements_approval', true, all.length ? 'stale' : 'open', all.length ? 'requirements changed after they were approved' : 'awaiting signature', [`needs a requirements-approval signature (${gate.roles.join(' or ')})`])
    }
  }

  // Risk assessment
  {
    const gate = cfg.risk
    if (!gate.required) set('risk', false, 'na', agg.risk ? `recorded (${agg.risk.overall})` : 'not required at this tier')
    else if (!agg.risk) set('risk', true, 'open', 'not assessed', ['record a risk assessment'])
    else {
      const missing = []
      if (gate.method === 'fmea') {
        if (agg.risk.method !== 'fmea') missing.push('this tier needs an FMEA-style assessment (severity, probability, detectability)')
        for (const item of agg.risk.items) if (item.detectability === undefined) missing.push(`risk ${item.id} has no detectability rating`)
      }
      const stale = agg.risk.seq < agg.lastRequirementChangeSeq
      if (stale) missing.push('requirements changed after the risk assessment')
      set('risk', true, missing.length ? (stale ? 'stale' : 'open') : 'done', `${plural(agg.risk.items.length, 'risk')}, overall ${agg.risk.overall}`, missing)
    }
  }

  // Plan
  {
    const gate = cfg.plan
    if (!gate.required) set('plan', false, 'na', agg.plan ? 'recorded' : 'not required at this tier')
    else if (!agg.plan) set('plan', true, 'open', 'no plan recorded', ['record a plan'])
    else {
      const missing = []
      if (gate.rollback && !agg.plan.rollback.trim()) missing.push('the plan has no rollback')
      const stale = agg.plan.seq < agg.lastRequirementChangeSeq
      if (stale) missing.push('requirements changed after the plan')
      set('plan', true, missing.length ? (stale ? 'stale' : 'open') : 'done', plural(agg.plan.steps.length, 'step'), missing)
    }
  }

  // Implementation
  set('implementation', true, agg.work.length ? 'done' : 'open', plural(agg.work.length, 'work entry', 'work entries'), agg.work.length ? [] : ['record the work that was done'])

  // A human rejection asks for rework: new work, then evidence and a review of that work. Old evidence and
  // old approvals still match the files when the rework changed nothing, so only what was recorded after the
  // first work entry that follows the rejection counts, for every evidence rule (the count, each requirement's
  // coverage, the executed run) and for reviews. Until that work exists, nothing counts.
  const rejection = agg.signatures.filter((signature) => signature.meaning === 'rejection').at(-1) ?? null
  const rework = rejection ? (agg.work.find((work) => work.seq > rejection.seq) ?? null) : null
  const floor = !rejection ? 0 : rework ? rework.seq : Infinity
  const afterRejection = (item) => item.seq > floor
  const answered = rejection && (rework ? `the rework that followed ${rejection.name}'s rejection (${rejection.id})` : `new work that answers ${rejection.name}'s rejection (${rejection.id}), and there is none yet`)
  const sinceRejection = rejection ? ` recorded after ${answered}` : ''

  // Evidence. The rules live in evidenceFindings, so the review gate can ask whether the evidence was complete
  // at the moment an approval was recorded.
  const counted = agg.evidence.filter((item) => isCurrent(item) && afterRejection(item))
  const retired = new Set(agg.requirements.filter((requirement) => requirement.retired).map((requirement) => requirement.id))
  const evidenceRules = { gate: cfg.evidence, activeRequirements, retired, sinceRejection }
  const evidence = evidenceFindings(counted, evidenceRules)
  {
    const gate = cfg.evidence
    const passing = counted.filter((item) => item.result === 'pass')
    const missing = gate.required ? evidence.missing : []
    const stale = agg.evidence.some(afterRejection) && counted.length === 0
    const detail = `${passing.length} passing, ${counted.length - passing.length} failing${stale ? ' (all out of date)' : ''}`
    set('evidence', gate.required, !gate.required ? 'na' : missing.length ? (stale ? 'stale' : 'open') : 'done', detail, missing)
  }

  // Independent review. An approval counts for the content as it is now and for the requirements as they are
  // now: a reviewer who never saw a requirement did not approve it. A verdict belongs to a reviewer and a lens
  // (a review with no lens is its own lens): the latest approve or reject of each reviewer in each lens stands.
  // So a rejection stands until the same reviewer records a later approve or reject in the same lens. New work,
  // an edited file, a comment, another reviewer or the same reviewer in another lens never clears it. A standing
  // rejection blocks approval at every tier, also where the tier does not require a review.
  // Where the tier requires a review (VV-04), an approval also has to name its reviewer (an agent that did not
  // say who it is approves nothing, DI-05) and has to come after the evidence was complete: a reviewer who
  // approved before the evidence existed, or while it was failing, did not review it. A later passing re-run
  // does not undo an approval; a failure recorded after it is shown in the gate's detail.
  {
    const gate = cfg.review
    const verdicts = agg.reviews.filter((review) => review.verdict !== 'comment')
    const latest = standingVerdicts(agg)
    const unattributed = (review) => actorRef(review.actor) === UNATTRIBUTED_ACTOR
    const sawEvidence = (review) => evidenceFindings(counted.filter((item) => item.seq < review.seq), evidenceRules).missing.length === 0
    const candidates = latest.filter(
      (review) => review.verdict === 'approve' && isCurrent(review) && review.seq > agg.lastRequirementChangeSeq && afterRejection(review) && (!gate.independent || !authors.has(actorRef(review.actor))),
    )
    const blind = gate.required ? candidates.filter((review) => !unattributed(review) && !sawEvidence(review)) : []
    const anonymous = gate.required ? candidates.filter(unattributed) : []
    const approvals = candidates.filter((review) => !blind.includes(review) && !anonymous.includes(review))
    const rejections = latest.filter((review) => review.verdict === 'reject')
    const current = verdicts.filter(isCurrent)
    const firstApproval = approvals.reduce((min, review) => Math.min(min, review.seq), Infinity)
    const failedSince = counted.filter((item) => item.result === 'fail' && item.seq > firstApproval)
    const failedNote = failedSince.length ? `; ${failedSince.map((item) => item.id).join(', ')} failed after the approval` : ''
    const detail = `${plural(approvals.length, 'approval')}, ${plural(rejections.length, 'rejection')}${failedNote}`
    if (rejections.length) {
      // Required here even at a tier that does not ask for a review: the rejection has to be answered.
      set('review', true, 'rejected', detail, rejections.map((review) => `${review.id} by ${verdictOwner(review)} rejected: ${review.reasoning} (it stands until ${actorRef(review.actor)} records a later approve or reject ${review.lens ? `in the ${review.lens} lens` : 'with no lens'})`))
    } else if (!gate.required) set('review', false, 'na', latest.length ? detail : 'not required at this tier')
    else if (approvals.length >= gate.min_approvals) set('review', true, 'done', detail)
    else {
      const stale = agg.reviews.length > 0 && current.length === 0
      const missing = [`needs ${plural(gate.min_approvals, 'approval')} from a reviewer who did not do the work`]
      if (latest.some((review) => review.verdict === 'approve' && isCurrent(review) && review.seq < agg.lastRequirementChangeSeq)) missing.push('the requirements changed after the last approval, so it is reviewed again')
      if (rejection && !verdicts.some(afterRejection)) missing.push(`the approval must be recorded after ${answered}`)
      for (const review of blind) missing.push(`${review.id} was recorded before the evidence was complete, so it does not count; ${verdictOwner(review)} reviews again now that it is`)
      for (const review of anonymous) missing.push(`${review.id} was recorded by an agent that did not say who it is, so it does not count; the reviewer records it again as FRANKEN_ACTOR=agent:<id>`)
      set('review', true, stale ? 'stale' : 'open', stale ? 'the content changed after it was reviewed' : detail, missing)
    }
  }

  // Human approval
  {
    const gate = cfg.approval
    const all = agg.signatures.filter((signature) => signature.meaning === 'approval')
    const valid = all.filter(
      (signature) =>
        signature.seq > agg.lastInvalidatingSeq &&
        (!bound || signature.covers.manifest?.sha256 === manifest.sha256) &&
        (tier.enforcement.signature_method !== 'ssh' || CRYPTOGRAPHIC.includes(signature.method)) &&
        (!gate.distinct_from_author || !agg.work.some((work) => samePerson(work.actor, { id: signature.signer, name: signature.name }))),
    )
    // A human rejection stands at every tier until new work answers it, also where no approval is required.
    if (rejection && !rework) set('approval', true, 'rejected', `rejected by ${rejection.name}: ${rejection.reason ?? ''}`.trim(), ['address the rejection with new work, then verify and review again'])
    else if (!gate.required) set('approval', false, 'na', valid.length ? `signed by ${valid.map((signature) => signature.name).join(', ')}` : 'not required at this tier')
    else {
      const byRole = new Map()
      for (const signature of valid) byRole.set(signature.role, [...(byRole.get(signature.role) ?? []), signature.signer])
      const assigned = gate.distinct ? assignDistinct(gate.roles, byRole) : gate.roles.every((role) => byRole.has(role)) ? gate.roles.map((role) => ({ role, signer: byRole.get(role)[0] })) : null
      const missingRoles = gate.roles.filter((role) => !byRole.has(role))
      if (assigned) set('approval', true, 'done', `signed by ${valid.map((signature) => `${signature.name} (${signature.role})`).join(', ')}`)
      else {
        // Say who may sign, where the tier restricts it: different people for each role, and none an author.
        const signedBy = [...new Set(valid.map((signature) => signature.name))]
        const several = gate.distinct && gate.roles.length > 1
        const who = []
        if (several) who.push(signedBy.length ? `by someone other than ${signedBy.join(' and ')}` : `by ${inWords(gate.roles.length)} different people`)
        if (gate.distinct_from_author) who.push(several && !signedBy.length ? `${gate.roles.length === 2 ? 'neither' : 'none'} of them an author of the work` : 'not by an author of the work')
        const missing = missingRoles.length ? [`needs an approval signature as ${missingRoles.join(' and as ')}${who.length ? `, ${who.join(', ')}` : ''}`] : ['the same person cannot fill two approval roles; a second signer is needed']
        set('approval', true, all.length && !valid.length ? 'stale' : 'open', all.length && !valid.length ? 'the record changed after it was signed' : `${valid.length} of ${gate.roles.length} signatures`, missing)
      }
    }
  }

  const gates = GATES.map(({ key, label }) => ({ label, ...results[key] }))
  const blocking = (key) => results[key].required && results[key].status !== 'done'
  const firstBlocking = GATES.map((gate) => gate.key).find(blocking) ?? null
  const before = (key) => GATES.map((gate) => gate.key).slice(0, GATES.findIndex((gate) => gate.key === key))
  const ready = {
    work: !BEFORE_WORK.some(blocking),
    approval: !before('approval').some(blocking),
    close: firstBlocking === null,
  }
  let status
  if (agg.closed) status = agg.closed.outcome
  else if (results.approval.status === 'rejected' || results.review.status === 'rejected') status = 'rejected'
  else if (firstBlocking === null) status = 'approved'
  else if (REVIEW_PHASES.includes(firstBlocking)) status = 'in-review'
  else if (WORK_PHASES.includes(firstBlocking)) status = 'in-progress'
  else status = 'defining'
  const phase = agg.closed ? 'closed' : (firstBlocking ?? 'approved')
  // `uncovered`: the active requirements still lacking evidence, in order, for the next step in status.
  return { gates, phase, status, ready, currency: bound ? 'manifest' : 'sequence', uncovered: evidence.uncovered }
}

// The verdict that stands for each reviewer in each lens: their latest approve or reject there. A comment is
// not a verdict. A review with no lens is its own lens.
export const verdictKey = (review) => `${actorRef(review.actor)}\u0000${review.lens ?? ''}`
export const verdictOwner = (review) => `${actorRef(review.actor)}${review.lens ? ` (${review.lens} lens)` : ''}`
export function standingVerdicts(agg) {
  const latest = new Map()
  for (const review of agg.reviews) if (review.verdict !== 'comment') latest.set(verdictKey(review), review)
  return [...latest.values()]
}

// The blockers behind a "not ready" answer, as one readable list.
export function blockers(report, keys) {
  return report.gates.filter((gate) => keys.includes(gate.key) && gate.required && gate.status !== 'done').flatMap((gate) => gate.missing.map((line) => `${gate.label}: ${line}`))
}

export const gatesBefore = (key) => GATES.map((gate) => gate.key).slice(0, GATES.findIndex((gate) => gate.key === key))
export const BEFORE_WORK_GATES = BEFORE_WORK
