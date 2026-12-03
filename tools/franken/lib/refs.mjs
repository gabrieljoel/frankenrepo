// The reference library and the control catalogue: where each stands, and a human marking a clause verified.
// The shapes are owned by lib/config.mjs and the enforcement points by lib/enforcement.mjs; this file reads
// them, reports on them, and writes one thing: a clause's verification block, and only for a human at a terminal.
import fs from 'node:fs'
import path from 'node:path'
import { TIERS } from './events.mjs'
import { SCHEMA_IDS, VERIFICATION_STATUSES, loadControls, loadSigners, validateConfig } from './config.mjs'
import { ENFORCEMENT_POINTS } from './enforcement.mjs'
import { DIRS, FILES, at } from './paths.mjs'
import { requireHumanSigner, typedConfirmation } from './sign.mjs'
import { fail, readJson, writeJson } from './util.mjs'

export const HUMAN_VERIFIED = 'human-verified'
export const WEB_CHECKED = 'web-checked'
export const UNVERIFIED = 'unverified'

// What a web check must leave behind so someone can repeat it (SOP-007).
const WEB_CHECK_FIELDS = ['method', 'by', 'at', 'model', 'source_url']
// A "--source" shorter than this says nothing about what was read ("ok", "yes").
export const MIN_SOURCE_CHARS = 8
// Standards whose clauses point at something other than the edition in force.
const NOT_CURRENT = ['superseded', 'draft', 'unknown']
const ISO_DATE_LENGTH = 10

const referencesDir = (root) => at(root, DIRS.references)
const rel = (root, file) => path.relative(root, file).split(path.sep).join('/')

// Every library file with its parsed content, or the parse error. One bad file does not hide the others.
function readLibrary(root) {
  const dir = referencesDir(root)
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const file = path.join(dir, name)
      try {
        return { file, value: readJson(file) }
      } catch (error) {
        return { file, error: error.message }
      }
    })
}

// Problems a schema cannot see: a verification block that does not say enough to be repeated or trusted.
// With `signerIds` (every id in qms/signers.json), a human-verified mark must name one of them. The mark is a
// plain edit to a library file, so a name nobody registered is the sign of an edit refs verify did not make.
export function verificationProblems(clause, { signerIds } = {}) {
  const problems = []
  const v = clause.verification ?? {}
  const say = (level, code, message) => problems.push({ level, code, message: `${clause.id}: ${message}` })
  if (v.status === WEB_CHECKED) {
    const missing = WEB_CHECK_FIELDS.filter((field) => !String(v[field] ?? '').trim())
    if (missing.length) say('error', 'incomplete-web-check', `web-checked but missing ${missing.join(', ')}; record how it was checked, or mark it unverified with the reason`)
    if (v.by && !String(v.by).startsWith('agent:')) say('error', 'web-check-by', `web-checked by "${v.by}"; a web check is made by an agent (agent:<id>). A human uses ./franken refs verify`)
  }
  if (v.status === UNVERIFIED && !String(v.reason ?? '').trim()) say('warn', 'unverified-no-reason', 'unverified with no reason; say why it could not be checked')
  if (v.status === HUMAN_VERIFIED) {
    if (!String(v.by ?? '').startsWith('human:')) say('error', 'human-verified-by', `human-verified by "${v.by ?? 'nobody'}"; only ./franken refs verify, run by a human, sets this status`)
    else if (signerIds && !signerIds.has(String(v.by).slice('human:'.length))) say('error', 'human-verified-not-signer', `human-verified by "${v.by}", who is not in ${FILES.signers}; only ./franken refs verify, run by a registered signer, sets this status. Mark it unverified, or have a signer verify it`)
    // Incomplete, not false: who verified it is known. The verifier should add what and when.
    if (!String(v.method ?? '').trim()) say('warn', 'human-verified-method', 'human-verified with no method; the verifier should say what it was checked against')
    if (!String(v.at ?? '').trim()) say('warn', 'human-verified-at', 'human-verified with no date')
  }
  return problems
}

// The whole picture: clauses by standard and status, the control catalogue's coverage, and every problem.
export function libraryReport(root) {
  const problems = []
  const add = (level, code, where, message) => problems.push({ level, code, where, message })

  // Shape, file names, duplicate clauses, unknown refs and enforcement points: validateConfig owns those rules.
  for (const problem of validateConfig(root)) {
    if (problem.where.startsWith(`${DIRS.references}/`) || problem.where === FILES.controls) add(problem.level, problem.code, problem.where, problem.message)
  }

  const standards = []
  const clauseStandard = new Map()
  // Retired signers stay in the file, and what they verified while active still counts.
  const signerIds = new Set(loadSignersSafe(root).map((signer) => signer.id))
  for (const { file, value, error } of readLibrary(root)) {
    if (error) continue // validateConfig already reported it
    const where = rel(root, file)
    if (value.schema !== SCHEMA_IDS.reference) continue
    const clauses = Array.isArray(value.clauses) ? value.clauses : []
    const counts = Object.fromEntries(VERIFICATION_STATUSES.map((status) => [status, 0]))
    for (const clause of clauses) {
      const status = clause.verification?.status
      if (status in counts) counts[status] += 1
      clauseStandard.set(clause.id, value)
      for (const problem of verificationProblems(clause, { signerIds })) add(problem.level, problem.code, where, problem.message)
    }
    // SOP-007 step 7: when an edition moves, its clauses go back to unverified until checked against the new one.
    const stillChecked = value.status === 'superseded' ? clauses.filter((clause) => clause.verification?.status && clause.verification.status !== UNVERIFIED) : []
    if (stillChecked.length) add('warn', 'superseded-verified', where, `${value.short} is superseded but ${stillChecked.length} clause(s) are still marked checked against the old edition: ${stillChecked.map((clause) => clause.id).join(', ')}. Reset them to unverified until re-checked (SOP-007)`)
    if (NOT_CURRENT.includes(value.status)) add('warn', 'not-current', where, `${value.short} is marked ${value.status} (${value.edition}); re-check its clauses against the edition in force`)
    standards.push({ id: value.id, short: value.short, title: value.title, edition: value.edition, status: value.status, file: where, total: clauses.length, counts, clauses })
  }

  const controls = loadControlsSafe(root)
  const cited = new Map()
  const points = new Map(Object.keys(ENFORCEMENT_POINTS).map((point) => [point, []]))
  const procedures = new Map()
  const tiers = new Map(TIERS.map((tier) => [tier, 0]))
  const citesNotCurrent = new Map()
  for (const control of controls) {
    for (const ref of control.refs ?? []) cited.set(ref, [...(cited.get(ref) ?? []), control.id])
    const where = control.enforced_by?.where
    if (points.has(where)) points.get(where).push(control.id)
    else if (/^sop:/.test(where ?? '')) procedures.set(where, [...(procedures.get(where) ?? []), control.id])
    for (const tier of control.tiers ?? []) if (tiers.has(tier)) tiers.set(tier, tiers.get(tier) + 1)
    for (const ref of control.refs ?? []) {
      const standard = clauseStandard.get(ref)
      if (NOT_CURRENT.includes(standard?.status)) citesNotCurrent.set(standard.id, new Set([...(citesNotCurrent.get(standard.id) ?? []), control.id]))
    }
  }
  // One line per standard, not per control: the fix is to re-check the standard, not each control.
  for (const [standardId, ids] of citesNotCurrent) add('warn', 'cites-not-current', FILES.controls, `${ids.size} control(s) cite clauses of ${standardId}, which is not marked current: ${[...ids].join(', ')}`)
  const unusedPoints = [...points].filter(([, ids]) => !ids.length).map(([point]) => point)
  const uncoveredTiers = [...tiers].filter(([, count]) => !count).map(([tier]) => tier)
  if (controls.length) {
    for (const point of unusedPoints) add('warn', 'unused-enforcement-point', FILES.controls, `no control is enforced by ${point}`)
    for (const tier of uncoveredTiers) add('warn', 'uncovered-tier', FILES.controls, `no control applies to tier ${tier}`)
  }
  const uncited = standards.flatMap((standard) => standard.clauses.filter((clause) => !cited.has(clause.id)).map((clause) => clause.id))

  const totals = Object.fromEntries(VERIFICATION_STATUSES.map((status) => [status, standards.reduce((sum, standard) => sum + standard.counts[status], 0)]))
  return {
    ok: !problems.some((problem) => problem.level === 'error'),
    standards: standards.map(({ clauses, ...standard }) => standard),
    clauses: standards.flatMap((standard) =>
      standard.clauses.map((clause) => ({ id: clause.id, standard: standard.id, title: clause.title, status: clause.verification?.status ?? null, reason: clause.verification?.reason ?? null, cited_by: cited.get(clause.id) ?? [] })),
    ),
    totals: { standards: standards.length, clauses: standards.reduce((sum, standard) => sum + standard.total, 0), ...totals },
    controls: {
      count: controls.length,
      enforcement_points: Object.fromEntries(points),
      procedures: Object.fromEntries(procedures),
      unused_points: controls.length ? unusedPoints : [],
      tiers: Object.fromEntries(tiers),
      uncovered_tiers: controls.length ? uncoveredTiers : [],
    },
    uncited,
    problems,
  }
}

function loadSignersSafe(root) {
  try {
    const list = loadSigners(root)
    return Array.isArray(list) ? list : []
  } catch {
    return [] // a missing or broken signers file is reported by validateConfig
  }
}

function loadControlsSafe(root) {
  try {
    const list = loadControls(root).controls
    return Array.isArray(list) ? list : []
  } catch {
    return [] // a broken controls file is reported by validateConfig
  }
}

// Find a clause and the file that holds it. The standard id is the part of the clause id before the colon.
export function findClause(root, clauseId) {
  const standardId = String(clauseId ?? '').split(':')[0]
  if (!standardId || !String(clauseId).includes(':')) fail('usage', `"${clauseId ?? ''}" is not a clause id. Clause ids look like iso-9001-2015:8.5.6; ./franken refs list shows them all.`)
  const file = path.join(referencesDir(root), `${standardId}.json`)
  if (!fs.existsSync(file)) fail('unknown-ref', `There is no standard "${standardId}" in ${DIRS.references}/. ./franken refs list shows the library.`)
  const reference = readJson(file)
  const index = (reference.clauses ?? []).findIndex((clause) => clause.id === clauseId)
  if (index < 0) fail('unknown-ref', `${clauseId} is not in ${rel(root, file)}. ./franken refs list --standard ${standardId} shows its clauses.`)
  return { file, reference, index, clause: reference.clauses[index] }
}

// A human at a terminal marks a clause human-verified, saying what they checked it against.
// Agents are refused twice: by an actor that says it is an agent, and by requireHumanSigner (no terminal).
export async function verifyClause(ctx, clauseId, { source, as } = {}) {
  if (!ctx.tty) fail('not-human', 'Verifying a clause needs a human at an interactive terminal. Agents record a web check in the library file and hand the clause to a human.')
  if (ctx.actor?.kind === 'agent') fail('not-human', `This terminal is acting as agent:${ctx.actor.id} (FRANKEN_ACTOR or --actor). Only a human verifies a clause: unset it and run the command yourself.`)
  const signer = requireHumanSigner(ctx, { as })
  const what = String(source ?? '').trim()
  if (what.length < MIN_SOURCE_CHARS) fail('usage', 'Say what you checked the clause against, for example --source "ISO 9001:2015 licensed PDF, clause 8.5.6, read in full".')
  const { file, reference, index, clause } = findClause(ctx.root, clauseId)
  const previous = clause.verification ?? {}
  await typedConfirmation(ctx, signer, [
    `Clause:   ${clause.id}  ${clause.title}`,
    `Standard: ${reference.title} (${reference.edition})`,
    `Locator:  ${clause.locator}`,
    `Summary:  ${clause.summary}`,
    `Now:      ${previous.status ?? 'no status'}`,
    `Checked against: ${what}`,
    '',
    'You confirm that the locator, the title and the summary match the source you read.',
  ])
  const verification = {
    status: HUMAN_VERIFIED,
    method: what,
    by: `human:${signer.id}`,
    name: signer.name,
    at: ctx.now().toISOString().slice(0, ISO_DATE_LENGTH),
    ...(previous.status && previous.status !== HUMAN_VERIFIED ? { previous: previous.status } : {}),
  }
  // Re-read just before writing so a concurrent edit to the same file is not lost.
  const fresh = readJson(file)
  const freshIndex = (fresh.clauses ?? []).findIndex((item) => item.id === clauseId)
  if (freshIndex !== index) fail('record-moved', `${rel(ctx.root, file)} changed while you were confirming. Run the command again.`)
  fresh.clauses[freshIndex] = { ...fresh.clauses[freshIndex], verification }
  writeJson(file, fresh)
  return { clause: clauseId, file: rel(ctx.root, file), verification }
}
