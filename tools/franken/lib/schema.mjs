// A small JSON-Schema subset: enough to keep records and config files honest without a dependency.
// Supported: type (one or a list), enum, pattern, minLength, maxLength, minimum, maximum, minItems,
// maxItems, items, properties, required, additionalProperties: false.

const typeOf = (value) => {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (Number.isInteger(value)) return 'integer'
  return typeof value
}

export function validate(schema, value, at = '$') {
  const errors = []
  walk(schema, value, at, errors)
  return errors
}

function walk(schema, value, at, errors) {
  if (!schema) return
  const actual = typeOf(value)
  if (schema.type) {
    const allowed = [].concat(schema.type)
    const matches = allowed.some((type) => type === actual || (type === 'number' && actual === 'integer'))
    if (!matches) {
      errors.push(`${at}: expected ${allowed.join(' or ')}, got ${actual}`)
      return
    }
  }
  if (value === null) return
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: must be one of ${schema.enum.join(', ')}`)
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.trim().length < schema.minLength) {
      errors.push(`${at}: needs at least ${schema.minLength} character${schema.minLength === 1 ? '' : 's'}`)
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength} characters`)
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: "${value}" does not match ${schema.pattern}`)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) errors.push(`${at}: must be a finite number`)
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: must be at least ${schema.minimum}`)
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: must be at most ${schema.maximum}`)
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${at}: needs at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}`)
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${at}: more than ${schema.maxItems} items`)
    if (schema.items) value.forEach((item, index) => walk(schema.items, item, `${at}[${index}]`, errors))
    return
  }
  if (actual === 'object') {
    const properties = schema.properties ?? {}
    for (const key of schema.required ?? []) if (value[key] === undefined) errors.push(`${at}.${key}: required`)
    for (const [key, sub] of Object.entries(properties)) if (value[key] !== undefined) walk(sub, value[key], `${at}.${key}`, errors)
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) if (!(key in properties)) errors.push(`${at}.${key}: unknown field`)
    }
  }
}

// Builders, so the schemas below read as a list of fields.
export const str = (minLength = 1, extra = {}) => ({ type: 'string', minLength, ...extra })
export const text = { type: 'string' }
export const oneOf = (...values) => ({ type: 'string', enum: values })
export const matching = (pattern) => ({ type: 'string', pattern })
export const nullable = (schema) => ({ ...schema, type: [].concat(schema.type, 'null') })
export const list = (items, minItems = 0) => ({ type: 'array', items, minItems })
export const int = (minimum, maximum) => ({ type: 'integer', ...(minimum === undefined ? {} : { minimum }), ...(maximum === undefined ? {} : { maximum }) })
export const bool = { type: 'boolean' }
// A strict object: every listed field is required unless named in `optional`, and nothing else is allowed.
export const record = (properties, optional = []) => ({
  type: 'object',
  properties,
  required: Object.keys(properties).filter((key) => !optional.includes(key)),
  additionalProperties: false,
})
// An open object: listed fields are checked, extra fields pass through.
export const shape = (properties, required = []) => ({ type: 'object', properties, required })
