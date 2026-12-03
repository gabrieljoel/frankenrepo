#!/usr/bin/env node
// The usage hook: on SubagentStop and Stop (wired in .claude/settings.json) it appends one raw usage row
// to .franken/telemetry/ with appendRawUsage (lib/telemetry.mjs). `./franken telemetry rollup` later folds
// the rows into the committed daily lines the control room charts.
//
// Who: a subagent's name (agent_type), or chief-of-staff for the main session (CLAUDE.md rule 3).
// How much: no hook reports token usage. The transcript JSONL carries a `usage` object on assistant lines,
// but that shape is not documented, so this is best effort: tokens when the transcript yields them, and
// always the run itself. A cursor per transcript means each turn is counted once, not again at every Stop.
// Telemetry measures effort; it proves nothing and is not part of the hash-chained record.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIRS } from '../lib/paths.mjs'
import { appendRawUsage } from '../lib/telemetry.mjs'
import { slug } from '../lib/util.mjs'
import { projectRoot, realpath, runHook } from './common.mjs'

export const MAIN_AGENT = 'chief-of-staff'
const CURSOR_DIR = 'hook-cursors'
const MIB = 1024 * 1024
// A first read of a long transcript (a resumed session) takes only its tail, so the hook stays fast.
const MAX_READ_BYTES = 32 * MIB
const CHANGE_ID = /\bCR-\d{4,}\b/g
const FRANKEN_CALL = /(^|[^\w.-])(\.\/)?(franken|tools\/franken\/cli\.mjs)\s/

const cursorFile = (root, transcript) => path.join(root, DIRS.localTelemetry, CURSOR_DIR, `${crypto.createHash('sha256').update(transcript).digest('hex').slice(0, 32)}.json`)

function readCursor(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).offset ?? 0
  } catch {
    return 0
  }
}

// Sum what the transcript lines since the cursor say about usage. Each assistant message may be split over
// several lines that repeat its usage, so usage is taken once per message id (the largest value seen).
export function summarizeTranscript(text, { skipSidechain = false } = {}) {
  const byMessage = new Map()
  let toolCalls = 0
  let first = null
  let last = null
  let model = null
  const changes = new Set()
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue // a line still being written, or not JSON at all
    }
    if (!entry || typeof entry !== 'object') continue
    if (skipSidechain && entry.isSidechain === true) continue
    const stamp = Date.parse(entry.timestamp ?? '')
    if (Number.isFinite(stamp)) {
      first = first === null ? stamp : Math.min(first, stamp)
      last = last === null ? stamp : Math.max(last, stamp)
    }
    const message = entry.message
    if (entry.type !== 'assistant' || !message || typeof message !== 'object') continue
    if (typeof message.model === 'string') model = message.model
    for (const block of Array.isArray(message.content) ? message.content : []) {
      if (block?.type !== 'tool_use') continue
      toolCalls += 1
      const command = block.input?.command
      if (typeof command === 'string' && FRANKEN_CALL.test(command)) for (const id of command.match(CHANGE_ID) ?? []) changes.add(id)
    }
    const usage = message.usage
    if (!usage || typeof usage !== 'object') continue
    const key = message.id ?? entry.uuid ?? `line-${byMessage.size}`
    const seen = byMessage.get(key) ?? { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 }
    const count = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)
    byMessage.set(key, {
      in: Math.max(seen.in, count(usage.input_tokens)),
      out: Math.max(seen.out, count(usage.output_tokens)),
      cacheRead: Math.max(seen.cacheRead, count(usage.cache_read_input_tokens)),
      cacheWrite: Math.max(seen.cacheWrite, count(usage.cache_creation_input_tokens)),
    })
  }
  const totals = [...byMessage.values()].reduce((sum, item) => ({ in: sum.in + item.in, out: sum.out + item.out, cacheRead: sum.cacheRead + item.cacheRead, cacheWrite: sum.cacheWrite + item.cacheWrite }), { in: 0, out: 0, cacheRead: 0, cacheWrite: 0 })
  return {
    messages: byMessage.size,
    // tokens_in counts every input token the model read, cached or not; the split is kept beside it.
    tokens_in: totals.in + totals.cacheRead + totals.cacheWrite,
    tokens_out: totals.out,
    cache_read_tokens: totals.cacheRead,
    cache_write_tokens: totals.cacheWrite,
    tool_calls: toolCalls,
    duration_ms: first !== null && last !== null ? last - first : 0,
    model,
    // Credited to a change only when the run touched exactly one through the CLI.
    cr: changes.size === 1 ? [...changes][0] : null,
  }
}

// Read the transcript from the cursor on, and move the cursor to the end of what was read.
function readSinceCursor(root, transcript) {
  const file = cursorFile(root, transcript)
  const size = fs.statSync(transcript).size
  let offset = readCursor(file)
  if (offset > size) offset = 0 // the transcript was replaced
  const truncated = size - offset > MAX_READ_BYTES
  if (truncated) offset = size - MAX_READ_BYTES
  const length = size - offset
  const buffer = Buffer.alloc(length)
  const fd = fs.openSync(transcript, 'r')
  try {
    fs.readSync(fd, buffer, 0, length, offset)
  } finally {
    fs.closeSync(fd)
  }
  // Stop at the last complete line, so a line being written now is read whole next time.
  const end = buffer.lastIndexOf(0x0a) + 1
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify({ transcript, offset: offset + end })}\n`)
  const text = buffer.subarray(0, end).toString('utf8')
  return truncated ? text.slice(text.indexOf('\n') + 1) : text // drop the line the tail cut in half
}

export function usageRow(input, root) {
  const subagent = input.hook_event_name === 'SubagentStop'
  const agent = subagent ? slug(input.agent_type) || 'unattributed' : MAIN_AGENT
  const transcript = subagent ? (input.agent_transcript_path ?? input.transcript_path) : input.transcript_path
  const row = {
    agent,
    session: typeof input.session_id === 'string' ? input.session_id : null,
    ...(subagent && input.agent_id ? { agent_id: String(input.agent_id) } : {}),
    source: subagent ? 'hook:subagent-stop' : 'hook:stop',
    runs: 1,
    tokens: 'unavailable',
  }
  if (typeof transcript !== 'string' || !transcript || !fs.existsSync(transcript)) return row
  try {
    const summary = summarizeTranscript(readSinceCursor(root, transcript), { skipSidechain: !subagent })
    if (!summary.messages) return { ...row, tool_calls: summary.tool_calls, duration_ms: summary.duration_ms, ...(summary.cr ? { cr: summary.cr } : {}) }
    return {
      ...row,
      tokens: 'transcript',
      tokens_in: summary.tokens_in,
      tokens_out: summary.tokens_out,
      cache_read_tokens: summary.cache_read_tokens,
      cache_write_tokens: summary.cache_write_tokens,
      tool_calls: summary.tool_calls,
      duration_ms: summary.duration_ms,
      ...(summary.model ? { model: summary.model } : {}),
      ...(summary.cr ? { cr: summary.cr } : {}),
    }
  } catch {
    return row // an unreadable transcript still counts as a run
  }
}

export function recordUsage(input, env = process.env) {
  if (!input || !['SubagentStop', 'Stop'].includes(input.hook_event_name)) return null
  const root = projectRoot(input, env)
  if (!root) return null
  const row = usageRow(input, root)
  appendRawUsage(root, row)
  return row
}

const invokedDirectly = process.argv[1] && realpath(process.argv[1]) === realpath(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  runHook('usage', (input) => {
    recordUsage(input)
  })
}
