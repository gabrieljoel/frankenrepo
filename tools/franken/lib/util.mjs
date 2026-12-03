// Small helpers shared by the engine. No dependencies: the engine must run on a bare Node install.
import fs from 'node:fs'
import path from 'node:path'

export class FrankenError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'FrankenError'
    this.code = code
    this.details = details
  }
}

export const fail = (code, message, details) => {
  throw new FrankenError(code, message, details)
}

export const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') fail('missing-file', `Missing file: ${file}`)
    fail('invalid-json', `${file} is not valid JSON: ${error.message}`)
  }
}

export const readJsonIf = (file, fallback = null) => (fs.existsSync(file) ? readJson(file) : fallback)

// Write through a temp file so a crash never leaves half a JSON file behind.
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`)
  fs.renameSync(tmp, file)
}

export const ID_DIGITS = 4
export const pad = (n, width = ID_DIGITS) => String(n).padStart(width, '0')
export const toPosix = (p) => p.split(path.sep).join('/')
export const uniq = (list) => [...new Set(list)]
export const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v])
export const sum = (list) => list.reduce((a, b) => a + b, 0)

export function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

// "Gabriel J. Pérez" -> "gabriel-j-perez": ids stay ASCII so they survive every filesystem and shell.
export function slug(text) {
  return String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

// Names compare without case, accents or extra spaces, so a typed signature is not lost to a missing accent.
export const sameName = (a, b) => slug(a) !== '' && slug(a) === slug(b)

const MS_PER_DAY = 86_400_000
const DAYS_PER_WEEK = 7
const ISO_THURSDAY = 4

// ISO 8601 week: weeks start on Monday and week 1 holds the year's first Thursday.
export function isoWeek(dateLike) {
  const d = new Date(dateLike)
  const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
  const weekday = day.getUTCDay() || DAYS_PER_WEEK
  const monday = new Date(day.getTime() - (weekday - 1) * MS_PER_DAY)
  const thursday = new Date(monday.getTime() + (ISO_THURSDAY - 1) * MS_PER_DAY)
  const yearStart = Date.UTC(thursday.getUTCFullYear(), 0, 1)
  const week = Math.floor((thursday.getTime() - yearStart) / MS_PER_DAY / DAYS_PER_WEEK) + 1
  return { key: `${thursday.getUTCFullYear()}-W${pad(week, 2)}`, start: monday.toISOString().slice(0, 10) }
}

export const median = (values) => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export const round = (value, digits = 1) => {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}
