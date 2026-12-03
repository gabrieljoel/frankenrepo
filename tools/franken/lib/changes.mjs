// Change control: the operations on a change record. Each one checks what the tier demands
// before it writes, so the order of work is enforced here and not left to good intentions:
// no requirements, no work; no evidence and review for the current content, no signature; no signature, no close.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { hashOf, sha256, short } from './canon.mjs'
import { clauseIndex, loadProject, loadReferences, loadSigners, loadTaxonomy, tierOf, tierRank } from './config.mjs'
import { actorRef, foldChange } from './fold.mjs'
import { BEFORE_WORK_GATES, blockers, evaluateGates, gatesBefore, standingVerdicts } from './gates.mjs'
import { loadStatements } from './human.mjs'
import { checkFindings, checkRiskOverall, reviewRole } from './inputs.mjs'
import { appendEvent, countOf, createStream, readStream, streamFile } from './ledger.mjs'
import { computeManifest, manifestEntries, matchesAny, unmatchedGlobs } from './manifest.mjs'
import { scopeEntryProblem } from './scope-syntax.mjs'
import { CHANGE_KINDS, ID } from './events.mjs'
import { highestChangeNumber } from './ids.mjs'
import { DIRS, at } from './paths.mjs'
import { defaultKeyPath, requireHumanSigner, signaturePayload, sshSign, sshVerify, typedConfirmation } from './sign.mjs'
import { requireRegisteredHuman } from './actor.mjs'
import { needTrustedRecords } from './record-trust.mjs'
import { carriedLine, carriedStatus, inheritedRejections, roleCanCount, withCarried, workBy } from './signoff.mjs'
import { asArray, fail, toPosix, uniq } from './util.mjs'
import { visible } from './text.mjs'

const KIB = 1024
const MAX_EVIDENCE_BYTES = 512 * KIB // a stored run log; longer output keeps its head and tail
const EVIDENCE_HEAD_BYTES = 128 * KIB
const MAX_ATTACH_BYTES = 5 * KIB * KIB
const SPAWN_BUFFER_BYTES = 64 * KIB * KIB
const DEFAULT_RUN_TIMEOUT_MS = 600_000
const MIN_REJECTION_REASON = 10
const RISK_HIGH = 15 // severity x probability, each 1 to 5
const RISK_MEDIUM = 8
const RATING_MIN = 1 // the FMEA-style scale in lib/events.mjs: 1 (negligible) to 5 (severe)
const RATING_MAX = 5
const RATINGS = ['severity', 'probability', 'detectability']
const CHANGE_ID = new RegExp(ID.change)
// Control characters in a title or reason could redraw the terminal, so a person signing would read a different
// title from the one recorded. Tabs and line breaks are allowed in a reason; nothing else below a space is.
// Bidi controls and the other invisible format characters (Unicode category Cf, such as U+202E or U+2066) reorder
// or hide text the same way, so a title may hold none of them either.
const TITLE_CONTROL = /[\u0000-\u001f\u007f-\u009f]|\p{Cf}/u
const REASON_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/
// A title from a record written before these checks may still hold such characters: visible() shows them as <U+XXXX>.

const exists = (root, id) => fs.existsSync(streamFile(root, id))

// Read a change and evaluate its gates against the files as they are right now.
// `taxonomy` and `statements` may be passed in by a caller that inspects many changes at once.
// `signatureCounts`, when given, decides which approvals count: check --base passes the base branch's rule (its
// signers, their roles, and whether it is a demo), so a signer added on the branch approves nothing. A rejection
// always counts.
export function inspectChange(ctx, id, { manifest = true, taxonomy, statements, signatureCounts } = {}) {
  if (!CHANGE_ID.test(String(id ?? ''))) fail('bad-id', `"${id}" is not a change record id. Change records look like CR-0001; ./franken list shows them.`)
  taxonomy ??= loadTaxonomy(ctx.root)
  statements ??= loadStatements(ctx.root)
  const events = readStream(ctx.root, id)
  const agg = foldChange(events)
  // A signature goes out of date when what it approved changes (CONTRACT C13): foldChange applies that rule
  // (lib/fold.mjs). An open change inherits the rejections that stood on a cancelled change over the same files
  // (C10, lib/signoff.mjs).
  if (!agg.closed) agg.reviews = withCarried(agg.reviews, inheritedRejections(ctx.root, agg))
  if (signatureCounts) agg.signatures = agg.signatures.filter((signature) => signature.meaning === 'rejection' || signatureCounts(signature))
  const tier = tierOf(taxonomy, agg.tier)
  const binding = tier.enforcement.manifest_binding
  let current = null
  if (binding && manifest) {
    if (!agg.closed) current = computeManifest(ctx.root, agg.scope)
    else if (agg.closed.outcome === 'released') current = agg.closed.manifest
  }
  const report = evaluateGates(agg, tier, { manifest: current, statements })
  return { events, agg, tier, binding, manifest: current, statements, report }
}

const needOpen = (agg) => {
  if (agg.closed) fail('closed', `${agg.id} is closed (${agg.closed.outcome}). Open a new change that corrects it: ./franken open --corrects ${agg.id}`)
}

const needReady = (report, keys, id, action) => {
  const blocking = blockers(report, keys)
  if (blocking.length) fail('not-ready', `${id} is not ready to ${action}:\n${blocking.map((line) => `  - ${line}`).join('\n')}`, { blockers: blocking })
}

// "R1" is shorthand for "<this change>.R1".
const expandRequirementIds = (agg, ids) =>
  asArray(ids)
    .flatMap((value) => String(value).split(','))
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => (/^R\d+$/.test(value) ? `${agg.id}.${value}` : value))

function currentManifest(ctx, agg, binding) {
  return binding ? computeManifest(ctx.root, agg.scope) : null
}

function headCommit(root) {
  const result = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : ''
}

// Every glob must be a scope entry as lib/scope-syntax.mjs defines it (which also keeps it inside the repo). Refused
// before anything is written.
function checkGlobs(globs) {
  const bad = globs.map((glob) => [glob, scopeEntryProblem(glob)]).filter(([, why]) => why)
  if (bad.length) fail('bad-scope', `Not a scope inside this repo:\n${bad.map(([glob, why]) => `  - "${glob}" ${why}`).join('\n')}`)
}

// ---------------------------------------------------------------------------------------------------------
// Opening and shaping a change

export function openChange(ctx, { title, reason, kind = 'code', requested_by, scope = [], sources = [], tier, corrects = null, external_ref }) {
  const project = loadProject(ctx.root)
  const chosen = tier ?? project.tier
  tierOf(loadTaxonomy(ctx.root), chosen)
  if (!CHANGE_KINDS.includes(kind)) fail('usage', `Unknown kind "${kind}". Kinds: ${CHANGE_KINDS.join(', ')}.`)
  if (TITLE_CONTROL.test(String(title ?? ''))) fail('usage', 'The title contains a control character or an invisible formatting character (an escape code, a carriage return, a line break, or a bidi mark such as U+202E that reorders text). Write it as plain text.')
  if (REASON_CONTROL.test(String(reason ?? ''))) fail('usage', 'The reason contains a control character (an escape code or a carriage return). Write it as plain text.')
  const globs = uniq(asArray(scope).map((glob) => toPosix(glob)))
  checkGlobs(globs)
  if (tierRank(chosen) < tierRank(project.tier)) fail('tier-too-low', `This project is tier ${project.tier}. A change can ask for more rigor (a higher tier), never less.`)
  const statements = loadStatements(ctx.root)
  const sourceIds = asArray(sources)
  const unknown = sourceIds.filter((id) => !statements.has(id))
  if (unknown.length) fail('unknown-statement', `Unknown human statement(s): ${unknown.join(', ')}. See ./franken human list.`)
  if (corrects && !exists(ctx.root, corrects)) fail('unknown-record', `${corrects} does not exist, so this change cannot correct it.`)
  const data = {
    title,
    kind,
    reason,
    requested_by: requested_by ?? actorRef(ctx.actor),
    tier: chosen,
    scope: globs,
    sources: uniq(sourceIds),
    corrects,
    ...(external_ref ? { external_ref } : {}),
  }
  return { ...createStream(ctx, 'CR', data, ctx.actor, { above: highestChangeNumber(ctx.root) }), unmatched: unmatchedGlobs(ctx.root, globs) }
}

export function changeScope(ctx, id, { add = [], remove = [], reason }) {
  const { agg } = inspectChange(ctx, id, { manifest: false })
  needOpen(agg)
  const adding = uniq(asArray(add).map((glob) => toPosix(glob))).filter((glob) => !agg.scope.includes(glob))
  const removing = asArray(remove).filter((glob) => agg.scope.includes(glob))
  if (!adding.length && !removing.length) fail('no-change', `${id}: nothing to add or remove; the scope is already ${agg.scope.join(', ') || 'empty'}.`)
  checkGlobs(adding)
  const event = appendEvent(ctx, id, 'scope.changed', { add: adding, remove: removing, reason }, ctx.actor)
  return { event, unmatched: unmatchedGlobs(ctx.root, adding) }
}

export function addRequirement(ctx, id, { text, acceptance = '', sources = [], refs = [], priority = 'must' }) {
  const { agg, statements } = inspectChange(ctx, id, { manifest: false })
  needOpen(agg)
  const sourceIds = uniq(asArray(sources))
  const unknown = sourceIds.filter((source) => !statements.has(source))
  if (unknown.length) fail('unknown-statement', `Unknown human statement(s): ${unknown.join(', ')}. See ./franken human list.`)
  const withdrawn = sourceIds.filter((source) => statements.get(source).withdrawn)
  if (withdrawn.length) fail('withdrawn', `${withdrawn.join(', ')} was withdrawn and cannot back a requirement.`)
  const refIds = uniq(asArray(refs))
  const clauses = clauseIndex(loadReferences(ctx.root))
  const unknownRefs = refIds.filter((ref) => !clauses.has(ref))
  if (unknownRefs.length) fail('unknown-ref', `Not in the reference library (${DIRS.references}/): ${unknownRefs.join(', ')}. Add the clause there first, or fix the id.`)
  const data = (events) => ({ id: `${id}.R${countOf(events, 'requirement.added') + 1}`, text, acceptance, sources: sourceIds, refs: refIds, priority })
  const event = appendEvent(ctx, id, 'requirement.added', data, ctx.actor)
  return { id: event.data.id, event }
}

export function retireRequirement(ctx, id, { requirement, reason }) {
  const { agg } = inspectChange(ctx, id, { manifest: false })
  needOpen(agg)
  const [target] = expandRequirementIds(agg, requirement)
  const found = agg.requirements.find((item) => item.id === target)
  if (!found) fail('unknown-requirement', `${target} is not a requirement of ${id}.`)
  if (found.retired) fail('no-change', `${target} is already retired.`)
  return appendEvent(ctx, id, 'requirement.retired', { id: target, reason }, ctx.actor)
}

export function assessRisk(ctx, id, { method, items = [], overall, rationale }) {
  const { agg, tier, report } = inspectChange(ctx, id, { manifest: false })
  needOpen(agg)
  needReady(report, ['requirements'], id, 'assess risk')
  const chosen = method ?? tier.gates.risk.method ?? 'simple'
  const numbered = asArray(items).map((item, index) => ({ residual: 'low', ...item, id: item.id ?? `K${index + 1}` }))
  if (!numbered.length && !String(rationale ?? '').trim()) fail('usage', 'A risk assessment needs at least one risk, or a rationale explaining why there are none.')
  const badRatings = numbered.flatMap((item) =>
    RATINGS.filter((key) => (key !== 'detectability' || item[key] !== undefined) && !(Number.isInteger(item[key]) && item[key] >= RATING_MIN && item[key] <= RATING_MAX)).map((key) => `${item.id} ${key}=${item[key] === undefined ? '(missing)' : `${JSON.stringify(item[key])}${typeof item[key] === 'number' ? '' : ` (a ${item[key] === null ? 'null' : typeof item[key]}, not a number)`}`}`),
  )
  if (badRatings.length) fail('usage', `Severity, probability and detectability are whole numbers from ${RATING_MIN} to ${RATING_MAX}. Fix: ${badRatings.join(', ')}.`)
  if (chosen === 'fmea') {
    const unrated = numbered.filter((item) => item.detectability === undefined)
    if (unrated.length) fail('usage', `An FMEA-style assessment rates detectability for every risk. Missing on: ${unrated.map((item) => item.id).join(', ')}. Add detectability=<1-5> to each --item (5 is hardest to detect).`)
  }
  const worst = Math.max(0, ...numbered.map((item) => item.severity * item.probability))
  const derived = worst >= RISK_HIGH ? 'high' : worst >= RISK_MEDIUM ? 'medium' : 'low'
  checkRiskOverall({ overall, derived, worst, rationale })
  const data = { method: chosen, items: numbered, overall: overall ?? derived, ...(rationale ? { rationale } : {}) }
  return appendEvent(ctx, id, 'risk.assessed', data, ctx.actor)
}

export function recordPlan(ctx, id, { summary, steps = [], rollback = '', test_strategy = '' }) {
  const { agg, report } = inspectChange(ctx, id, { manifest: false })
  needOpen(agg)
  needReady(report, ['requirements'], id, 'plan')
  return appendEvent(ctx, id, 'plan.recorded', { summary, steps: asArray(steps), rollback, test_strategy }, ctx.actor)
}

// ---------------------------------------------------------------------------------------------------------
// Doing and verifying the work

export function recordWork(ctx, id, { summary, files = [], commit }) {
  const { agg, report, tier } = inspectChange(ctx, id, { manifest: false })
  requireRegisteredHuman(ctx, 'records work', tier.gates.approval)
  needOpen(agg)
  needReady(report, BEFORE_WORK_GATES, id, 'record work')
  // A reviewer whose rejection stands does not do the rework: they would become an author and could never
  // review the change again, so their rejection could never be lifted.
  const me = actorRef(ctx.actor)
  const mine = standingVerdicts(agg).filter((review) => review.verdict === 'reject' && actorRef(review.actor) === me)
  if (mine.length) fail('not-independent', `${me} rejected ${id} (${mine.map((review) => review.id).join(', ')}) and that rejection stands. Someone else does the rework, so ${me} can review it independently. To lift the rejection, ${me} records a later approve or reject in the same lens: ./franken review ${id} --verdict approve${mine[0].lens ? ` --lens ${mine[0].lens}` : ''} --reasoning "<what was checked>"`)
  const listed = uniq(asArray(files).map((file) => toPosix(file)))
  const outside = listed.filter((file) => !matchesAny(agg.scope, file))
  if (outside.length) fail('out-of-scope', `Outside the scope of ${id}: ${outside.join(', ')}. Widen the scope first: ./franken scope ${id} --add <path> --reason "<why>"`)
  const data = { summary, files: listed, ...(commit ? { commit } : {}) }
  return appendEvent(ctx, id, 'work.recorded', data, ctx.actor)
}

function evidenceBase(ctx, id, { covers, title }) {
  const inspected = inspectChange(ctx, id, { manifest: false })
  const { agg } = inspected
  needOpen(agg)
  if (!agg.work.length) fail('not-ready', `${id} has no recorded work yet. Evidence verifies work: record the work first (./franken work ${id} --summary "...").`)
  const covered = expandRequirementIds(agg, covers)
  const unknown = covered.filter((requirement) => !agg.requirements.some((item) => item.id === requirement && !item.retired))
  if (unknown.length) fail('unknown-requirement', `Not an active requirement of ${id}: ${unknown.join(', ')}.`)
  return { ...inspected, covered: uniq(covered), title }
}

const evidenceNumber = (events) => countOf(events, 'evidence.added') + 1

// Store an evidence artifact. Called inside the record's lock, once the evidence number is known.
function storeArtifact(ctx, id, name, bytes) {
  const relative = `${DIRS.evidence}/${id}/${name}`
  fs.mkdirSync(at(ctx.root, DIRS.evidence, id), { recursive: true })
  fs.writeFileSync(at(ctx.root, relative), bytes)
  return { path: relative, sha256: sha256(bytes), bytes: bytes.length }
}

// Run a command and keep its output as evidence. The engine runs it, so the result cannot just be claimed.
export function addEvidenceRun(ctx, id, { command, covers = [], title, timeout_ms = DEFAULT_RUN_TIMEOUT_MS }) {
  if (!String(command ?? '').trim()) fail('usage', 'Give the command to run after "--", for example: ./franken evidence run CR-0001 -- npm test')
  const base = evidenceBase(ctx, id, { covers, title })
  const started = ctx.now()
  const clock = Date.now()
  const result = spawnSync(command, { cwd: ctx.root, shell: true, encoding: 'buffer', timeout: timeout_ms, maxBuffer: SPAWN_BUFFER_BYTES, env: { ...ctx.env, FRANKEN_EVIDENCE: id } })
  // Under a pinned clock (a demo) the duration is recorded as 0, so two runs write identical records.
  const duration = ctx.clock === 'simulated' ? 0 : Date.now() - clock
  const timedOut = result.error?.code === 'ETIMEDOUT'
  const exitCode = typeof result.status === 'number' ? result.status : null
  let output = Buffer.concat([result.stdout ?? Buffer.alloc(0), result.stderr ?? Buffer.alloc(0)])
  let truncated = false
  if (output.length > MAX_EVIDENCE_BYTES) {
    const tail = output.subarray(output.length - (MAX_EVIDENCE_BYTES - EVIDENCE_HEAD_BYTES))
    output = Buffer.concat([output.subarray(0, EVIDENCE_HEAD_BYTES), Buffer.from('\n\n[... output truncated by frankenrepo ...]\n\n'), tail])
    truncated = true
  }
  // Taken after the run: this is the content the run actually verified.
  const manifest = currentManifest(ctx, base.agg, base.binding)
  const data = (events) => {
    const number = evidenceNumber(events)
    const header = [
      `# frankenrepo evidence ${id}.E${number}`,
      `# command:   ${command}`,
      `# started:   ${started.toISOString()}`,
      `# exit code: ${exitCode === null ? `none (${timedOut ? 'timed out' : (result.error?.message ?? result.signal ?? 'killed')})` : exitCode}`,
      `# duration:  ${duration} ms`,
      '# ---',
      '',
    ].join('\n')
    const artifact = storeArtifact(ctx, id, `E${number}.log`, Buffer.concat([Buffer.from(header), output]))
    return {
      id: `${id}.E${number}`,
      kind: 'run',
      title: title ?? command,
      covers: base.covered,
      result: exitCode === 0 ? 'pass' : 'fail',
      command,
      exit_code: exitCode,
      duration_ms: duration,
      artifact: { ...artifact, ...(truncated ? { truncated } : {}) },
      manifest,
    }
  }
  const event = appendEvent(ctx, id, 'evidence.added', data, ctx.actor)
  // Why there is no exit code, when there is none: a timeout, a signal, or the output overflowing the buffer.
  const reason = exitCode === null ? (timedOut ? `timed out after ${timeout_ms} ms` : (result.error?.code ?? result.error?.message ?? (result.signal ? `killed by ${result.signal}` : 'killed'))) : null
  return { id: event.data.id, result: event.data.result, exit_code: exitCode, reason, artifact: event.data.artifact.path, event }
}

export function addEvidenceFile(ctx, id, { file, result, covers = [], title }) {
  const base = evidenceBase(ctx, id, { covers, title })
  const source = path.resolve(ctx.cwd ?? ctx.root, file)
  const stat = fs.statSync(source, { throwIfNoEntry: false })
  if (!stat?.isFile()) fail('missing-file', `No such file: ${file}`)
  if (stat.size > MAX_ATTACH_BYTES) fail('too-large', `${file} is ${stat.size} bytes; attachments are limited to ${MAX_ATTACH_BYTES} bytes. Attach a summary and say where the full artifact lives.`)
  const bytes = fs.readFileSync(source)
  const safeName = path.basename(source).replace(/[^A-Za-z0-9._-]/g, '_')
  const manifest = currentManifest(ctx, base.agg, base.binding)
  const data = (events) => {
    const number = evidenceNumber(events)
    return {
      id: `${id}.E${number}`,
      kind: 'file',
      title: title ?? path.basename(source),
      covers: base.covered,
      result,
      artifact: storeArtifact(ctx, id, `E${number}-${safeName}`, bytes),
      manifest,
    }
  }
  const event = appendEvent(ctx, id, 'evidence.added', data, ctx.actor)
  return { id: event.data.id, result, artifact: event.data.artifact.path, event }
}

export function addEvidenceNote(ctx, id, { text, result, covers = [], title }) {
  const base = evidenceBase(ctx, id, { covers, title })
  const manifest = currentManifest(ctx, base.agg, base.binding)
  const data = (events) => ({
    id: `${id}.E${evidenceNumber(events)}`,
    kind: 'inspection',
    title: title ?? 'Inspection',
    covers: base.covered,
    result,
    text,
    manifest,
  })
  const event = appendEvent(ctx, id, 'evidence.added', data, ctx.actor)
  return { id: event.data.id, result, event }
}

export function recordReview(ctx, id, { verdict, reasoning, findings = [], role, lens }) {
  const { agg, binding } = inspectChange(ctx, id, { manifest: false })
  needOpen(agg)
  if (!agg.work.length) fail('not-ready', `${id} has no recorded work to review yet.`)
  const authors = new Set(agg.work.map((work) => actorRef(work.actor)))
  if (authors.has(actorRef(ctx.actor))) fail('not-independent', `${actorRef(ctx.actor)} did work on ${id} and cannot review it. A review comes from someone who did not do the work.`)
  const list = asArray(findings)
  if (verdict === 'reject' && !list.length) fail('usage', 'A rejection needs at least one finding: say what is wrong and how you know.')
  checkFindings(list)
  role = reviewRole(ctx, role)
  const manifest = currentManifest(ctx, agg, binding)
  const data = (events) => ({
    id: `${id}.V${countOf(events, 'review.recorded') + 1}`,
    role,
    verdict,
    reasoning,
    ...(lens ? { lens } : {}),
    findings: list,
    manifest,
  })
  const event = appendEvent(ctx, id, 'review.recorded', data, ctx.actor)
  return { id: event.data.id, verdict, event }
}

// ---------------------------------------------------------------------------------------------------------
// Signing, closing, and what comes after

// Which role a signature is made in, after every rule a signature must meet. `signers` is qms/signers.json, to
// name who holds a role and who could still sign; `actor` is the person at the terminal.
function signatureRules(inspected, signer, { meaning, role, reason }, { signers = [], actor = null } = {}) {
  const { agg, tier, report, manifest, binding } = inspected
  const id = agg.id
  const holders = (wanted) => signers.filter((item) => item.status === 'active' && item.roles.includes(wanted)).map((item) => item.name)
  const heldBy = (wanted) => (holders(wanted).length ? `The ${wanted} role is held by ${holders(wanted).join(', ')}.` : `No active signer holds the ${wanted} role.`)
  const notHeld = (wanted, next) => fail('wrong-role', `${signer.name} does not hold the ${wanted} role; ${signer.name} holds ${signer.roles.join(', ')}. ${heldBy(wanted)} ${next}`)
  if (meaning === 'rejection') {
    if (!agg.work.length) fail('not-ready', `${id} has no recorded work to reject. To stop a change before work starts, cancel it: ./franken cancel ${id} --reason "..."`)
    if (String(reason ?? '').trim().length < MIN_REJECTION_REASON) fail('usage', 'A rejection needs a reason (--reason "..."), so the author knows what to fix.')
    if (role && !signer.roles.includes(role)) notHeld(role, `Reject in a role you hold: --role ${signer.roles[0]}.`)
    const standing = agg.signatures.find((signature) => signature.meaning === 'rejection' && signature.signer === signer.id && signature.seq > agg.lastWorkSeq)
    if (standing) fail('duplicate', `${signer.name} already rejected ${id} (${standing.id}) and no work has been recorded since, so that rejection stands. A second one adds nothing.`)
    return role ?? signer.roles[0]
  }
  const gate = meaning === 'approval' ? tier.gates.approval : tier.gates.requirements_approval
  const allowed = gate.required && gate.roles?.length ? gate.roles : signer.roles
  const held = allowed.filter((item) => signer.roles.includes(item))
  if (role && !signer.roles.includes(role)) notHeld(role, held.length ? `Sign in a role you hold (--role ${held[0]}), or ask one of them to sign.` : 'Ask one of them to sign.')
  if (role && !allowed.includes(role)) fail('wrong-role', `At tier ${agg.tier} this signature is made as ${allowed.join(' or ')}, not as ${role}.`)
  if (!held.length) fail('wrong-role', `${signer.name} holds ${signer.roles.join(', ')}; at tier ${agg.tier} this signature needs ${allowed.join(' or ')}. ${allowed.map(heldBy).join(' ')} Ask one of them to sign.`)
  if (meaning === 'requirements-approval') {
    const chosen = role ?? held[0]
    needReady(report, ['requirements'], id, 'have its requirements approved')
    const same = agg.signatures.find((signature) => signature.meaning === 'requirements-approval' && signature.signer === signer.id && signature.role === chosen && signature.seq > agg.lastRequirementChangeSeq)
    if (same) fail('duplicate', `${signer.name} already approved the requirements of ${id} as ${chosen} (${same.id}), and they have not changed since. A second signature adds nothing.`)
    return chosen
  }
  needReady(report, gatesBefore('approval'), id, 'be approved')
  const rejection = agg.signatures.filter((signature) => signature.meaning === 'rejection').at(-1)
  if (rejection && rejection.seq > agg.lastWorkSeq) fail('rejected', `${id} was rejected by ${rejection.name} and nothing has been reworked since. New work, evidence and review come first.`)
  // The approver is not an author: compared as people, by signer id and name, and by the person at this terminal,
  // so signing with --as under another id does not get round it (CONTRACT C11).
  if (gate.required && gate.distinct_from_author) {
    const mine = workBy(agg, signer)
    const here = actor?.kind === 'human' && agg.work.some((work) => actorRef(work.actor) === actorRef(actor))
    if (mine.length || here) fail('not-independent', `${signer.name} did work on ${id}${!mine.length ? ` (recorded as ${actorRef(actor)}, the person at this terminal)` : ''}. At tier ${agg.tier} the approver cannot be an author: another signer approves it.`)
  }
  // The approvals that count now: made after the last change to what they approved, on the files as they are.
  const bound = Boolean(binding && manifest)
  const standing = agg.signatures.filter((signature) => signature.meaning === 'approval' && signature.seq > agg.lastInvalidatingSeq && (!bound || signature.covers?.manifest?.sha256 === manifest.sha256))
  const others = standing.filter((signature) => signature.signer !== signer.id)
  const mineRoles = new Set(standing.filter((signature) => signature.signer === signer.id).map((signature) => signature.role))
  const distinct = gate.required && gate.distinct
  const pool = signers.filter((item) => item.status === 'active' && item.id !== signer.id && !(gate.distinct_from_author && workBy(agg, item).length))
  const canCount = (wanted) => !distinct || roleCanCount({ roles: gate.roles, signerId: signer.id, role: wanted, standing: others, pool })
  // With no --role: a role this signer has not signed yet, in which the gate can still be met, that no one else has filled.
  const filled = new Set(others.map((signature) => signature.role))
  const rank = (wanted) => (canCount(wanted) ? 0 : 4) + (mineRoles.has(wanted) ? 2 : 0) + (filled.has(wanted) ? 1 : 0)
  const chosen = role ?? [...held].sort((a, b) => rank(a) - rank(b))[0]
  const same = standing.find((signature) => signature.signer === signer.id && signature.role === chosen)
  if (same) fail('duplicate', `${signer.name} already approved ${id} as ${chosen} (${same.id}), and nothing it approved has changed since. A second signature adds nothing.`)
  if (distinct && [...mineRoles].some((item) => item !== chosen) && !canCount(chosen)) {
    const other = [...mineRoles].find((item) => item !== chosen)
    const rest = gate.roles.filter((item) => item !== chosen)
    const alternative = held.find((item) => item !== chosen && !mineRoles.has(item) && canCount(item))
    const next = alternative ? `Sign as ${alternative} instead: ./franken sign ${id} --role ${alternative}` : `Another person signs as ${rest.join(' and ')}; to register one: ./franken signer add --name "<full name>" --email <git email> --role ${rest[0]}`
    fail('not-distinct', `${signer.name} already signed this as ${other}. At tier ${agg.tier} each approval role needs a different person, and with ${signer.name} as ${chosen} no one else is left to sign as ${rest.join(' and ')}. ${next}`)
  }
  return chosen
}

function signatureData(inspected, signer, { meaning, role, reason, method, sig }) {
  const { agg, manifest } = inspected
  const digest = meaning === 'requirements-approval' ? hashOf(agg.requirements.filter((item) => !item.retired).map((item) => [item.id, item.text, item.acceptance])) : null
  const covers = { head: agg.head, manifest: manifest ?? null, ...(digest ? { digest } : {}) }
  const verb = { approval: 'approves', 'requirements-approval': 'approves the requirements of', rejection: 'rejects' }[meaning]
  const data = {
    id: `${agg.id}.S${agg.signatures.length + 1}`,
    signer: signer.id,
    name: signer.name,
    role,
    meaning,
    method,
    statement: `${signer.name}, as ${role}, ${verb} ${agg.id} "${visible(agg.title)}".`,
    ...(reason ? { reason } : {}),
    covers,
    ...(sig ? { sig } : {}),
  }
  return { data, covers }
}

// A human signs. Typed: they type their full name after seeing what they are signing. SSH: their key signs it.
export async function signChange(ctx, id, { meaning = 'approval', role, reason, method, key, as } = {}) {
  const signer = requireHumanSigner(ctx, { as })
  const inspected = inspectChange(ctx, id)
  const { agg, tier, report, manifest } = inspected
  needOpen(agg)
  needTrustedRecords(ctx.root, id, 'signed')
  const chosenRole = signatureRules(inspected, signer, { meaning, role, reason }, { signers: loadSigners(ctx.root), actor: ctx.actor })
  const carried = carriedStatus(agg).map(carriedLine)
  const required = tier.enforcement.signature_method
  const chosenMethod = method ?? required
  if (meaning === 'approval' && required === 'ssh' && chosenMethod !== 'ssh') fail('method', `Tier ${agg.tier} approvals are signed with an SSH key (--method ssh), so they can be checked by anyone.`)
  const draft = signatureData(inspected, signer, { meaning, role: chosenRole, reason, method: chosenMethod })
  let sig
  if (chosenMethod === 'ssh') {
    const payload = signaturePayload({ stream: id, meaning, signer: signer.id, role: chosenRole, covers: draft.covers })
    sig = sshSign(payload, key ?? defaultKeyPath())
    const checked = sshVerify(payload, sig, signer.id, signer.ssh_public_key)
    if (!checked.ok) fail('wrong-key', `That key is not the one registered for ${signer.name}: ${checked.detail}`)
  } else {
    const gateLine = report.gates.filter((gate) => gate.required).map((gate) => `${gate.status === 'done' ? '✓' : '·'} ${gate.label}`).join('   ')
    await typedConfirmation(ctx, signer, [
      `Record:   ${id}  ${visible(agg.title)}`,
      `Meaning:  ${meaning}${reason ? ` (${visible(reason)})` : ''}`,
      `Signing:  ${signer.name}, as ${chosenRole}`,
      `Covers:   ${manifest ? `${manifest.files} files, manifest ${short(manifest.sha256)}` : 'the record'}; record head ${short(agg.head)}`,
      `Gates:    ${gateLine}`,
      ...carried.map((line) => `Carried:  ${line}`),
    ])
  }
  const { data } = signatureData(inspected, signer, { meaning, role: chosenRole, reason, method: chosenMethod, sig })
  const actor = { kind: 'human', id: signer.id, name: signer.name, role: chosenRole }
  const event = appendEvent(ctx, id, 'signature', data, actor, { expectHead: agg.head })
  return { id: data.id, meaning, role: chosenRole, method: chosenMethod, event, carried }
}

// Demo projects only: a simulated human signs, under the same rules as a real one.
export function simulateSignature(ctx, id, signerId, { meaning = 'approval', role, reason } = {}) {
  if (loadProject(ctx.root).demo !== true) fail('not-demo', 'Simulated signatures exist only in demo projects (qms/project.json "demo": true).')
  const signer = loadSigners(ctx.root).find((item) => item.id === signerId)
  if (!signer) fail('not-a-signer', `"${signerId}" is not in qms/signers.json.`)
  const inspected = inspectChange(ctx, id)
  needOpen(inspected.agg)
  const chosenRole = signatureRules(inspected, signer, { meaning, role, reason }, { signers: loadSigners(ctx.root), actor: ctx.actor })
  const { data } = signatureData(inspected, signer, { meaning, role: chosenRole, reason, method: 'simulated' })
  const actor = { kind: 'human', id: signer.id, name: signer.name, role: chosenRole }
  const event = appendEvent(ctx, id, 'signature', data, actor, { expectHead: inspected.agg.head })
  return { id: data.id, meaning, role: chosenRole, event }
}

export function closeChange(ctx, id, { note = '' } = {}) {
  const { agg, report, manifest } = inspectChange(ctx, id)
  needOpen(agg)
  needTrustedRecords(ctx.root, id, 'closed')
  needReady(report, report.gates.map((gate) => gate.key), id, 'close')
  const commit = headCommit(ctx.root)
  const files = manifestEntries(ctx.root, agg.scope)
  const data = { outcome: 'released', note, manifest: manifest ?? null, ...(commit ? { commit } : {}), files }
  return appendEvent(ctx, id, 'cr.closed', data, ctx.actor, { expectHead: agg.head })
}

// Anyone may cancel. A rejection that stands when the change is cancelled is not lost: every change whose scope
// overlaps this one, open now or opened later, inherits it (lib/signoff.mjs), so the result names those rejections.
export function cancelChange(ctx, id, { reason }) {
  const { agg } = inspectChange(ctx, id, { manifest: false })
  needOpen(agg)
  const standing = standingVerdicts(agg).filter((review) => review.verdict === 'reject')
  const event = appendEvent(ctx, id, 'cr.closed', { outcome: 'cancelled', note: reason, manifest: null }, ctx.actor)
  return Object.assign(event, { carried: standing.map((review) => ({ id: review.id, by: actorRef(review.actor), lens: review.lens ?? null })) })
}

// When something approved turns out wrong: write down what, why, and who or what it traces to.
export function recordDeviation(ctx, id, { summary, root_cause, severity = 'minor', detected_by, attributed_to = null, corrective = null }) {
  inspectChange(ctx, id, { manifest: false })
  if (corrective && !exists(ctx.root, corrective)) fail('unknown-record', `${corrective} does not exist. Open the corrective change first: ./franken open --corrects ${id}`)
  const data = (events) => ({
    id: `${id}.D${countOf(events, 'deviation.recorded') + 1}`,
    summary,
    severity,
    root_cause,
    detected_by: detected_by ?? actorRef(ctx.actor),
    attributed_to,
    corrective,
  })
  const event = appendEvent(ctx, id, 'deviation.recorded', data, ctx.actor)
  return { id: event.data.id, event }
}

export function addNote(ctx, id, { text }) {
  return appendEvent(ctx, id, 'note', { text }, ctx.actor)
}
