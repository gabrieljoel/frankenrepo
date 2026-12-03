// What a scope entry may be: one rule, checked wherever a scope is recorded (open --scope, scope --add) and read by
// the rules that compare two scopes (lib/manifest.mjs globsIntersect, lib/signoff.mjs cover), so the matcher and those
// rules always read the same entry the same way.
//
// An entry is a path from the repo root: names joined by single "/". A name may hold the wildcards "*" (any run of
// characters inside one folder) and "?" (one character), or be "**" on its own (any number of folders). A path with
// no wildcard also covers everything below it. One "/" at the end means the same as "/**". Nothing else: no empty
// entry, no space at either end, no leading "/" or drive letter, no empty name ("//"), no "." or ".." name, no "**"
// inside a name, no backslash, no control or bidi character.
//
// A record written before this rule may hold an entry it refuses. Such a record still verifies; the C10 rules read
// that entry conservatively: it overlaps every scope (so a rejection carries through it) and covers nothing (so it
// never stops the carrying).

// The wildcards the matcher knows (lib/manifest.mjs globToRegExp). "[" and "]" are plain characters there, so a file
// such as "app/[id].js" can be named as it is.
export const WILDCARD = /[*?]/
export const ANY_DEPTH = '**'
const DRIVE = /^[A-Za-z]:/
// C0 and C1 controls, and the Unicode bidi controls (the same set lib/text.mjs refuses in free text).
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩‎‏؜]/u

// The same entry with the faults that have one obvious repair taken out, for the "write ... instead" hint. '' when
// nothing is left.
function repaired(entry) {
  const names = entry.trim().replace(/\\/g, '/').split('/').filter((name) => name !== '' && name !== '.')
  return names.join('/')
}
const instead = (entry, why) => {
  const fixed = repaired(entry)
  return fixed && fixed !== entry && !scopeEntryProblem(fixed) ? `${why} Write "${fixed}" instead.` : `${why} Write a path from the repo root, such as "code/**" or "code/app.js" ("**" names the whole repo).`
}

// Why an entry is not a scope entry, as a sentence that says what to write instead, or null when it is one.
export function scopeEntryProblem(entry) {
  if (typeof entry !== 'string' || entry === '') return 'is empty. Write a path from the repo root, such as "code/**" or "code/app.js".'
  if (UNPRINTABLE.test(entry)) return 'holds a control or bidi character. Write the path as plain text.'
  if (entry !== entry.trim()) return instead(entry, 'has a space at its start or end, which no path from the repo root has.')
  if (entry.includes('\\')) return instead(entry, 'holds a backslash; folders are separated by "/".')
  if (entry.startsWith('/') || DRIVE.test(entry)) return instead(entry, 'is an absolute path; a scope names a path inside the repo, from its root.')
  const names = (entry.endsWith('/') ? entry.slice(0, -1) : entry).split('/')
  if (names.includes('..')) return 'has a ".." name, which leaves the repo. Name the path from the repo root.'
  if (names.includes('.')) return instead(entry, 'has a "." name, which names nothing.')
  if (names.includes('')) return instead(entry, 'has an empty name ("//").')
  const inside = names.find((name) => name.includes(ANY_DEPTH) && name !== ANY_DEPTH)
  if (inside) return `has "**" inside the name "${inside}". "**" stands alone between slashes and means any number of folders (code/**/x.js); inside one name use "*" (code/a*).`
  return null
}

export const isScopeEntry = (entry) => scopeEntryProblem(entry) === null

// A scope entry as names: the trailing "/" written out as "**", and a path with no wildcard given the "**" it implies
// (it covers everything below it). Only for an entry isScopeEntry accepts.
export function scopeNames(entry) {
  const names = entry.endsWith('/') ? [...entry.slice(0, -1).split('/'), ANY_DEPTH] : entry.split('/')
  return WILDCARD.test(entry) ? names : [...names, ANY_DEPTH]
}
