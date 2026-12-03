// Command-line parsing. Each command declares its options; unknown options are an error, never ignored.
import fs from 'node:fs'
import { fail } from './util.mjs'

// Options every command accepts.
export const GLOBAL_OPTIONS = {
  actor: { type: 'string', help: 'who is acting: agent:<id> (or set FRANKEN_ACTOR)' },
  model: { type: 'string', help: 'the model behind an agent actor (or set FRANKEN_MODEL)' },
  json: { type: 'boolean', help: 'print machine-readable JSON' },
  data: { type: 'string', help: 'options as one JSON object' },
  'data-file': { type: 'string', help: 'options as a JSON file' },
}

// Option names use dashes on the command line and underscores in code: --data-file -> data_file.
export const keyOf = (name) => name.replace(/-/g, '_')

export function parseArgs(argv, spec = {}) {
  const options = { ...GLOBAL_OPTIONS, ...(spec.options ?? {}) }
  const out = {}
  const positionals = []
  let rest = null
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--') {
      rest = argv.slice(i + 1)
      break
    }
    if (!token.startsWith('--') || token === '--') {
      positionals.push(token)
      continue
    }
    const [rawName, inline] = token.includes('=') ? [token.slice(2, token.indexOf('=')), token.slice(token.indexOf('=') + 1)] : [token.slice(2), undefined]
    const negated = rawName.startsWith('no-') && options[rawName.slice(3)]?.type === 'boolean'
    const name = negated ? rawName.slice(3) : rawName
    const option = options[name]
    if (!option) fail('usage', `Unknown option --${rawName}.${spec.usage ? ` Usage: ${spec.usage}` : ''}`)
    const key = keyOf(name)
    if (option.type === 'boolean') {
      out[key] = inline === undefined ? !negated : inline !== 'false'
      continue
    }
    const value = inline ?? argv[(i += 1)]
    if (value === undefined) fail('usage', `Option --${name} needs a value.`)
    if (option.type === 'number') {
      if (!Number.isFinite(Number(value))) fail('usage', `Option --${name} needs a number, got "${value}".`)
      out[key] = Number(value)
    } else if (option.type === 'list') {
      const values = option.split ? value.split(',').map((item) => item.trim()).filter(Boolean) : [value]
      out[key] = [...(out[key] ?? []), ...values]
    } else out[key] = value
  }
  // --data / --data-file give every option as JSON; explicit flags win over them.
  const readObject = (label, read) => {
    let value
    try {
      value = JSON.parse(read())
    } catch (error) {
      fail('usage', `${label} is not valid JSON: ${error.message}`)
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('usage', `${label} must be a JSON object.`)
    return value
  }
  const data = {
    ...(out.data_file ? readObject(`--data-file ${out.data_file}`, () => fs.readFileSync(out.data_file, 'utf8')) : {}),
    ...(out.data ? readObject('--data', () => out.data) : {}),
  }
  const merged = { ...data, ...out }
  delete merged.data
  delete merged.data_file
  for (const [name, option] of Object.entries(spec.options ?? {})) {
    const key = keyOf(name)
    if (option.required && (merged[key] === undefined || merged[key] === '' || (Array.isArray(merged[key]) && !merged[key].length))) {
      fail('usage', `Missing --${name}.${spec.usage ? ` Usage: ${spec.usage}` : ''}`)
    }
  }
  return { opts: merged, positionals, rest }
}

// "severity=4; probability=2; hazard=Wrong dose shown" -> { severity: 4, probability: 2, hazard: "Wrong dose shown" }
export function parsePairs(textValue, numeric = []) {
  if (textValue !== null && typeof textValue === 'object') return textValue
  const out = {}
  for (const part of String(textValue).split(';')) {
    const index = part.indexOf('=')
    if (index < 0) {
      if (part.trim()) fail('usage', `Expected key=value pairs separated by ";", got "${part.trim()}".`)
      continue
    }
    const key = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    out[key] = numeric.includes(key) ? Number(value) : value
  }
  return out
}
