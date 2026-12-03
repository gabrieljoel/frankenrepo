// Metrics: who approved what, which agents get rejected, and where the effort went over time.
// Everything is computed from the records and the telemetry; nothing here is stored.
import { actorRef } from './fold.mjs'
import { isoWeek, median, round, sum } from './util.mjs'

const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 86_400_000
const DAYS_PER_WEEK = 7
const PERCENT = 100
export const UNASSIGNED = 'unassigned'

// Thresholds for the rule-based critique. They are judgment calls, written down so they can be argued with.
const RECENT_WEEKS = 4
const CONCENTRATION_PCT = 50 // one agent carrying more than half the effort is a bottleneck
const MIN_VERIFICATION_PCT = 10 // at tier T2 and up, less than this on verification is thin
const REWORK_PCT = 25 // more than a quarter of effort on rejected changes means the upstream step is weak
const STALE_APPROVAL_DAYS = 3 // a change waiting this long for a signature is blocked on a human
const MIN_SHIFT_PCT = 10 // smaller moves between the first and last third are noise

const pct = (part, whole) => (whole > 0 ? round((part / whole) * PERCENT) : 0)

const emptyCard = (id) => ({
  id,
  changes: 0,
  decided: 0,
  first_pass: 0,
  first_pass_yield: null,
  work_entries: 0,
  evidence_added: 0,
  reviews_given: { approve: 0, reject: 0, comment: 0 },
  approvals_received: 0,
  rejections_received: 0,
  deviations: 0,
  activity: 0,
  by_version: {},
})

// One card per agent: what it authored, how often that was rejected, what it reviewed.
export function agentScorecards(changes) {
  const cards = new Map()
  const card = (id) => {
    if (!cards.has(id)) cards.set(id, emptyCard(id))
    return cards.get(id)
  }
  for (const { agg, report, events } of changes) {
    for (const event of events) if (event.actor.kind === 'agent') card(event.actor.id).activity += 1
    const authorsBefore = (seq) => [...new Set(agg.work.filter((work) => work.seq < seq && work.actor.kind === 'agent').map((work) => work.actor.id))]
    const authors = new Map() // agent id -> version it worked under
    for (const work of agg.work) {
      if (work.actor.kind !== 'agent') continue
      authors.set(work.actor.id, work.actor.agent_version ?? 'unversioned')
      card(work.actor.id).work_entries += 1
    }
    for (const evidence of agg.evidence) if (evidence.actor.kind === 'agent') card(evidence.actor.id).evidence_added += 1
    const rejectedAuthors = new Set()
    // A rejection counts once on the author's card and once on the version the author worked under at the
    // time, so the per-version numbers add up to the card's total.
    const versionAt = (author, seq) => agg.work.filter((work) => work.seq < seq && work.actor.kind === 'agent' && work.actor.id === author).at(-1)?.actor.agent_version ?? 'unversioned'
    const versionRejections = new Map() // "author version" -> count
    const reject = (author, seq) => {
      card(author).rejections_received += 1
      rejectedAuthors.add(author)
      const key = `${author} ${versionAt(author, seq)}`
      versionRejections.set(key, (versionRejections.get(key) ?? 0) + 1)
    }
    // A rejection carried over from a cancelled change (CONTRACT C10) was counted on that change already.
    for (const review of agg.reviews.filter((item) => !item.inherited_from)) {
      if (review.actor.kind === 'agent') card(review.actor.id).reviews_given[review.verdict] += 1
      for (const author of authorsBefore(review.seq)) {
        if (review.verdict === 'approve') card(author).approvals_received += 1
        if (review.verdict === 'reject') reject(author, review.seq)
      }
    }
    for (const signature of agg.signatures.filter((item) => item.meaning === 'rejection')) {
      for (const author of authorsBefore(signature.seq)) reject(author, signature.seq)
    }
    for (const [key, count] of versionRejections) {
      const [author, version] = key.split(' ')
      ;(card(author).by_version[version] ??= { changes: 0, decided: 0, first_pass: 0, rejected: 0 }).rejected += count
    }
    for (const deviation of agg.deviations) {
      const [kind, id] = String(deviation.attributed_to ?? '').split(':')
      if (kind === 'agent' && id) card(id).deviations += 1
    }
    const decided = report.status === 'approved' || report.status === 'released'
    for (const [author, version] of authors) {
      const entry = card(author)
      const versionCard = (entry.by_version[version] ??= { changes: 0, decided: 0, first_pass: 0, rejected: 0 })
      entry.changes += 1
      versionCard.changes += 1
      if (decided) {
        entry.decided += 1
        versionCard.decided += 1
        if (!rejectedAuthors.has(author)) {
          entry.first_pass += 1
          versionCard.first_pass += 1
        }
      }
    }
  }
  for (const entry of cards.values()) entry.first_pass_yield = entry.decided ? pct(entry.first_pass, entry.decided) : null
  return [...cards.values()].sort((a, b) => b.activity - a.activity)
}

// One card per human signer: how many signatures, of what kind, and how long records waited for them.
export function humanScorecards(changes, humanRecords = []) {
  const cards = new Map()
  const card = (id, name) => {
    if (!cards.has(id)) cards.set(id, { id, name, signatures: 0, by_meaning: { approval: 0, 'requirements-approval': 0, rejection: 0 }, attestations: 0, changes: [], hours_to_sign: [] })
    return cards.get(id)
  }
  for (const { agg, events } of changes) {
    for (const signature of agg.signatures) {
      const entry = card(signature.signer, signature.name)
      entry.signatures += 1
      entry.by_meaning[signature.meaning] += 1
      if (!entry.changes.includes(agg.id)) entry.changes.push(agg.id)
      // How long the record sat ready: from the last thing recorded before the signature to the signature.
      const before = events.filter((event) => event.seq < signature.seq && event.type !== 'signature').at(-1)
      if (before) entry.hours_to_sign.push((new Date(signature.ts) - new Date(before.ts)) / MS_PER_HOUR)
    }
  }
  for (const record of humanRecords) {
    const attesters = new Set(record.statements.filter((statement) => statement.attested).map((statement) => statement.attested_by))
    for (const id of attesters) card(id, id).attestations += record.statements.filter((statement) => statement.attested_by === id).length
  }
  return [...cards.values()]
    .map(({ hours_to_sign: hours, changes: signed, ...rest }) => ({ ...rest, changes: signed.length, median_hours_to_sign: hours.length ? round(median(hours)) : null }))
    .sort((a, b) => b.signatures - a.signatures)
}

const emptyUnits = () => ({ tokens: 0, runs: 0, activity: 0 })

// Effort per ISO week, by department and by agent, in three units: tokens and runs from telemetry,
// activity (events written to the records) from the ledger. Weeks with no work are kept as zeros.
export function buildAllocation({ usage, changes, agents, departments }) {
  const departmentOf = new Map(agents.map((agent) => [agent.id, agent.department]))
  const weeks = new Map()
  const bucket = (dateLike) => {
    const { key, start } = isoWeek(dateLike)
    if (!weeks.has(key)) weeks.set(key, { key, start, departments: {}, agents: {} })
    return weeks.get(key)
  }
  const add = (dateLike, agent, units) => {
    const week = bucket(dateLike)
    const department = departmentOf.get(agent) ?? UNASSIGNED
    const departmentUnits = (week.departments[department] ??= emptyUnits())
    const agentUnits = (week.agents[agent] ??= emptyUnits())
    for (const [unit, value] of Object.entries(units)) {
      departmentUnits[unit] += value
      agentUnits[unit] += value
    }
  }
  for (const row of usage) add(row.date, row.agent, { tokens: row.tokens_in + row.tokens_out, runs: row.runs })
  for (const { events } of changes) for (const event of events) if (event.actor.kind === 'agent') add(event.ts, event.actor.id, { activity: 1 })

  const ordered = [...weeks.values()].sort((a, b) => a.start.localeCompare(b.start))
  const filled = []
  for (const week of ordered) {
    let previous = filled.at(-1)
    while (previous && new Date(week.start) - new Date(previous.start) > DAYS_PER_WEEK * MS_PER_DAY) {
      const gap = new Date(new Date(previous.start).getTime() + DAYS_PER_WEEK * MS_PER_DAY)
      filled.push({ ...isoWeek(gap), departments: {}, agents: {} })
      previous = filled.at(-1)
    }
    filled.push(week)
  }
  const totalOf = (groups, unit) => sum(Object.values(groups).map((units) => units[unit]))
  const unit = filled.some((week) => totalOf(week.departments, 'tokens') > 0) ? 'tokens' : filled.some((week) => totalOf(week.departments, 'runs') > 0) ? 'runs' : 'activity'
  const totals = { departments: {}, agents: {} }
  for (const week of filled) {
    for (const scope of ['departments', 'agents']) {
      for (const [id, units] of Object.entries(week[scope])) {
        const total = (totals[scope][id] ??= emptyUnits())
        for (const key of Object.keys(units)) total[key] += units[key]
      }
    }
  }
  const order = [...departments.map((department) => department.id), UNASSIGNED].filter((id) => totals.departments[id])
  return { unit, weeks: filled, totals, department_order: order }
}

const shareByDepartment = (weeks, unit) => {
  const sums = {}
  for (const week of weeks) for (const [id, units] of Object.entries(week.departments)) sums[id] = (sums[id] ?? 0) + units[unit]
  const whole = sum(Object.values(sums))
  return Object.fromEntries(Object.entries(sums).map(([id, value]) => [id, pct(value, whole)]))
}

// A rule-based reading of the allocation: is the effort going where this stage of the project needs it?
export function critique({ allocation, project, taxonomy, changes, departments, now }) {
  const items = []
  const add = (level, title, text) => items.push({ level, title, text })
  const { unit, weeks, totals } = allocation
  const name = (id) => departments.find((department) => department.id === id)?.name ?? id
  if (!weeks.length) return [{ level: 'info', title: 'No effort recorded yet', text: 'Agent work shows up here once changes are recorded or the usage hook has run.' }]

  const recent = weeks.slice(-RECENT_WEEKS)
  const recentShare = shareByDepartment(recent, unit)
  const stage = taxonomy.stages?.[project.stage]
  if (stage?.expected) {
    for (const [department, [low, high]] of Object.entries(stage.expected)) {
      const share = recentShare[department] ?? 0
      if (share > high) add('warn', `${name(department)} is above its range for the ${project.stage} stage`, `${name(department)} took ${share}% of agent effort over the last ${recent.length} weeks. The ${project.stage} stage expects ${low} to ${high}%. If that work is not what moves the project now, shift it.`)
      else if (share < low) add('warn', `${name(department)} is below its range for the ${project.stage} stage`, `${name(department)} took ${share}% of agent effort over the last ${recent.length} weeks. The ${project.stage} stage expects ${low} to ${high}%.`)
    }
  }

  const agentTotal = sum(Object.values(totals.agents).map((units) => units[unit]))
  const [topAgent, topUnits] = Object.entries(totals.agents).sort((a, b) => b[1][unit] - a[1][unit])[0] ?? []
  if (topAgent && pct(topUnits[unit], agentTotal) > CONCENTRATION_PCT) add('warn', `${topAgent} carries most of the load`, `${topAgent} accounts for ${pct(topUnits[unit], agentTotal)}% of all agent effort. Split its role or check that the rest of the org is being used.`)

  // The tiers whose review gate is required (qms/taxonomy.json, tiers.*.gates.review.required).
  const tierNeedsVerification = taxonomy.tiers?.[project.tier]?.gates?.review?.required === true
  // Carried rejections (inherited_from) were counted on the change they came from.
  const own = (review) => !review.inherited_from
  const verifierEffort = sum(changes.flatMap(({ agg }) => agg.reviews.filter((review) => own(review) && review.actor.kind === 'agent')).map(() => 1))
  const activityTotal = sum(Object.values(totals.agents).map((units) => units.activity))
  if (tierNeedsVerification && activityTotal > 0 && pct(verifierEffort, activityTotal) < MIN_VERIFICATION_PCT) add('warn', 'Verification is thin', `Reviews are ${pct(verifierEffort, activityTotal)}% of recorded agent activity. At tier ${project.tier}, independent review is what makes an approval mean something.`)

  const activityOf = (list) => sum(list.map(({ events }) => events.filter((event) => event.actor.kind === 'agent').length))
  const rejected = changes.filter(({ agg }) => agg.reviews.some((review) => own(review) && review.verdict === 'reject') || agg.signatures.some((signature) => signature.meaning === 'rejection'))
  if (activityTotal > 0 && pct(activityOf(rejected), activityTotal) > REWORK_PCT) add('warn', 'A lot of effort goes into rework', `${pct(activityOf(rejected), activityTotal)}% of recorded activity is on changes that were rejected at least once (${rejected.length} of ${changes.length}). Look at the agent scorecards: the step before the rejection is where the instructions need work.`)

  const waiting = changes.filter(({ agg, report }) => !agg.closed && report.ready.approval && report.status !== 'approved' && report.status !== 'rejected' && (now - new Date(agg.updated_at)) / MS_PER_DAY > STALE_APPROVAL_DAYS)
  if (waiting.length) add('warn', 'Changes are waiting on a human', `${waiting.map(({ agg }) => agg.id).join(', ')} ${waiting.length === 1 ? 'has' : 'have'} been ready for a signature for more than ${STALE_APPROVAL_DAYS} days. The agents are idle on these until someone signs or rejects.`)

  const third = Math.max(1, Math.floor(weeks.length / 3))
  if (weeks.length >= 3) {
    const early = shareByDepartment(weeks.slice(0, third), unit)
    const late = shareByDepartment(weeks.slice(-third), unit)
    const moves = [...new Set([...Object.keys(early), ...Object.keys(late)])]
      .map((id) => ({ id, from: early[id] ?? 0, to: late[id] ?? 0 }))
      .filter((move) => Math.abs(move.to - move.from) >= MIN_SHIFT_PCT)
      .sort((a, b) => Math.abs(b.to - b.from) - Math.abs(a.to - a.from))
    if (moves.length) add('info', 'How the effort moved', moves.map((move) => `${name(move.id)} went from ${move.from}% to ${move.to}%`).join('; ') + ` between the first and last ${third} week${third === 1 ? '' : 's'}.`)
  }
  if (!items.length) add('info', 'Nothing stands out', 'Effort is inside the expected ranges, no agent dominates, and nothing is waiting on a signature.')
  return items
}
