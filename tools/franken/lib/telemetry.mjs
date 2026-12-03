// Telemetry: how much each agent worked. Hooks write raw rows locally (.franken/, never committed);
// a rollup turns them into one line per day, agent and change in qms/telemetry/, which is committed.
// Telemetry is not part of the hash-chained record: it measures effort, it does not prove anything.
import fs from 'node:fs'
import path from 'node:path'
import { gitConfig } from './actor.mjs'
import { DIRS, at } from './paths.mjs'
import { slug } from './util.mjs'

export const USAGE_VERSION = 1
export const UNITS = ['tokens_in', 'tokens_out', 'tool_calls', 'duration_ms', 'runs']
const RAW_FILE = 'raw.jsonl'
const CURSOR_FILE = 'cursor.json'
const DATE_LENGTH = 10 // YYYY-MM-DD
const MONTH_LENGTH = 7 // YYYY-MM

const rawPath = (root) => at(root, DIRS.localTelemetry, RAW_FILE)
const cursorPath = (root) => at(root, DIRS.localTelemetry, CURSOR_FILE)
const monthFile = (root, date) => at(root, DIRS.telemetry, `usage-${date.slice(0, MONTH_LENGTH)}.jsonl`)

const number = (value) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.round(Number(value)) : 0)

function normalize(row) {
  const date = String(row.date ?? row.ts ?? '').slice(0, DATE_LENGTH)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const out = { date, agent: slug(row.agent) || 'unattributed', cr: /^CR-\d{4,}$/.test(row.cr ?? '') ? row.cr : null, source: row.source ?? 'manual' }
  for (const unit of UNITS) out[unit] = number(row[unit])
  if (!out.runs) out.runs = 1
  return out
}

function readLines(file) {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return [] // a torn line from a crashed hook is skipped, never fatal
      }
    })
}

// Called by hooks. Must never throw into the caller's session.
export function appendRawUsage(root, row) {
  fs.mkdirSync(at(root, DIRS.localTelemetry), { recursive: true })
  fs.appendFileSync(rawPath(root), `${JSON.stringify({ v: USAGE_VERSION, ts: new Date().toISOString(), ...row })}\n`)
}

function aggregate(rows) {
  const groups = new Map()
  for (const row of rows.map(normalize).filter(Boolean)) {
    const key = [row.date, row.agent, row.cr ?? '', row.source].join('|')
    const group = groups.get(key) ?? { ...row, ...Object.fromEntries(UNITS.map((unit) => [unit, 0])) }
    for (const unit of UNITS) group[unit] += row[unit]
    groups.set(key, group)
  }
  return [...groups.values()].sort((a, b) => (a.date + a.agent).localeCompare(b.date + b.agent))
}

function appendCommitted(root, rows, contributor) {
  fs.mkdirSync(at(root, DIRS.telemetry), { recursive: true })
  for (const row of rows) fs.appendFileSync(monthFile(root, row.date), `${JSON.stringify({ v: USAGE_VERSION, ...row, contributor })}\n`)
}

// Add usage straight to the committed files (the demo and manual entries use this).
export function addUsage(root, rows, { contributor = 'manual' } = {}) {
  const clean = aggregate([].concat(rows))
  appendCommitted(root, clean, contributor)
  return clean.length
}

// Fold the local raw rows that have not been rolled up yet into the committed daily lines.
export function rollupUsage(root) {
  const file = rawPath(root)
  if (!fs.existsSync(file)) return { rows: 0, lines: 0 }
  const size = fs.statSync(file).size
  const cursor = fs.existsSync(cursorPath(root)) ? JSON.parse(fs.readFileSync(cursorPath(root), 'utf8')) : { offset: 0 }
  const offset = cursor.offset > size ? 0 : cursor.offset // the raw file was reset
  const fresh = fs.readFileSync(file).subarray(offset).toString('utf8')
  const rows = fresh.split('\n').filter(Boolean).flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
  const clean = aggregate(rows)
  appendCommitted(root, clean, slug(gitConfig(root, 'user.name')) || 'local')
  fs.writeFileSync(cursorPath(root), `${JSON.stringify({ offset: size })}\n`)
  return { rows: rows.length, lines: clean.length }
}

// Everything known about usage: the committed lines plus local rows not rolled up yet.
export function readUsage(root, { includeLocal = true } = {}) {
  const dir = at(root, DIRS.telemetry)
  const committed = fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((name) => /^usage-\d{4}-\d{2}\.jsonl$/.test(name))
        .sort()
        .flatMap((name) => readLines(path.join(dir, name)))
    : []
  let local = []
  if (includeLocal && fs.existsSync(rawPath(root))) {
    const cursor = fs.existsSync(cursorPath(root)) ? JSON.parse(fs.readFileSync(cursorPath(root), 'utf8')) : { offset: 0 }
    const size = fs.statSync(rawPath(root)).size
    const pending = fs.readFileSync(rawPath(root)).subarray(cursor.offset > size ? 0 : cursor.offset).toString('utf8')
    local = pending.split('\n').filter(Boolean).flatMap((line) => {
      try {
        return [JSON.parse(line)]
      } catch {
        return []
      }
    })
  }
  return [...committed, ...local].map(normalize).filter(Boolean)
}
