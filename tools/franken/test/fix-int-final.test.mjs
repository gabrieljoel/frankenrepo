// Regression tests for the last two gaps round 7's checker found in the scope rules (lib/manifest.mjs):
// the overlap rule trimmed a single name that the matcher never trims, and "**" did not match a name holding a line
// break. Each test fails on the code before this fix.
import test from 'node:test'
import assert from 'node:assert/strict'
import { globsIntersect, matchesAny } from '../lib/manifest.mjs'

// The alphabet of the exhaustive check: a letter, two kinds of space (U+0020 and U+00A0, both removed by trim()), and
// the two in-name wildcards. Names up to three characters, placed inside one folder as "d/<name>/f".
const ALPHABET = ['a', ' ', ' ', '*', '?']
const MAX_NAME = 3

function namesUpTo(length) {
  const names = []
  const grow = (prefix) => {
    if (prefix.length) names.push(prefix)
    if (prefix.length === length) return
    for (const char of ALPHABET) grow(prefix + char)
  }
  grow('')
  return names
}

test('a name that starts or ends with a space meets its wildcard twin, as the matcher says', () => {
  assert.equal(globsIntersect('code/x /a.js', 'code/*x /a.js'), true)
  assert.equal(globsIntersect('code/my dir /**', 'code/*dir /**'), true)
  assert.equal(matchesAny(['code/*x /a.js'], 'code/x /a.js'), true, 'the matcher itself matches the shared file')
  assert.equal(globsIntersect('code/*.js', 'code/*.css'), false, 'unrelated names still stay apart')
  assert.equal(globsIntersect('code/**', 'docs/**'), false, 'unrelated folders still stay apart')
})

test('the overlap rule is sound against the matcher for names with spaces (exhaustive over a small alphabet)', () => {
  const names = namesUpTo(MAX_NAME)
  const literals = names.filter((name) => !name.includes('*') && !name.includes('?'))
  const entries = names.map((name) => `d/${name}/f`).filter((entry) => entry === entry.trim())
  const paths = literals.map((name) => `d/${name}/f`)
  const unsound = []
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i; j < entries.length; j += 1) {
      const shared = paths.find((path) => matchesAny([entries[i]], path) && matchesAny([entries[j]], path))
      if (shared && !globsIntersect(entries[i], entries[j])) unsound.push([entries[i], entries[j], shared])
    }
  }
  assert.deepEqual(unsound.slice(0, 3), [], `${unsound.length} pairs share a path but are called apart`)
})

test('"**" matches a name that holds a line break, as "*" does', () => {
  assert.equal(matchesAny(['code/*'], 'code/a\nb'), true)
  assert.equal(matchesAny(['code/**'], 'code/a\nb'), true)
  assert.equal(matchesAny(['**'], 'a\nb'), true)
  assert.equal(matchesAny(['code/**'], 'code/a\rb/c'), true)
})
