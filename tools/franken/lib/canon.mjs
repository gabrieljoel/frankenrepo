// Canonical JSON and hashing. Every hash in the records is sha256 over this one serialization,
// so the same value always produces the same hash whatever order its keys were written in.
import { createHash } from 'node:crypto'

export function canonical(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('canonical(): non-finite number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item === undefined ? null : item)).join(',')}]`
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
}

export const sha256 = (data) => createHash('sha256').update(data).digest('hex')

export const hashOf = (value) => sha256(canonical(value))

// An event's hash covers every field except the hash itself.
export function eventHash(event) {
  const { hash: _omitted, ...rest } = event
  return hashOf(rest)
}

export const SHORT_HASH = 12
export const short = (hash) => (hash ? hash.slice(0, SHORT_HASH) : '')
