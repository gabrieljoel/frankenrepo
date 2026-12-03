// Checks on what the risk and review operations are given, made before anything is written, so a refusal says
// what to type instead of quoting a schema path. lib/changes.mjs calls these; the rules they enforce are in
// SOP-001 (review) and SOP-005 (risk).
import { loadAgent } from './config.mjs'
import { fail } from './util.mjs'

// The finding severities and keys that review.recorded accepts (lib/events.mjs).
const FINDING_SEVERITIES = ['blocker', 'major', 'minor', 'info']
const FINDING_KEYS = ['severity', 'claim', 'proof']
const FINDING_EXAMPLE = '--finding "severity=major; claim=<what is wrong>; proof=<how you know>"'
// The review roles an agent may record, from its role in org/agents/<id>.json. The first is its default, so a
// marketing specialist's review is recorded as a peer review, not as a skeptic's.
const REVIEW_ROLES_BY_ORG_ROLE = { verifier: ['skeptic', 'qa', 'peer'], director: ['director', 'qa', 'peer'], specialist: ['peer'] }
// For a reviewer with no definition in org/agents (a human, or a project without an org).
const DEFAULT_REVIEW_ROLE = 'skeptic'

// The overall risk levels, lowest first (risk.assessed in lib/events.mjs).
export const RISK_LEVELS = ['low', 'medium', 'high']

function definitionOf(ctx) {
  if (ctx.actor?.kind !== 'agent') return null
  try {
    return loadAgent(ctx.root, ctx.actor.id)
  } catch {
    return null
  }
}

// The role a review is recorded under. An agent with a definition in org/agents takes the default of its org
// role and may not claim a review role its org role does not hold.
export function reviewRole(ctx, given) {
  const definition = definitionOf(ctx)
  const allowed = definition ? REVIEW_ROLES_BY_ORG_ROLE[definition.role] : null
  if (!allowed) return given ?? DEFAULT_REVIEW_ROLE
  if (given && !allowed.includes(given)) fail('wrong-role', `agent:${ctx.actor.id} is a ${definition.role} in org/agents/${ctx.actor.id}.json, so it reviews as ${allowed.join(' or ')}, not as ${given}. Leave out --role to record it as ${allowed[0]}.`)
  return given ?? allowed[0]
}

// Each finding needs a known severity and a claim; proof is optional. Said in the terms of the command line.
export function checkFindings(findings) {
  const problems = findings.flatMap((finding, index) => {
    const label = `finding ${index + 1}`
    const out = []
    if (finding === null || typeof finding !== 'object') return [`${label} is not key=value pairs`]
    const unknown = Object.keys(finding).filter((key) => !FINDING_KEYS.includes(key))
    if (unknown.length) out.push(`${label} has ${unknown.map((key) => `"${key}"`).join(', ')}, which is not one of ${FINDING_KEYS.join(', ')}`)
    if (finding.severity === undefined || finding.severity === '') out.push(`${label} has no severity`)
    else if (!FINDING_SEVERITIES.includes(finding.severity)) out.push(`${label} has severity "${finding.severity}"`)
    if (!String(finding.claim ?? '').trim()) out.push(`${label} has no claim`)
    return out
  })
  if (problems.length) fail('usage', `Each finding needs a severity (${FINDING_SEVERITIES.join(', ')}) and a claim, and may add a proof: ${problems.join('; ')}. Write it as ${FINDING_EXAMPLE}`)
}

// SOP-005 step 5: the overall level may be set lower than the worst risk gives only with a reason.
export function checkRiskOverall({ overall, derived, worst, rationale }) {
  if (overall === undefined || overall === null) return
  if (!RISK_LEVELS.includes(overall)) fail('usage', `--overall is one of ${RISK_LEVELS.join(', ')}, not "${overall}".`)
  if (RISK_LEVELS.indexOf(overall) < RISK_LEVELS.indexOf(derived) && !String(rationale ?? '').trim()) {
    fail('usage', `--overall ${overall} is lower than ${derived}, the level the worst risk gives (severity x probability = ${worst}). Lowering it needs a reason: add --rationale "<why the risk is lower than its rating>".`)
  }
}
