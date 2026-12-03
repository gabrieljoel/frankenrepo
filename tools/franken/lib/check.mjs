// Verify and check. `verifyAll` checks each record's hash chain, the shape of its events and the config; entries
// cut from the end of a record leave a valid chain, so only the comparison with the base can see them.
// `checkAll` adds the rules that need git: history is append-only, and every changed governed file is covered by
// a change record. CI runs check; a pull request cannot merge while it fails.
// With --base, check judges the branch by the base's rules: the tier, the gates, the governed paths, the signers
// and the demo flag come from the base revision (see basePolicy), so a branch cannot loosen the rules it is
// judged by. Without --base they come from the working tree.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { UNATTRIBUTED } from './actor.mjs'
import { belowTierFix, belowTierWhy, isBelowTier } from './attention.mjs'
import { governingTier, localNamesake, refResolves, remoteFirst } from './base-branch.mjs'
import { hashOf, sha256 } from './canon.mjs'
import { clauseIndex, loadAgents, loadProject, loadReferences, loadSigners, loadTaxonomy, tierOf, validateConfig } from './config.mjs'
import { inspectChange } from './changes.mjs'
import { foldHumanRecord } from './fold.mjs'
import { signerGap } from './gates.mjs'
import { listStreamIds, parseStream, streamFile, verifyEvents } from './ledger.mjs'
import { computeManifest, currentEntries, currentEntry, matchesAny, sameEntry } from './manifest.mjs'
import { ENGINE_DIR, PROJECT_ENGINE, projectEngine } from './engine-home.mjs'
import { DIRS, FILES, at } from './paths.mjs'
import { SIMULATED_CLOCK } from './record-trust.mjs'
import { signaturePayload, sshVerify } from './sign.mjs'
import { uniq } from './util.mjs'

const GIT_BUFFER_BYTES = 256 * 1024 * 1024
const RECORD_PATHS = [`${DIRS.changes}/**`, `${DIRS.human}/**`, `${DIRS.telemetry}/**`]
const LOCAL_ID_TYPES = ['requirement.added', 'evidence.added', 'review.recorded', 'signature', 'deviation.recorded']

const safe = (fn, fallback) => {
  try {
    return fn()
  } catch {
    return fallback
  }
}

// ---------------------------------------------------------------------------------------------------------
// verify: integrity of every record, and that the records agree with the config they cite

// `policy` (from check --base) replaces the working tree's demo flag and signers with the base's.
export function verifyAll(ctx, { policy = null } = {}) {
  const root = ctx.root
  const problems = [...validateConfig(root)]
  const add = (level, code, where, message) => problems.push({ level, code, where, message: `${where}: ${message}` })
  const project = policy ? policy.project : safe(() => loadProject(root), null)
  const demo = project?.demo === true
  const signers = policy ? policy.signers : safe(() => loadSigners(root), [])
  const signerById = new Map(signers.map((signer) => [signer.id, signer]))
  const clauses = safe(() => clauseIndex(loadReferences(root)), new Map())
  const roster = new Set(safe(() => loadAgents(root), []).map((agent) => agent.id))
  const streams = []
  const parsed = new Map()

  for (const kind of ['HR', 'CR']) {
    for (const id of listStreamIds(root, kind)) {
      const { events, problems: parseProblems } = parseStream(fs.readFileSync(streamFile(root, id), 'utf8'), id)
      const chain = parseProblems.length ? [] : verifyEvents(events, id)
      for (const problem of [...parseProblems, ...chain]) problems.push({ level: 'error', code: problem.code, where: id, message: problem.message })
      const ok = !parseProblems.length && !chain.length
      streams.push({ id, kind, events: events.length, head: events.at(-1)?.hash ?? null, ok })
      if (ok) parsed.set(id, events)
    }
  }

  const checkActor = (id, event) => {
    if (event.clock === 'simulated' && !demo) add('error', 'simulated-clock', `${id}#${event.seq}`, SIMULATED_CLOCK)
    if (event.actor.kind !== 'agent') return
    if (event.actor.id === UNATTRIBUTED) add('warn', 'unattributed', `${id}#${event.seq}`, 'written by an agent that did not say who it is (set FRANKEN_ACTOR=agent:<id>)')
    else if (roster.size && !roster.has(event.actor.id)) add('warn', 'unknown-agent', `${id}#${event.seq}`, `agent "${event.actor.id}" is not in ${DIRS.agents}/`)
  }

  const checkSignature = (id, event, { meaning, role }) => {
    const where = `${id}#${event.seq}`
    const data = event.data
    const signer = signerById.get(data.signer)
    if (!signer) add('error', 'unknown-signer', where, `signed by "${data.signer}", who is not in qms/signers.json${policy?.from.signers ? ` on ${policy.from.signers}` : ''}`)
    else if (role && !signer.roles.includes(role)) add('warn', 'role-not-held', where, `${signer.name} signed as ${role} but does not hold that role now`)
    if (event.actor.kind !== 'human' || event.actor.id !== data.signer) add('error', 'signer-mismatch', where, 'the signature names one person and the event another')
    if (data.covers.head !== event.prev) add('error', 'signature-unbound', where, 'the signature does not cover the record as it stood when it was written')
    if (data.method === 'simulated' && !demo) add('error', 'simulated-signature', where, 'a simulated signature in a project that is not a demo')
    if (data.method === 'ssh') {
      if (!data.sig) add('error', 'missing-sig', where, 'an SSH signature with no signature attached')
      else if (signer) {
        const payload = signaturePayload({ stream: id, meaning, signer: data.signer, role: role ?? 'speaker', covers: data.covers })
        const checked = sshVerify(payload, data.sig, data.signer, signer.ssh_public_key)
        if (checked.unavailable) add('warn', 'ssh-unavailable', where, 'cannot check this SSH signature here: ssh-keygen is not installed')
        else if (!checked.ok) add('error', 'bad-signature', where, `the SSH signature does not verify against the key registered for ${signer.name}`)
      }
    }
  }

  // Human record
  const statements = new Map()
  for (const [id, events] of parsed) {
    if (!id.startsWith('HR-')) continue
    const record = foldHumanRecord(events)
    for (const statement of record.statements) {
      if (statements.has(statement.id)) add('error', 'duplicate-statement', id, `${statement.id} is also in ${statements.get(statement.id).record}`)
      statements.set(statement.id, statement)
    }
    for (const event of events) {
      checkActor(id, event)
      if (event.type === 'statement.attested') {
        const missing = event.data.ids.filter((statementId) => !record.statements.some((statement) => statement.id === statementId))
        if (missing.length) add('error', 'unknown-statement', `${id}#${event.seq}`, `attests ${missing.join(', ')}, which this record does not hold`)
        checkSignature(id, event, { meaning: 'attestation', role: null })
      }
      if (event.type === 'statement.recorded' && event.data.origin === 'typed' && event.actor.kind !== 'human') add('error', 'typed-by-agent', `${id}#${event.seq}`, 'marked as typed by a human but written by an agent')
    }
  }

  // Change records
  const requirementIds = new Set()
  const retiredIds = new Set()
  for (const [id, events] of parsed) {
    if (!id.startsWith('CR-')) continue
    for (const event of events) {
      if (event.type === 'requirement.added') requirementIds.add(event.data.id)
      if (event.type === 'requirement.retired') retiredIds.add(event.data.id)
    }
  }
  for (const [id, events] of parsed) {
    if (!id.startsWith('CR-')) continue
    const localIds = new Set()
    for (const event of events) {
      const where = `${id}#${event.seq}`
      const data = event.data
      checkActor(id, event)
      if (LOCAL_ID_TYPES.includes(event.type)) {
        if (!data.id.startsWith(`${id}.`)) add('error', 'foreign-id', where, `${data.id} does not belong to ${id}`)
        if (localIds.has(data.id)) add('error', 'duplicate-id', where, `${data.id} is used twice`)
        localIds.add(data.id)
      }
      if (event.type === 'cr.opened') {
        for (const source of data.sources) if (!statements.has(source)) add('error', 'unknown-statement', where, `cites ${source}, which is not in the human record`)
        if (data.corrects && !parsed.has(data.corrects) && !fs.existsSync(streamFile(root, data.corrects))) add('error', 'unknown-record', where, `corrects ${data.corrects}, which does not exist`)
      }
      if (event.type === 'requirement.added') {
        for (const source of data.sources) if (!statements.has(source)) add('error', 'unknown-statement', where, `${data.id} cites ${source}, which is not in the human record`)
        for (const source of data.sources) {
          if (statements.get(source)?.withdrawn && !retiredIds.has(data.id)) add('warn', 'withdrawn-source', where, `${data.id} cites ${source}, which was withdrawn and backs nothing. Retire the requirement and add it again with a source that stands.`)
        }
        for (const ref of data.refs) if (!clauses.has(ref)) add('error', 'unknown-ref', where, `${data.id} cites ${ref}, which is not in ${DIRS.references}/`)
      }
      if (event.type === 'evidence.added') {
        for (const requirement of data.covers) if (!requirementIds.has(requirement)) add('error', 'unknown-requirement', where, `${data.id} covers ${requirement}, which does not exist`)
        if (data.artifact) {
          const file = at(root, data.artifact.path)
          if (!fs.existsSync(file)) add('error', 'evidence-missing', where, `${data.id}: ${data.artifact.path} is gone`)
          else if (sha256(fs.readFileSync(file)) !== data.artifact.sha256) add('error', 'evidence-altered', where, `${data.id}: ${data.artifact.path} was changed after it was recorded`)
        }
      }
      if (event.type === 'signature') checkSignature(id, event, { meaning: data.meaning, role: data.role })
      if (event.type === 'cr.closed' && closeListMismatch(data)) add('error', 'close-mismatch', where, `the close event's per-file list does not hash to the manifest it names, so ./franken close did not write it as it stands. It covers nothing.`)
      if (event.type === 'deviation.recorded' && data.corrective && !fs.existsSync(streamFile(root, data.corrective))) add('error', 'unknown-record', where, `names ${data.corrective} as the corrective change, which does not exist`)
    }
  }
  return { ok: !problems.some((problem) => problem.level === 'error'), problems, streams }
}

// A close written by ./franken close lists each file of the scope and the manifest over exactly that list. Older
// close events have no list, and a close at a tier with no manifest binding (T0) names no manifest.
const closeListMismatch = (close) => close.outcome === 'released' && Array.isArray(close.files) && Boolean(close.manifest) && hashOf(close.files) !== close.manifest.sha256

// ---------------------------------------------------------------------------------------------------------
// check: the rules that need git

function git(root, args, { buffer = false } = {}) {
  const result = spawnSync('git', args, { cwd: root, encoding: buffer ? 'buffer' : 'utf8', maxBuffer: GIT_BUFFER_BYTES })
  return { ok: result.status === 0, out: result.stdout ?? (buffer ? Buffer.alloc(0) : ''), err: String(result.stderr ?? '') }
}

export const isGitRepo = (root) => git(root, ['rev-parse', '--is-inside-work-tree']).ok
const hasCommits = (root) => git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok
// A full ref must exist under exactly its name, never as a local branch that merely carries it (lib/base-branch.mjs).
const isCommit = refResolves
const nulList = (out) => out.split('\0').filter(Boolean)

// Files that differ from the base branch, plus (locally) files changed in the working tree.
export function changedFiles(root, { base, working = true }) {
  const files = new Set()
  if (base) {
    const diff = git(root, ['diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`])
    if (!diff.ok) return { files: [], error: `cannot compare with "${base}": ${diff.err.trim() || 'unknown git error'}. In CI, fetch full history (fetch-depth: 0).` }
    for (const file of nulList(diff.out)) files.add(file)
  }
  if (working) {
    const status = git(root, ['status', '--porcelain=v1', '--no-renames', '-uall', '-z'])
    if (!status.ok) return { files: [], error: `git status failed: ${status.err.trim()}` }
    for (const entry of nulList(status.out)) files.add(entry.slice(3))
  }
  return { files: [...files].sort(), error: null }
}

// History may only grow: every record on the base branch must still be there, unchanged, as a prefix.
// Two branches that each opened a change before either was merged can give the same id to different changes.
// Such a record is on the base but was not there when this branch forked, and starts with a different first event
// on each side: that is reported once, as a collision with the way out (./franken renumber on this branch), instead
// of as rewritten history and altered evidence. A record this branch inherited from the base is never a collision:
// a different first event there is history rewritten.
// A record the base gained after this branch forked is not deleted here, only not merged in yet.
const STREAM_PATH = /(?:^|\/)((?:CR|HR)-\d{4,})\.jsonl$/
const EVIDENCE_OF = /(?:^|\/)evidence\/(CR-\d{4,})\//
const firstLine = (bytes) => {
  const text = Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes)
  const end = text.indexOf('\n')
  return end === -1 ? text : text.slice(0, end)
}
function appendOnly(root, base, add) {
  const listed = git(root, ['ls-tree', '-r', '--name-only', '-z', base, '--', DIRS.changes, DIRS.human])
  if (!listed.ok) {
    add('error', 'bad-base', base, `cannot read "${base}": ${listed.err.trim()}`)
    return
  }
  const files = nulList(listed.out)
  const forkPoint = git(root, ['merge-base', base, 'HEAD'])
  const atFork = (file) => forkPoint.ok && git(root, ['cat-file', '-e', `${forkPoint.out.trim()}:${file}`]).ok
  const collided = new Set()
  for (const file of files) {
    const id = STREAM_PATH.exec(file)?.[1]
    const absolute = at(root, file)
    if (!id || !id.startsWith('CR-') || !fs.existsSync(absolute)) continue
    const before = git(root, ['show', `${base}:${file}`], { buffer: true })
    if (!before.ok || firstLine(before.out) === firstLine(fs.readFileSync(absolute)) || atFork(file)) continue
    collided.add(id)
    add('error', 'id-collision', file, `${base} holds another ${id}: its first event differs from the one on this branch, so two branches gave the same id to different changes. Run ./franken renumber ${id} on this branch before merging ${base} into it.`)
  }
  for (const file of files) {
    const owner = STREAM_PATH.exec(file)?.[1] ?? EVIDENCE_OF.exec(file)?.[1]
    if (owner && collided.has(owner)) continue
    const before = git(root, ['show', `${base}:${file}`], { buffer: true })
    if (!before.ok) continue
    const absolute = at(root, file)
    if (!fs.existsSync(absolute)) {
      if (!atFork(file)) add('error', 'behind-base', file, `is on ${base} but not on this branch yet. Merge ${base} into this branch (git merge ${base}), then run the check again.`)
      else add('error', 'record-deleted', file, `exists on ${base} and was deleted. Records are never deleted.`)
      continue
    }
    const now = fs.readFileSync(absolute)
    const isStream = file.endsWith('.jsonl')
    const intact = isStream ? now.length >= before.out.length && now.subarray(0, before.out.length).equals(before.out) : now.equals(before.out)
    if (!intact) add('error', isStream ? 'history-rewritten' : 'evidence-altered', file, isStream ? `differs from ${base} in lines that were already recorded. Records are append-only.` : `was changed after it was recorded on ${base}.`)
  }
}

// The rules check --base judges a branch by, read from the base revision: the project (tier, governed, demo), the
// taxonomy (gates, edit_guard, signature method) and the signers (who may sign, their roles and keys). A change to
// one of these files is an ordinary governed change and takes effect once it is on the base. The governed list is
// the base's joined with the branch's, so a branch can govern more and never less. When the base has no such file
// yet (the first commits of a project), the branch's copy is used and a warning says so.
const POLICY_FILES = { project: FILES.project, taxonomy: FILES.taxonomy, signers: FILES.signers }
function basePolicy(root, base, add) {
  const head = { project: () => loadProject(root), taxonomy: () => loadTaxonomy(root), signers: () => loadSigners(root) }
  const policy = { from: {} }
  for (const [key, file] of Object.entries(POLICY_FILES)) {
    const shown = git(root, ['show', `${base}:${file}`])
    const value = shown.ok ? safe(() => JSON.parse(shown.out), undefined) : undefined
    if (value === undefined) {
      add('warn', 'policy-from-head', file, `${shown.ok ? 'cannot be read' : 'not'} on ${base}, so this check uses the branch's own copy. Once the file is on ${base}, the rules come from there.`)
      policy[key] = safe(head[key], key === 'signers' ? [] : null)
      policy.from[key] = null
    } else {
      policy[key] = key === 'signers' ? (value.signers ?? []) : value
      policy.from[key] = base
    }
  }
  if (!policy.project || !policy.taxonomy) return null
  policy.governed = uniq([...(policy.project.governed ?? []), ...(safe(head.project, null)?.governed ?? [])])
  // An approval counts only when the base knows the signer as active and holding that role. A simulated one counts
  // only when the base is a demo; verify reports it as an error otherwise.
  const byId = new Map(policy.signers.map((signer) => [signer.id, signer]))
  policy.signatureCounts = (signature) => {
    const signer = byId.get(signature.signer)
    if (!signer || signer.status !== 'active' || !signer.roles.includes(signature.role)) return false
    return signature.method !== 'simulated' || policy.project.demo === true
  }
  return policy
}

// Was this change closed within the changes being checked? True when the record at the reference revision
// (the base branch, or HEAD for uncommitted work) is missing or not yet closed.
function closedInThisDiff(root, id, ref) {
  if (!ref) return true
  const before = git(root, ['show', `${ref}:${DIRS.changes}/${id}.jsonl`])
  if (!before.ok) return true
  return !parseStream(before.out, id).events.some((event) => event.type === 'cr.closed')
}

// Every governed file that changed must fall inside the scope of a change record that is still open
// or was closed in this same set of changes. With require "approved", that record must be approved.
// A change closed in this diff covers a file only while that file is exactly what it released (the per-file
// entries in its close event), or was absent then and is absent now. A change closed earlier covers nothing:
// a note or a deviation appended to an old record does not reopen it. A close event from before per-file
// entries were recorded falls back to comparing the manifest of the whole scope.
// With a base policy, the tier, gates, governed list and signers are the base's, and a change closed in this diff
// counts as released only if it meets the base's gates (closing checked the branch's).
// A change opened below the project's tier covers nothing, with or without a base (CONTRACT C6): the tier is the
// base's, or locally the one committed on the default branch (lib/base-branch.mjs), never an uncommitted edit, so
// the change that raises the tier is judged at the tier it was opened at. Every open change below that tier gets a
// warning, whether or not it covers a changed file.
// A close event in this diff is checked before it covers anything (closeFlaw): a close appended by hand covers
// nothing, whatever files and manifest it claims.
function coverage(ctx, { base, require, working, policy }, add) {
  const root = ctx.root
  const project = policy?.project ?? loadProject(root)
  const taxonomy = policy?.taxonomy ?? loadTaxonomy(root)
  const tier = tierOf(taxonomy, project.tier)
  const level = tier.enforcement.edit_guard === 'off' ? 'warn' : 'error'
  const changed = changedFiles(root, { base, working })
  if (changed.error) {
    add('error', 'bad-base', base ?? 'git', changed.error)
    return { changed: [], governed: [] }
  }
  const governed = changed.files.filter((file) => matchesAny(policy?.governed ?? project.governed, file) && !matchesAny(RECORD_PATHS, file))
  const touched = new Set(changed.files.map((file) => /^qms\/change-control\/(CR-\d{4,})\.jsonl$/.exec(file)?.[1]).filter(Boolean))
  const changes = listStreamIds(root, 'CR').flatMap((id) => safe(() => [inspectChange(ctx, id, { taxonomy, signatureCounts: policy?.signatureCounts })], []))
  const ref = base ?? 'HEAD'
  const governing = policy ? { tier: project.tier, from: policy.from.project ?? FILES.project } : governingTier(root, project)
  const projectTier = governing.tier
  const tierFrom = governing.from
  const closedHere = ({ agg }) => agg.closed.outcome === 'released' && touched.has(agg.id) && closedInThisDiff(root, agg.id, ref)
  const belowTier = ({ agg }) => isBelowTier(agg.tier, projectTier)
  for (const { agg } of changes) {
    if (!agg.closed && isBelowTier(agg.tier, projectTier)) add('warn', 'below-tier', agg.id, `${belowTierWhy(agg.id, agg.tier, projectTier, tierFrom)} ${belowTierFix(agg.id, projectTier)}`)
  }
  const flawed = new Map()
  for (const change of changes) {
    if (!change.agg.closed || !closedHere(change)) continue
    const flaw = closeFlaw(change)
    if (!flaw) continue
    flawed.set(change.agg.id, flaw)
    add('error', 'close-unverified', `${change.agg.id}#${change.agg.closed.seq}`, `this close event ${flaw}. ./franken close never writes such a close, so ${change.agg.id} covers nothing. Records are never edited: open a new change for these files (./franken open --corrects ${change.agg.id}).`)
  }
  const live = changes.filter((change) => (!change.agg.closed || closedHere(change)) && !flawed.has(change.agg.id))
  const active = live.filter((change) => !belowTier(change))
  const wholeScopeAsReleased = new Map()
  // The entries of the changed files as they are now: what git tracks or would track (lib/manifest.mjs).
  const nowEntries = safe(() => currentEntries(root, governed), new Map())
  const entryNow = (file) => (nowEntries.has(file) ? nowEntries.get(file) : safe(() => currentEntry(root, file), false))
  const releasedOther = ({ agg }, file) => Boolean(agg.closed?.files) && !sameEntry(agg.closed.files.find((entry) => entry[0] === file) ?? null, entryNow(file))
  const coversFile = ({ agg, binding }, file) => {
    if (!agg.closed) return true
    if (agg.closed.files) {
      const released = agg.closed.files.find((entry) => entry[0] === file) ?? null
      return sameEntry(released, entryNow(file))
    }
    if (!binding || !agg.closed.manifest) return true
    if (!wholeScopeAsReleased.has(agg.id)) wholeScopeAsReleased.set(agg.id, safe(() => computeManifest(root, agg.scope).sha256, null) === agg.closed.manifest.sha256)
    return wholeScopeAsReleased.get(agg.id)
  }
  const decided = ['approved', 'released']
  const meetsGates = ({ agg, report }) => (policy && agg.closed ? report.ready.close : decided.includes(report.status))
  const shownStatus = ({ agg, report }) => (policy && agg.closed && !report.ready.close ? `closed, but does not meet the gates of tier ${agg.tier} on ${base}` : report.status)
  const uncovered = []
  for (const file of governed) {
    const covering = active.filter((change) => matchesAny(change.agg.scope, file) && coversFile(change, file))
    if (!covering.length) uncovered.push(file)
    else if (require === 'approved' && !covering.some(meetsGates)) {
      add(level, 'unapproved', file, `covered by ${covering.map((change) => `${change.agg.id} (${shownStatus(change)})`).join(', ')}, which is not approved yet.`)
    }
  }
  const tooLow = (file) => live.filter((change) => belowTier(change) && matchesAny(change.agg.scope, file) && coversFile(change, file))
  // Before the first commit every file looks changed, so one problem with the real next step replaces one per file.
  if (uncovered.length && !base && !hasCommits(root)) {
    add(level, 'no-baseline', 'git', `this repository has no commit yet, so ${uncovered.length} governed file(s) look changed and no change covers them. Commit the baseline first (git add -A && git commit -m "Baseline"), then run ./franken check again.`)
  } else {
    for (const file of uncovered) {
      const low = tooLow(file)
      const lowWhy = low.map(({ agg }) => ` ${belowTierWhy(agg.id, agg.tier, projectTier, tierFrom)} ${belowTierFix(agg.id, projectTier)}`).join('')
      const forged = changes.filter(({ agg }) => flawed.has(agg.id) && matchesAny(agg.scope, file))
      const forgedWhy = forged.map(({ agg }) => ` ${agg.id} would cover it, but its close event ${flawed.get(agg.id)}.`).join('')
      const moved = active.filter((change) => change.agg.closed && matchesAny(change.agg.scope, file) && releasedOther(change, file))
      const movedWhy = moved.map(({ agg }) => (agg.closed.files.some((entry) => entry[0] === file) ? ` ${agg.id} released it in another state: the file on this branch does not hash to the entry its close event lists.` : ` ${agg.id} was released without it: its close event does not list it.`)).join('')
      add(level, 'uncovered', file, `changed with no open change record covering it.${lowWhy}${forgedWhy}${movedWhy}${lowWhy ? '' : ' Open one (./franken open) or widen a scope (./franken scope).'}`)
    }
  }
  return { changed: changed.files, governed }
}

// The three checks a close event in this diff must pass before it covers anything (contract C3). Returns what
// failed, in words that follow "this close event", or null.
// 1. Its per-file list hashes to its manifest.
// 2. Where the tier binds approvals to a manifest and approvals that count were made, one of them was signed on that
//    manifest. (Whether they meet the whole gate, and a close with no approval that counts, is for --require
//    approved, against the same manifest.)
// 3. The files on the branch hash to it: checked file by file when coverage compares each file with its entry.
function closeFlaw({ agg, binding, tier }) {
  const close = agg.closed
  if (closeListMismatch(close)) return 'lists files that do not hash to the manifest it names'
  if (!binding || !close.manifest || !tier.gates.approval?.required) return null
  const approvals = agg.signatures.filter((signature) => signature.meaning === 'approval' && signature.seq > agg.lastInvalidatingSeq && signature.seq < close.seq)
  if (approvals.length && !approvals.some((signature) => signature.covers.manifest?.sha256 === close.manifest.sha256)) return 'names a manifest that no approval that counts was signed on'
  return null
}

// Can the signers the base knows meet the approval gate of the base's tier? The one rule in lib/gates.mjs
// (signerGap), without the SSH key: a signer with no key at T3 is a missing key, which status names.
const signersMeetGate = (policy) => signerGap(tierOf(policy.taxonomy, policy.project.tier), policy.signers, { keys: false, requirements: false }) === null

// When the base's signers cannot meet the gate, nothing on any branch can be approved: signers added on a branch
// never count for that branch (it would let a pull request name its own approvers). The way out is one commit
// outside the gate.
function noSignersOnBase(policy, base, add) {
  const gate = tierOf(policy.taxonomy, policy.project.tier).gates.approval
  const roles = gate.roles.join(' and ')
  const key = tierOf(policy.taxonomy, policy.project.tier).enforcement.signature_method === 'ssh' ? ' --ssh-key <path to .pub>' : ''
  add('error', 'no-signers-on-base', FILES.signers, `the signers on ${base} cannot meet the approval gate of tier ${policy.project.tier} (${roles}${gate.distinct && gate.roles.length > 1 ? ', held by different people' : ''}), so no change on this branch can be approved. Signers added on a branch never count for that branch. The way out: the repository admin commits the missing signers to ${FILES.signers} directly on the default branch, once, past the ruleset: the one step outside the gate. They register at their own terminal with ./franken signer add --name "<full name>" --email <git email> --role ${gate.roles[0]}${key}. Then merge ${base} into this branch and run the check again.`)
}

// Extra checks live in tools/franken/checks/*.mjs. Each default-exports { name, kind, run(ctx, options) -> problems[] }.
// They are loaded only from the running engine's own folder, never from the tree being checked (FRANKEN_ROOT),
// so a pull request cannot add a check that runs in the gate. They are of two kinds (`kind`):
//   - 'engine': they test a tree against its own engine (every command named exists, generated files match their
//     generator: docs-commands, agents-sync, workflows-sync). When the tree carries a different engine, as a pull
//     request that edits tools/franken does under the base branch's engine in CI, they are skipped with a warning;
//     the tests workflow runs them with the tree's own engine. A check that names no kind is of this kind.
//   - 'data': they check the tree's data against the rules (references, guardrails). They always run, from the
//     running engine, so the gate's base engine still judges them when a pull request edits the engine.
const DATA_KIND = 'data'
async function extensionChecks(ctx, options, add) {
  const dir = path.join(ENGINE_DIR, 'checks')
  if (!fs.existsSync(dir)) return []
  const otherEngine = projectEngine(ctx.root) === 'differs'
  const names = []
  const skipped = []
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.mjs')).sort()) {
    try {
      const check = (await import(pathToFileURL(path.join(dir, file)).href)).default
      if (otherEngine && check.kind !== DATA_KIND) {
        skipped.push(check.name)
        continue
      }
      names.push(check.name)
      for (const problem of (await check.run(ctx, options)) ?? []) add(problem.level ?? 'error', problem.code ?? check.name, problem.where ?? check.name, problem.message)
    } catch (error) {
      add('error', 'check-crashed', file, `the check itself failed: ${error.message}`)
    }
  }
  if (skipped.length) add('warn', 'extensions-skipped', PROJECT_ENGINE, `this tree carries a different engine from the one running (${ENGINE_DIR}), so the running engine's checks that compare a tree with its own engine (${skipped.join(', ')}) were not run against it. They belong to the tree's own engine: run ./franken check with it (CI's tests workflow does). The data checks (${names.join(', ') || 'none'}), coverage, append-only history and the records were checked as usual.`)
  return names
}

export async function checkAll(ctx, { base: asked = null, require = 'open', working = true } = {}) {
  const policyProblems = []
  const inGit = isGitRepo(ctx.root)
  // --base origin/main means the fetched branch even when a local branch shares the name (remoteFirst).
  const base = asked && inGit ? remoteFirst(ctx.root, asked) : asked
  // Before the first commit there is nothing committed to compare or check: one problem says so. A base that does
  // not resolve gets one problem too, instead of a git error from every step that would read it.
  let stage = !inGit ? 'no-git' : !hasCommits(ctx.root) && (base || !working) ? 'no-baseline' : base && !isCommit(ctx.root, base) ? 'bad-base' : 'ok'
  const policy = stage === 'ok' && base ? basePolicy(ctx.root, base, (level, code, where, message) => policyProblems.push({ level, code, where, message: `${where}: ${message}` })) : null
  if (stage === 'ok' && base && !policy) stage = 'no-policy'
  const result = verifyAll(ctx, { policy })
  const problems = [...result.problems, ...policyProblems]
  const add = (level, code, where, message) => problems.push({ level, code, where, message: `${where}: ${message}` })
  let covered = { changed: [], governed: [] }
  if (stage === 'no-git') add('warn', 'no-git', 'git', 'not a git repository, so coverage and append-only history were not checked')
  else if (stage === 'no-baseline') {
    const what = base ? `there is nothing to compare with ${base}` : 'there is nothing committed to check (--no-working looks only at commits)'
    add('error', 'no-baseline', 'git', `this repository has no commit yet, so ${what}. Commit the baseline first (git add -A && git commit -m "Baseline"), then run ./franken check again.`)
  } else if (stage === 'bad-base') add('error', 'bad-base', base, `"${base}" is not a branch, tag or commit here.${localNamesake(ctx.root, base)} Check the name (git branch -a lists them); in CI, fetch the base branch with full history (fetch-depth: 0).`)
  else if (stage === 'no-policy') add('error', 'bad-base', base, `neither ${base} nor this branch has a readable ${FILES.project} and ${FILES.taxonomy}, so there are no rules to check against.`)
  else {
    if (base) appendOnly(ctx.root, base, add)
    covered = coverage(ctx, { base, require, working, policy }, add)
    if (policy && require === 'approved' && covered.governed.length && !signersMeetGate(policy)) noSignersOnBase(policy, base, add)
  }
  const extensions = await extensionChecks(ctx, { base, require, working }, add)
  return { ok: !problems.some((problem) => problem.level === 'error'), problems, streams: result.streams, changed: covered.changed, governed: covered.governed, extensions, base, require }
}
