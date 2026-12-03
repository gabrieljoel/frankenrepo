// Scope and manifest. A change names the paths it covers (its scope); the manifest is one hash over
// the content of every file in that scope. Evidence, reviews and signatures record the manifest they saw,
// so anything that changes a file afterwards makes them visibly out of date.
// Inside a git repository the manifest holds only the files git tracks or would track (tracked, or untracked and
// not ignored), so a fresh clone, which is what CI checks, hashes to the same manifest as the working copy that
// was signed. A git-ignored build output or .env in scope is left out. A submodule entry (a gitlink) is hashed by
// the commit it points to. Outside a git repository every file in scope on disk is hashed, as before.
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { hashOf, sha256 } from './canon.mjs'
import { toPosix, uniq } from './util.mjs'
import { ANY_DEPTH, isScopeEntry, scopeNames, WILDCARD } from './scope-syntax.mjs'

// Never part of a manifest: version control, dependencies, local state, and the records themselves
// (the records are protected by their hash chain, and they change every time something is recorded).
export const ALWAYS_EXCLUDED = [
  '.git/**',
  'node_modules/**',
  '.franken/**',
  '.vault-meta/**',
  '.trash/**',
  'qms/change-control/**',
  'qms/human-record/**',
  'qms/telemetry/**',
  'qms/dashboard/**',
  '.obsidian/workspace*.json',
  '**/.DS_Store',
]

const REGEX_SPECIAL = /[.+^${}()|[\]\\]/g

const normalize = (glob) => {
  let g = toPosix(glob.trim()).replace(/^\.\//, '')
  if (g.endsWith('/')) g += '**'
  return g
}

// Glob to RegExp: "**" crosses folders, "*" and "?" stay inside one path segment.
export function globToRegExp(glob) {
  const g = normalize(glob)
  let re = ''
  for (let i = 0; i < g.length; i += 1) {
    const char = g[i]
    if (char === '*' && g[i + 1] === '*') {
      if (g[i + 2] === '/') {
        re += '(?:.*/)?'
        i += 2
      } else {
        re += '.*'
        i += 1
      }
    } else if (char === '*') re += '[^/]*'
    else if (char === '?') re += '[^/]'
    else re += char.replace(REGEX_SPECIAL, '\\$&')
  }
  // The s flag lets "**" match a name that holds a line break, as "*" ([^/]*) already does.
  return new RegExp(`^${re}$`, 's')
}

// Does a path fall under any of these globs? A glob with no wildcard also covers everything below it,
// so "code" and "code/" both mean the whole folder.
export function matchesAny(globs, relPath) {
  const target = toPosix(relPath).replace(/^\.\//, '')
  return globs.some((glob) => {
    const g = normalize(glob)
    if (globToRegExp(g).test(target)) return true
    return !WILDCARD.test(g) && target.startsWith(`${g}/`)
  })
}

// Could two globs match a common path? Decided from the globs alone, never from the files on disk, so deleting a
// file cannot make two scopes stop overlapping. It errs on the side of yes: a literal segment must equal a literal
// segment, a segment with a wildcard is tested against a literal one, two wildcard segments meet unless their literal
// ends rule it out (wildcardSegmentsMeet), and "**" stands for any number of segments. A glob with no wildcard also
// covers everything below it, as in matchesAny. Both globs are read by the scope syntax (lib/scope-syntax.mjs); an
// entry it refuses, which only a record written before that rule can hold, is taken to meet every glob.
const ANY_RUN = '*'
const crossesFolders = (segment) => segment === ANY_DEPTH
// Two segments with wildcards, inside one folder ("*" and "?" only; "**" is handled by globsIntersect). Every name a
// segment matches starts with its literal prefix (the text before its first wildcard) and ends with its literal
// suffix (the text after its last wildcard), so a common name needs one prefix to start the other and one suffix to
// end the other. A segment with no "*" matches names of its own length only, and a segment with "*" names of at
// least its length without the stars. Anything else is taken to meet: "code/*.js" and "code/*.css" do not, while
// "a*b" and "*c*" are still taken to meet.
const literalPrefix = (segment) => segment.slice(0, segment.search(WILDCARD))
const literalSuffix = (segment) => {
  let last = segment.length - 1
  while (last >= 0 && !WILDCARD.test(segment[last])) last -= 1
  return segment.slice(last + 1)
}
const shortest = (segment) => segment.split(ANY_RUN).join('').length
const lengthsMeet = (a, b) => {
  const fixedA = !a.includes(ANY_RUN)
  const fixedB = !b.includes(ANY_RUN)
  if (fixedA && fixedB) return a.length === b.length
  if (fixedA) return shortest(b) <= a.length
  if (fixedB) return shortest(a) <= b.length
  return true
}
const oneStartsTheOther = (x, y) => x.startsWith(y) || y.startsWith(x)
const oneEndsTheOther = (x, y) => x.endsWith(y) || y.endsWith(x)
const wildcardSegmentsMeet = (a, b) => oneStartsTheOther(literalPrefix(a), literalPrefix(b)) && oneEndsTheOther(literalSuffix(a), literalSuffix(b)) && lengthsMeet(a, b)
// One name inside one folder, read exactly as matchesAny reads it inside a whole entry: never trimmed (normalize
// trims only the ends of a whole entry), "*" and "?" stay inside the name.
const segmentRegExp = (segment) => new RegExp(`^${segment.replace(REGEX_SPECIAL, '\\$&').replaceAll('*', '[^/]*').replaceAll('?', '[^/]')}$`, 's')
const segmentsMeet = (a, b) => {
  const wildA = WILDCARD.test(a)
  const wildB = WILDCARD.test(b)
  if (!wildA && !wildB) return a === b
  if (wildA && wildB) return wildcardSegmentsMeet(a, b)
  return wildA ? segmentRegExp(a).test(b) : segmentRegExp(b).test(a)
}
export function globsIntersect(first, second) {
  if (!isScopeEntry(first) || !isScopeEntry(second)) return true
  const a = scopeNames(first)
  const b = scopeNames(second)
  const memo = new Map()
  const meet = (i, j) => {
    const key = `${i},${j}`
    if (memo.has(key)) return memo.get(key)
    let result
    if (i < a.length && crossesFolders(a[i])) result = meet(i + 1, j) || (j < b.length && meet(i, j + 1))
    else if (j < b.length && crossesFolders(b[j])) result = meet(i, j + 1) || (i < a.length && meet(i + 1, j))
    else if (i === a.length || j === b.length) result = i === a.length && j === b.length
    else result = segmentsMeet(a[i], b[j]) && meet(i + 1, j + 1)
    memo.set(key, result)
    return result
  }
  return meet(0, 0)
}

export const isExcluded = (relPath) => matchesAny(ALWAYS_EXCLUDED, relPath)

// A scope names paths inside the repo. An absolute path or a ".." segment would let the manifest walk and
// read files outside it, so such a glob is refused when a change is opened or widened, and skipped here.
// Returns why the glob is unsafe, or null.
export function unsafeGlob(glob) {
  const g = toPosix(String(glob ?? '').trim())
  if (!g) return 'is empty'
  if (g.startsWith('/') || /^[A-Za-z]:/.test(g)) return 'is an absolute path; name a path inside the repo, relative to its root'
  if (g.split('/').includes('..')) return 'has a ".." segment, which leaves the repo; name the path from the repo root'
  return null
}

const GIT_BUFFER_BYTES = 256 * 1024 * 1024
const GITLINK_MODE = '160000' // the mode git gives a submodule entry
// One line of `git ls-files --stage`: mode, object id, stage number, a tab, the path. Untracked files in the same
// output (--others) are bare paths.
const STAGED_LINE = /^([0-7]{6}) ([0-9a-f]{40,64}) [0-3]\t(.+)$/

// The paths git tracks or would track under some folders, relative to root, and the submodule entries among them
// (path -> commit). An empty prefix means the whole tree. Null when root is not inside a git work tree or git
// cannot be run: the caller then walks the disk.
function gitListing(root, prefixes) {
  const spec = prefixes.includes('') ? [] : prefixes
  const result = spawnSync('git', ['--literal-pathspecs', 'ls-files', '-z', '--stage', '--others', '--exclude-standard', '--', ...spec], { cwd: root, encoding: 'utf8', maxBuffer: GIT_BUFFER_BYTES })
  if (result.error || result.status !== 0) return null
  const paths = new Set()
  const gitlinks = new Map()
  for (const item of result.stdout.split('\0')) {
    if (!item) continue
    const staged = STAGED_LINE.exec(item)
    const rel = staged ? staged[3] : item
    // An untracked folder that is a repository of its own is listed as "folder/": git would not add its files.
    if (rel.endsWith('/')) continue
    paths.add(rel)
    if (staged?.[1] === GITLINK_MODE) gitlinks.set(rel, staged[2])
  }
  return { paths, gitlinks }
}

const isFileOrLink = (root, rel) => {
  const stat = fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false })
  return Boolean(stat && (stat.isFile() || stat.isSymbolicLink()))
}

function walk(root, relDir, out) {
  const absolute = path.join(root, relDir)
  let entries
  try {
    entries = fs.readdirSync(absolute, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    if (isExcluded(rel) || isExcluded(`${rel}/x`)) continue
    if (entry.isDirectory()) walk(root, rel, out)
    // A symlink is kept as a link (its target is hashed, never followed), so adding or retargeting one shows.
    else if (entry.isFile() || entry.isSymbolicLink()) out.push(rel)
  }
}

// The folder to start walking from: everything before the first wildcard segment.
function staticPrefix(glob) {
  const parts = normalize(glob).split('/')
  const fixed = []
  for (const part of parts) {
    if (WILDCARD.test(part)) break
    fixed.push(part)
  }
  return fixed.join('/')
}

// The files of a scope and the submodule entries among them. In git: what git lists, still on disk (a tracked
// file deleted from disk is not in scope) or a submodule entry, never an excluded path. Outside git: a disk walk.
function scopeListing(root, scope) {
  const globs = scope.filter((glob) => !unsafeGlob(glob))
  const listing = globs.length ? gitListing(root, uniq(globs.map(staticPrefix))) : null
  if (!listing) return { files: walkScope(root, globs), gitlinks: new Map() }
  const files = [...listing.paths].filter((rel) => !isExcluded(rel) && matchesAny(globs, rel) && (listing.gitlinks.has(rel) || isFileOrLink(root, rel)))
  return { files: files.sort(), gitlinks: listing.gitlinks }
}

export const listScopeFiles = (root, scope) => scopeListing(root, scope).files

function walkScope(root, globs) {
  const found = new Set()
  for (const glob of globs) {
    const prefix = staticPrefix(glob)
    const absolute = path.join(root, prefix)
    const stat = fs.lstatSync(absolute, { throwIfNoEntry: false })
    if (!stat) continue
    if (stat.isFile() || stat.isSymbolicLink()) {
      if (!isExcluded(prefix)) found.add(prefix)
      continue
    }
    const candidates = []
    walk(root, prefix, candidates)
    for (const rel of candidates) if (matchesAny([glob], rel)) found.add(rel)
  }
  return [...found].sort()
}

// The globs in a scope that match no file at all, for a warning when a change is opened or widened.
export const unmatchedGlobs = (root, scope) => scope.filter((glob) => !unsafeGlob(glob) && !listScopeFiles(root, [glob]).length)

const EXECUTABLE_BITS = 0o111 // any of user, group or other may execute

// One entry per file: [path, content hash] for a plain file, with a third field when more than the content
// matters: "x" for a file with an executable bit, "l" for a symlink (whose hash is over its target path).
// A plain file keeps the two-field shape, so a manifest over plain files recorded before modes were hashed
// stays comparable. A scope holding an executable file or a symlink hashes differently since then, so
// evidence, reviews and signatures recorded over it before that went out of date once.
export function manifestEntry(root, rel) {
  const absolute = path.join(root, rel)
  const stat = fs.lstatSync(absolute)
  if (stat.isSymbolicLink()) return [rel, sha256(`symlink:${fs.readlinkSync(absolute)}`), 'l']
  const hash = sha256(fs.readFileSync(absolute))
  return stat.mode & EXECUTABLE_BITS ? [rel, hash, 'x'] : [rel, hash]
}

// A submodule entry, flagged "g": its hash is over the commit it points to, so pointing it elsewhere shows.
const gitlinkEntry = (rel, commit) => [rel, sha256(`gitlink:${commit}`), 'g']

// The per-file entries of a scope, in path order. A closed change records them so a later check can tell,
// file by file, whether what it released is still there.
export function manifestEntries(root, scope) {
  const { files, gitlinks } = scopeListing(root, scope)
  return files.map((rel) => (gitlinks.has(rel) ? gitlinkEntry(rel, gitlinks.get(rel)) : manifestEntry(root, rel)))
}

export function computeManifest(root, scope) {
  const entries = manifestEntries(root, scope)
  return { sha256: hashOf(entries), files: entries.length }
}

// The entries of some files as they are now, as a map; a file absent, excluded from every manifest or (in git)
// ignored and untracked maps to null. A path that cannot be read (a folder where a file was) throws outside git.
export function currentEntries(root, rels) {
  const entries = new Map()
  // One git call: for one path, that path; for several, the whole tree.
  const listing = rels.length ? gitListing(root, rels.length === 1 ? rels : ['']) : null
  for (const rel of rels) {
    if (isExcluded(rel)) entries.set(rel, null)
    else if (!listing) entries.set(rel, fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false }) ? manifestEntry(root, rel) : null)
    else if (listing.gitlinks.has(rel)) entries.set(rel, gitlinkEntry(rel, listing.gitlinks.get(rel)))
    else entries.set(rel, listing.paths.has(rel) && isFileOrLink(root, rel) ? manifestEntry(root, rel) : null)
  }
  return entries
}

// The entry of one file as it is now, or null when it is absent or excluded from every manifest.
export const currentEntry = (root, rel) => currentEntries(root, [rel]).get(rel)

export const sameEntry = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
