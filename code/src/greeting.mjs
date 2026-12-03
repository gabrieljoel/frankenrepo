// A sample module, so a new project has one real file to change through a change record. Replace it.

const FALLBACK_NAME = 'there'

// "Hello, Ana." for a name; "Hello, there." when the name is missing or blank.
export function greeting(name) {
  const clean = String(name ?? '').trim()
  return `Hello, ${clean || FALLBACK_NAME}.`
}
