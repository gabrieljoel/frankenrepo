// Renumber: give a change that never reached the base branch the next free id. Two branches that each opened a
// change before either was merged can give both the same id; check --base reports it and names this command.
//
// This is the one case where the engine rewrites a record, and it is allowed only because the record never reached
// the base: nobody downstream has relied on it. The record is written again under the new id with every event in
// the same order (its stream, sequence numbers, local ids such as CR-0001.R1, evidence paths and hash chain follow
// the new id), its evidence files move with it, and a note at the end records the old id and what was dropped.
//
// Signatures cannot move: each one covers the record head and the id it was made under. So approvals and
// requirements approvals made under the old id are dropped, listed in the note, and must be made again; status
// says so. A release that rested on them is dropped too, so the change can be signed and closed again.
// A human rejection is never dropped: renumbering would erase it. A change that holds one is refused.
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { RENUMBER_NOTE } from './attention.mjs'
import { BASE_CANDIDATES, defaultBranch, fullRefName, localNamesake, refResolves, remoteFirst } from './base-branch.mjs'
import { eventHash, short } from './canon.mjs'
import { nextChangeId } from './ids.mjs'
import { appendEvent, listStreamIds, parseStream, readStream, streamFile, verifyEvents, withLock } from './ledger.mjs'
import { DIRS, at } from './paths.mjs'
import { fail } from './util.mjs'

const CHANGE_ID = /^CR-\d{4,}$/
const LOCAL_ID_TYPES = ['requirement.added', 'requirement.retired', 'evidence.added', 'review.recorded', 'deviation.recorded']

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  return { ok: result.status === 0, out: result.stdout ?? '' }
}

const resolves = refResolves

// The base to compare with, as { ref, name }: the one asked for, when it is the default branch or a remote-tracking
// branch, or the default branch the engine finds (lib/base-branch.mjs). `ref` is the full ref git is handed, so a
// local branch merely named like a remote-tracking one is never read in its place.
export function resolveBase(root, base) {
  if (!git(root, ['rev-parse', '--is-inside-work-tree']).ok) fail('no-git', 'Renumbering compares the change with the base branch, and this is not a git repository.')
  const found = defaultBranch(root)
  if (base) {
    if (!resolves(root, base)) fail('bad-base', `"${base}" is not a branch, tag or commit here.${localNamesake(root, base)} Check the name (git branch -a lists them).`)
    // Renumbering drops signatures on the word of the base, so the base is one a pull request really merges into:
    // the default branch the engine finds, or a branch fetched from a remote. A local branch anyone can make is not.
    // The default branch's own name means it, even when a tag or another ref shares the name.
    if (found && (base === found.name || base === found.ref)) return found
    // A name that a remote-tracking branch holds means that branch (lib/base-branch.mjs remoteFirst).
    const asked = remoteFirst(root, base)
    // remoteFirst hands on a remote-tracking symbolic ref that points outside refs/remotes/ by its full name, and
    // refResolves refuses that (lib/base-branch.mjs).
    if (asked !== base && !resolves(root, asked)) fail('bad-base', `"${base}" is not a remote-tracking branch here.${localNamesake(root, asked)} ${BASE_ACCEPTS}`)
    const full = asked.startsWith('refs/') ? asked : fullRefName(root, base)
    if (full.startsWith('refs/remotes/') || (found && full === found.ref)) return { ref: full, name: base }
    const what = full.startsWith('refs/heads/') ? `the local branch ${full}` : full.startsWith('refs/tags/') ? `the tag ${full}` : full ? full : 'a commit, not a branch'
    fail('bad-base', `"${base}" is ${what}. It is neither the default branch${found ? ` (${found.name})` : ''} nor a remote-tracking branch, so it cannot decide a collision. ${BASE_ACCEPTS}`)
  }
  if (!found) fail('bad-base', `No base branch found (tried ${BASE_CANDIDATES.join(', ')} and git config init.defaultBranch). Fetch the remote (git fetch origin) or name a remote-tracking branch: --base origin/<branch>.`)
  return found
}
const defaultName = (root) => {
  const found = defaultBranch(root)
  return found ? ` (${found.name})` : ''
}
// What --base accepts, for the messages that send someone to it.
const BASE_ACCEPTS = 'Leave out --base to compare with the default branch, or name a remote-tracking branch such as origin/main (git branch -r lists them).'

const firstLine = (text) => text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n'))

// "CR-0001.R2" under CR-0001 becomes "CR-0007.R2" under CR-0007; anything else is left alone.
const moveId = (value, from, to) => (typeof value === 'string' && value.startsWith(`${from}.`) ? `${to}${value.slice(from.length)}` : value)

function rewriteData(event, from, to) {
  const data = structuredClone(event.data)
  if (LOCAL_ID_TYPES.includes(event.type)) data.id = moveId(data.id, from, to)
  if (event.type === 'evidence.added') {
    data.covers = data.covers.map((id) => moveId(id, from, to))
    const prefix = `${DIRS.evidence}/${from}/`
    if (data.artifact?.path?.startsWith(prefix)) data.artifact.path = `${DIRS.evidence}/${to}/${data.artifact.path.slice(prefix.length)}`
  }
  return data
}

// The events of the record under its new id, with the hash chain rebuilt. Returns what was dropped as well.
function rewrite(events, from, to) {
  const signatures = events.filter((event) => event.type === 'signature')
  const close = events.find((event) => event.type === 'cr.closed')
  const dropClose = Boolean(signatures.length && close?.data.outcome === 'released')
  const kept = events.filter((event) => event.type !== 'signature' && !(dropClose && event === close))
  const out = []
  for (const event of kept) {
    const { hash: _old, ...rest } = event
    const next = { ...rest, stream: to, seq: out.length + 1, data: rewriteData(event, from, to), prev: out.at(-1)?.hash ?? null }
    next.hash = eventHash(next)
    out.push(next)
  }
  return { events: out, signatures, droppedClose: dropClose ? close : null }
}

function noteText({ from, base, signatures, droppedClose, head }) {
  const count = signatures.length
  const parts = [`Renumbered from ${from}; ${count} signature(s) made under ${from} no longer count${count ? ' and must be made again' : ''}.`]
  parts.push(`${base} holds another ${from}.`)
  if (count) parts.push(`Dropped: ${signatures.map((event) => `${event.data.id.split('.').at(-1)} by ${event.data.name} (${event.data.meaning} as ${event.data.role}, ${event.ts.slice(0, 16).replace('T', ' ')})`).join('; ')}.`)
  if (droppedClose) parts.push(`Its release (#${droppedClose.seq}) rested on those signatures and was dropped too: sign and close it again.`)
  parts.push(`The record under ${from} ended at head ${short(head)}.`)
  return parts.join(' ')
}

// Other changes here that name the old id (corrects, or a deviation's corrective change): after the renumber that
// id belongs to the change on the base, so they point at a different change. Reported, never rewritten.
function referencesTo(root, from) {
  const found = []
  for (const id of listStreamIds(root, 'CR')) {
    if (id === from) continue
    const { events } = parseStream(fs.readFileSync(streamFile(root, id), 'utf8'), id)
    if (events.some((event) => (event.type === 'cr.opened' && event.data.corrects === from) || (event.type === 'deviation.recorded' && event.data.corrective === from))) found.push(id)
  }
  return found
}

export function renumberChange(ctx, from, { base } = {}) {
  const root = ctx.root
  if (!CHANGE_ID.test(String(from ?? ''))) fail('bad-id', `"${from}" is not a change record id. Change records look like CR-0001; ./franken list shows them.`)
  const file = streamFile(root, from)
  if (!fs.existsSync(file)) fail('unknown-record', `${from} does not exist here. ./franken list shows the changes there are.`)
  const { ref, name } = resolveBase(root, base)
  const text = fs.readFileSync(file, 'utf8')
  const events = readStream(root, from)
  const damage = verifyEvents(events, from)
  if (damage.length) fail('damaged-record', `${from} is damaged and is not renumbered: ${damage.map((problem) => problem.message).join('; ')}. Run ./franken verify.`)

  const onBase = git(root, ['show', `${ref}:${DIRS.changes}/${from}.jsonl`])
  if (onBase.ok && firstLine(onBase.out) === firstLine(text)) {
    fail('on-base', `${name} already holds ${from} unchanged: the same change, opened by the same first event. A record that reached the base is never renumbered. If another branch collides with it, renumber the change on that branch.`)
  }
  // Only a real collision is renumbered (CONTRACT C5): rewriting a record is allowed for that case alone.
  if (!onBase.ok) {
    fail('no-collision', `${name} holds no ${from}, so ${from} collides with nothing there and is not renumbered. Renumbering rewrites a record and drops its signatures, so it is done only when check --base reports an id collision. --base takes only the default branch${defaultName(root)} or a remote-tracking branch such as origin/main (git branch -r lists them).`)
  }
  // A record this branch inherited from the base reached the base, whatever it looks like now.
  const fork = git(root, ['merge-base', ref, 'HEAD'])
  if (fork.ok && git(root, ['cat-file', '-e', `${fork.out.trim()}:${DIRS.changes}/${from}.jsonl`]).ok) {
    fail('on-base', `${from} was already on ${name} when this branch started from it (at ${fork.out.trim().slice(0, 12)}). A record that reached the base is never renumbered.`)
  }
  const rejection = events.find((event) => event.type === 'signature' && event.data.meaning === 'rejection')
  if (rejection) {
    fail('rejected', `${from} holds a human rejection (${rejection.data.id} by ${rejection.data.name}), and a renumbered record would lose it, because a signature cannot move to a new id. ${from} is not renumbered. Ask ${rejection.data.name} how to go on, and keep the record as it is.`)
  }

  return withLock(root, 'new-CR', () => {
    const to = nextChangeId(root)
    const { events: moved, signatures, droppedClose } = rewrite(events, from, to)
    const problems = verifyEvents(moved, to)
    if (problems.length) fail('renumber-failed', `${from} could not be written as ${to}: ${problems.map((problem) => problem.message).join('; ')}. Nothing was changed.`)
    const evidenceFrom = at(root, DIRS.evidence, from)
    const evidenceTo = at(root, DIRS.evidence, to)
    if (fs.existsSync(evidenceTo)) fail('exists', `${DIRS.evidence}/${to} already exists, so ${from} cannot become ${to}. Nothing was changed.`)
    fs.writeFileSync(streamFile(root, to), `${moved.map((event) => JSON.stringify(event)).join('\n')}\n`, { flag: 'wx' })
    if (fs.existsSync(evidenceFrom)) fs.renameSync(evidenceFrom, evidenceTo)
    fs.rmSync(file)
    const note = noteText({ from, base: name, signatures, droppedClose, head: events.at(-1).hash })
    if (!RENUMBER_NOTE.test(note)) throw new Error('the renumber note no longer starts with the words status reads')
    appendEvent(ctx, to, 'note', { text: note }, ctx.actor)
    return { from, to, base: name, collides: true, dropped: signatures.map((event) => event.data.id), droppedClose: Boolean(droppedClose), references: referencesTo(root, from) }
  })
}
