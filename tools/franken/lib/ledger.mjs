// The ledger: append-only, hash-chained event streams, one JSONL file per record.
// Each event carries the hash of the one before it, so a changed, removed or reordered line breaks the chain.
import fs from 'node:fs'
import path from 'node:path'
import { eventHash } from './canon.mjs'
import { ENVELOPE_SCHEMA, EVENT_DATA, EVENT_VERSION, STREAMS, freeTextProblem } from './events.mjs'
import { DIRS, at } from './paths.mjs'
import { validate } from './schema.mjs'
import { fail, pad, sleepMs } from './util.mjs'

const STREAM_DIR = { CR: DIRS.changes, HR: DIRS.human }
const STREAM_ID = /^(CR|HR)-(\d{4,})$/

const LOCK_RETRY_MS = 25
const LOCK_TIMEOUT_MS = 5_000
const LOCK_STALE_MS = 30_000

export function streamKind(id) {
  const match = STREAM_ID.exec(id ?? '')
  if (!match) fail('bad-id', `"${id}" is not a record id. Change records look like CR-0001, human records like HR-0001.`)
  return match[1]
}

export const streamFile = (root, id) => at(root, STREAM_DIR[streamKind(id)], `${id}.jsonl`)

export function listStreamIds(root, kind) {
  const dir = at(root, STREAM_DIR[kind])
  if (!fs.existsSync(dir)) return []
  return fs
    .readdirSync(dir)
    .map((name) => new RegExp(`^(${kind}-(\\d{4,}))\\.jsonl$`).exec(name))
    .filter(Boolean)
    .sort((a, b) => Number(a[2]) - Number(b[2]))
    .map((match) => match[1])
}

// Parse a stream's text. Problems are returned, never thrown: verify must be able to report a damaged file.
export function parseStream(textContent, id) {
  const events = []
  const problems = []
  const lines = textContent.split('\n')
  if (lines.at(-1) === '') lines.pop()
  else if (textContent.length) problems.push({ code: 'no-trailing-newline', message: `${id}: the last line is not terminated; the file may be truncated` })
  lines.forEach((line, index) => {
    try {
      events.push(JSON.parse(line))
    } catch {
      problems.push({ code: 'bad-json', message: `${id}: line ${index + 1} is not valid JSON` })
    }
  })
  return { events, problems }
}

export function readStream(root, id) {
  const file = streamFile(root, id)
  if (!fs.existsSync(file)) fail('unknown-record', `${id} does not exist (looked for ${path.relative(root, file)}).`)
  const { events, problems } = parseStream(fs.readFileSync(file, 'utf8'), id)
  if (problems.length) fail('damaged-record', `${id} is damaged: ${problems.map((p) => p.message).join('; ')}. Run ./franken verify.`)
  return events
}

// Check one stream end to end. Returns a list of problems; an empty list means the chain is intact.
export function verifyEvents(events, id) {
  const problems = []
  const add = (code, seq, message) => problems.push({ code, seq, message: `${id}#${seq}: ${message}` })
  const kind = streamKind(id)
  const rules = STREAMS[kind]
  let closedAt = null
  events.forEach((event, index) => {
    const seq = index + 1
    const envelopeErrors = validate(ENVELOPE_SCHEMA, event, 'event')
    if (envelopeErrors.length) {
      add('bad-envelope', seq, envelopeErrors.join('; '))
      return
    }
    if (event.stream !== id) add('wrong-stream', seq, `belongs to ${event.stream}`)
    if (event.seq !== seq) add('bad-seq', seq, `seq is ${event.seq}, expected ${seq}: an event was removed, added or reordered`)
    const previous = events[index - 1]
    const expectedPrev = previous ? previous.hash : null
    if (event.prev !== expectedPrev) add('broken-chain', seq, 'prev does not match the hash of the event before it')
    if (eventHash(event) !== event.hash) add('bad-hash', seq, 'content does not match its hash: the event was altered after it was written')
    if (previous && typeof previous.ts === 'string' && event.ts < previous.ts) add('clock-backwards', seq, `timestamp ${event.ts} is earlier than the event before it`)
    if (!rules.types.includes(event.type)) add('wrong-type', seq, `${event.type} does not belong in a ${kind} record`)
    if (index === 0 && event.type !== rules.opener) add('bad-opener', seq, `a ${kind} record must start with ${rules.opener}`)
    if (index > 0 && event.type === rules.opener) add('second-opener', seq, `${rules.opener} appears twice`)
    const dataErrors = validate(EVENT_DATA[event.type], event.data, 'data')
    if (dataErrors.length) add('bad-data', seq, dataErrors.join('; '))
    if (closedAt !== null && !rules.afterClose.includes(event.type)) add('after-close', seq, `${event.type} was recorded after the record closed at #${closedAt}`)
    if (event.type === 'cr.closed' && closedAt === null) closedAt = seq
  })
  if (!events.length) problems.push({ code: 'empty', seq: 0, message: `${id}: the record has no events` })
  return problems
}

// One writer at a time per stream. A lock is a directory, because mkdir is atomic on every filesystem we target.
export function withLock(root, name, fn) {
  const dir = at(root, DIRS.locks)
  fs.mkdirSync(dir, { recursive: true })
  const lock = path.join(dir, `${name}.lock`)
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now())
      if (age > LOCK_STALE_MS) {
        fs.rmSync(lock, { recursive: true, force: true })
        continue
      }
      if (Date.now() > deadline) fail('locked', `${name} is locked by another process. If nothing else is running, delete ${path.relative(root, lock)}.`)
      sleepMs(LOCK_RETRY_MS)
    }
  }
  try {
    return fn()
  } finally {
    fs.rmSync(lock, { recursive: true, force: true })
  }
}

// `label` names the record in an error. A record being created is not named by its id: it will not exist.
function buildEvent(ctx, id, events, type, data, actor, label = id) {
  const previous = events.at(-1) ?? null
  const event = {
    v: EVENT_VERSION,
    stream: id,
    seq: events.length + 1,
    ts: ctx.now().toISOString(),
    type,
    actor,
    data,
    ...(ctx.clock === 'simulated' ? { clock: 'simulated' } : {}),
    prev: previous ? previous.hash : null,
  }
  const unsafeText = freeTextProblem(type, data) // on write only: an older record that holds such text still verifies
  if (unsafeText) fail('usage', `${label}: cannot record ${type}. ${unsafeText}`)
  if (previous && event.ts < previous.ts) fail('clock-backwards', `${id}: the clock (${event.ts}) is behind the last event (${previous.ts}). Records must be written in time order.`)
  event.hash = eventHash(event)
  const kind = streamKind(id)
  const errors = [...validate(ENVELOPE_SCHEMA, event, 'event'), ...validate(EVENT_DATA[type], data, 'data')]
  if (!STREAMS[kind].types.includes(type)) errors.push(`${type} does not belong in a ${kind} record`)
  if (errors.length) fail('invalid-event', `${label}: cannot record ${type}: ${errors.join('; ')}`)
  return event
}

// Append one event. `data` may be a function of the events already in the record: it runs inside the lock,
// so ids numbered from the record (R1, E2, V3) stay unique when several writers work on one record.
// `expectHead` makes the write conditional: it fails when the record moved since the caller read it.
export function appendEvent(ctx, id, type, data, actor, { expectHead } = {}) {
  return withLock(ctx.root, id, () => {
    const events = readStream(ctx.root, id)
    const head = events.at(-1)?.hash ?? null
    if (expectHead !== undefined && expectHead !== head) fail('record-moved', `${id} changed while this was being prepared. Look at it again, then retry.`)
    const rules = STREAMS[streamKind(id)]
    const closed = events.some((event) => event.type === 'cr.closed')
    if (closed && !rules.afterClose.includes(type)) fail('closed', `${id} is closed. Only deviations and notes can be added to a closed record; open a new change that corrects it.`)
    const event = buildEvent(ctx, id, events, type, typeof data === 'function' ? data(events) : data, actor)
    fs.appendFileSync(streamFile(ctx.root, id), `${JSON.stringify(event)}\n`)
    return event
  })
}

export const countOf = (events, type) => events.filter((event) => event.type === type).length

// Create a new stream with the next free number. The file is created exclusively, so two writers cannot share an id.
// `above` is a number already taken elsewhere (another branch, lib/ids.mjs): the new id is higher than it too.
export function createStream(ctx, kind, data, actor, { above = 0 } = {}) {
  const dir = at(ctx.root, STREAM_DIR[kind])
  fs.mkdirSync(dir, { recursive: true })
  return withLock(ctx.root, `new-${kind}`, () => {
    const ids = listStreamIds(ctx.root, kind)
    let next = Math.max(ids.length ? Number(STREAM_ID.exec(ids.at(-1))[2]) : 0, above) + 1
    for (;;) {
      const id = `${kind}-${pad(next)}`
      const event = buildEvent(ctx, id, [], STREAMS[kind].opener, data, actor, `Nothing was created (new ${kind} record)`)
      try {
        fs.writeFileSync(streamFile(ctx.root, id), `${JSON.stringify(event)}\n`, { flag: 'wx' })
        return { id, event }
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        next += 1
      }
    }
  })
}
