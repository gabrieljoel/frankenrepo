// Fix round 7 (2026-12-03), fix7: one scope syntax, checked where a scope is recorded (lib/scope-syntax.mjs), old
// entries outside it read conservatively by C10, the overlap and cover rules held against the matcher over the whole
// syntax, and a remote-tracking symbolic ref that points outside refs/remotes/ never taken for the default branch
// (check6 regressions 1 to 3). Each test marked "regression" fails on the engine as it was before this round.
//   RUN: node --test tools/franken/test/fix7.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { globsIntersect, matchesAny } from '../lib/manifest.mjs'
import { coversScope } from '../lib/signoff.mjs'
import { cancelChange, changeScope, inspectChange, openChange, recordReview, recordWork } from '../lib/changes.mjs'
import { appendEvent } from '../lib/ledger.mjs'
import { checkAll, verifyAll } from '../lib/check.mjs'
import { defaultBranch, governingTier, refResolves } from '../lib/base-branch.mjs'
import { renumberChange } from '../lib/renumber.mjs'
import { isScopeEntry } from '../lib/scope-syntax.mjs'
import { OTHER_FIRST_EVENT, REPO, cli, commitAll, commitOnBranch, git, initGit, makeProject } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}

// ---------------------------------------------------------------------------------------------------------
// Item 1. One scope syntax, checked where a scope is recorded.

// Entries the syntax refuses, each with a reason a person would write it by mistake.
const REFUSED = [
  '', // nothing
  '.', // the current folder, which matches no file
  './', // the same, the check6 carrier entry
  './/',
  ' ./',
  './code/a.txt', // a leading "./" that names nothing extra
  ' code/a.txt', // a space at the start
  'code/a.txt ', // a space at the end
  '/code/a.txt', // absolute
  'C:/code', // a drive letter
  'code//a.txt', // an empty name
  'code//', // an empty name before the trailing slash
  'code/./a.txt', // a "." name
  'code/../a.txt', // a ".." name
  'code/a**/b', // "**" inside a name: the check6 overlap entry
  'code/a**',
  'code/**b',
  'code/x**.js',
  'code\\a.txt', // a backslash
  'code/\u202ea.txt', // a bidi control
  'code/a\n.txt', // a line break
]
// Entries the syntax keeps: every shape the shipped records, the demo, the scenario and the tests use.
const KEPT = ['code/**', 'code/a.txt', 'code', 'code/', '**', '**/x.txt', 'code/*.js', 'code/a?/b', 'app/[id].js', 'code/**/x.js', '.github/**', '.gitignore', 'a.b/c', 'code/a/**', 'qms/project.json', 'franken']

test('scope regression (fix7 item 1): open --scope refuses every entry outside the syntax, and says what to write', (t) => {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  for (const entry of REFUSED) {
    assert.throws(() => openChange(dev, { title: 'A bad scope', reason: 'Testing the scope syntax.', scope: [entry] }), (error) => error.code === 'bad-scope' && /Not a scope inside this repo/.test(error.message), JSON.stringify(entry))
  }
  assert.throws(() => openChange(dev, { title: 'A bad scope', reason: 'Testing the hint.', scope: ['./code/a.txt'] }), /Write "code\/a\.txt" instead/)
  assert.throws(() => openChange(dev, { title: 'A bad scope', reason: 'Testing the hint.', scope: ['./'] }), /"\*\*" names the whole repo/)
  assert.throws(() => openChange(dev, { title: 'A bad scope', reason: 'Testing the hint.', scope: ['code/a**/b'] }), /"\*\*" stands alone between slashes/)
  for (const entry of KEPT) assert.ok(openChange(dev, { title: 'A good scope', reason: 'Testing the scope syntax.', scope: [entry] }).id, entry)
})

test('scope regression (fix7 item 1): scope --add refuses the same entries, in the library and on the command line', (t) => {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'A change', reason: 'Testing scope --add.', scope: ['code/a.txt'] })
  for (const entry of REFUSED.filter(Boolean)) {
    assert.throws(() => changeScope(dev, id, { add: [entry], reason: 'Widen it.' }), (error) => error.code === 'bad-scope', JSON.stringify(entry))
  }
  const result = cli(project, ['scope', id, '--add', './', '--reason', 'Widen it.'])
  assert.notEqual(result.status, 0)
  assert.match(result.stdout + result.stderr, /Not a scope inside this repo/)
  const opened = cli(project, ['open', '--title', 'A bad scope', '--reason', 'Testing the CLI.', '--scope', 'code/a**/b'])
  assert.notEqual(opened.status, 0)
  assert.equal(inspectChange(dev, id).agg.scope.join(','), 'code/a.txt', 'nothing was written')
})

test('fix7 item 1 (control): every scope in the shipped records and the scenario state fits the syntax', () => {
  const entries = []
  const records = path.join(REPO, 'qms/change-control')
  for (const file of fs.readdirSync(records).filter((name) => name.endsWith('.jsonl'))) {
    for (const line of fs.readFileSync(path.join(records, file), 'utf8').split('\n').filter(Boolean)) {
      const event = JSON.parse(line)
      if (event.type === 'cr.opened') entries.push(...event.data.scope)
      if (event.type === 'scope.changed') entries.push(...event.data.add)
    }
  }
  const sample = JSON.parse(fs.readFileSync(path.join(REPO, 'tools/franken/test/fixtures/state.sample.json'), 'utf8'))
  for (const change of sample.changes ?? []) entries.push(...(change.scope ?? []))
  assert.ok(entries.length > 1)
  assert.deepEqual(entries.filter((entry) => !isScopeEntry(entry)), [])
})

// ---------------------------------------------------------------------------------------------------------
// Item 2. A record written before the rule may hold a refused entry: it still verifies, it overlaps every scope,
// and it covers nothing.

const REJECT = { verdict: 'reject', reasoning: 'The wiring is unsafe.', findings: [{ severity: 'major', claim: 'The wire is bare.' }] }
const carries = (ctx, id, from) => inspectChange(ctx, id).agg.reviews.some((review) => review.inherited_from === from)
// Record timestamps have millisecond precision and the stop rule compares them strictly (as in fix6.test.mjs).
const CLOCK_STEP_MS = 2
const waitForClock = () => {
  const until = Date.now() + CLOCK_STEP_MS
  while (Date.now() < until) {
    // spin: the engine's clock is the wall clock
  }
}
// An entry the syntax refuses, put into a change the way a record written before the rule holds it: appended
// through the library, past the check that open and scope --add now make.
const oldEntry = (ctx, id, entry) => appendEvent(ctx, id, 'scope.changed', { add: [entry], remove: [], reason: 'Written before the scope syntax.' }, ctx.actor)

// A T0 project where the skeptic rejected a change over `cancelledScope` (plus `cancelledOld`, an old entry) and it
// was cancelled; then a carrier over `carrierScope` (plus `carrierOld`) got the skeptic's approve after the cancel.
function rejectedThenApproved(t, { cancelledScope, cancelledOld, cancelledWork, carrierScope, carrierOld, carrierWork }) {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const origin = openChange(dev, { title: 'The rejected change', reason: 'Testing old scope entries.', scope: cancelledScope }).id
  if (cancelledOld) oldEntry(dev, origin, cancelledOld)
  project.write(cancelledWork, 'work\n')
  recordWork(dev, origin, { summary: 'Did the work.', files: [cancelledWork] })
  recordReview(project.agent('skeptic'), origin, REJECT)
  cancelChange(dev, origin, { reason: 'Start over.' })
  const carrier = openChange(dev, { title: 'The carrier change', reason: 'Redo it properly.', scope: carrierScope }).id
  if (carrierOld) oldEntry(dev, carrier, carrierOld)
  project.write(carrierWork, 'carrier\n')
  recordWork(dev, carrier, { summary: 'Redid the work.', files: [carrierWork] })
  recordReview(project.agent('skeptic'), carrier, { verdict: 'approve', reasoning: 'Fine now.' })
  waitForClock()
  return { project, dev, origin, carrier }
}

test('C10 regression (fix7 item 2, check6 regression 1): an old carrier entry "./" covers nothing, so its approve does not stop the carrying', (t) => {
  for (const entry of ['./', './/', ' ./']) {
    const { project, dev, origin } = rejectedThenApproved(t, { cancelledScope: ['code/**'], cancelledWork: 'code/a.js', carrierScope: ['code/a.js'], carrierOld: entry, carrierWork: 'code/a.js' })
    assert.equal(verifyAll(project.base).ok, true, 'a record with an old entry still verifies')
    const later = openChange(dev, { title: 'A later change', reason: 'Touch code/b.js.', scope: ['code/b.js'] }).id
    assert.ok(carries(dev, later, origin), `${JSON.stringify(entry)} matches no file, so the carrier covered only code/a.js`)
    assert.equal(inspectChange(dev, later).report.status, 'rejected')
  }
})

test('C10 regression (fix7 item 2, check6 regression 2): an old entry overlaps every scope, so the rejection carries through it', (t) => {
  // code/a**/b was called apart from code/a*b although the matcher lets both match code/ab; /etc/x was called apart
  // from docs/** because its leading "/" was dropped. As old entries they now overlap everything.
  for (const [entry, laterScope] of [['code/a**/b', ['code/a*b']], ['/etc/x', ['docs/**']], ['./', ['docs/**']]]) {
    const project = setup(t, { tier: 'T0' })
    const dev = project.agent('implementer')
    const origin = openChange(dev, { title: 'The rejected change', reason: 'Testing old scope entries.', scope: ['code/q.txt'] }).id
    oldEntry(dev, origin, entry)
    project.write('code/q.txt', 'work\n')
    recordWork(dev, origin, { summary: 'Did the work.', files: ['code/q.txt'] })
    recordReview(project.agent('skeptic'), origin, REJECT)
    cancelChange(dev, origin, { reason: 'Start over.' })
    assert.equal(verifyAll(project.base).ok, true)
    const later = openChange(dev, { title: 'A later change', reason: 'Touch something else.', scope: laterScope }).id
    assert.ok(carries(dev, later, origin), `${JSON.stringify(entry)} must overlap ${JSON.stringify(laterScope)}`)
  }
})

test('C10 regression (fix7 item 2): an old entry in the cancelled scope is covered only by "**"', (t) => {
  const answers = []
  for (const carrierScope of [['code/**'], ['**']]) {
    const { dev, origin } = rejectedThenApproved(t, { cancelledScope: ['code/q.txt'], cancelledOld: 'code/a**/b', cancelledWork: 'code/q.txt', carrierScope, carrierWork: 'code/q.txt' })
    const later = openChange(dev, { title: 'A later change', reason: 'Touch the docs.', scope: ['docs/a.md'] }).id
    answers.push(carries(dev, later, origin))
  }
  assert.deepEqual(answers, [true, false])
})

// ---------------------------------------------------------------------------------------------------------
// Item 3. The overlap and cover rules agree with the matcher over the whole syntax.

// The universe of paths the patterns are tried against: names over a, b and "." (no "." or ".." name, which no
// path holds), up to three folders deep, and a few names four deep so "**" has room to cross several folders.
const NAMES = ['a', 'b', 'ab', 'ba', 'a.', '.a', 'aab', 'abb', 'a.b', '[a]']
const DEEP_NAMES = ['a', 'b', 'ab', 'a.b']
const DEPTH = 3
function universe() {
  const paths = []
  const grow = (prefix, depth, names) => {
    if (!depth) return
    for (const name of names) {
      const next = prefix ? `${prefix}/${name}` : name
      paths.push(next)
      grow(next, depth - 1, names)
    }
  }
  grow('', DEPTH, NAMES)
  for (const prefix of paths.filter((item) => item.split('/').length === DEPTH && item.split('/').every((name) => DEEP_NAMES.includes(name)))) {
    for (const name of DEEP_NAMES) paths.push(`${prefix}/${name}`)
  }
  return paths
}
// Every name the syntax allows over a, b, ".", "*" and "?" up to three characters, and "**" on its own.
const SEGMENT_CHARS = ['a', 'b', '.', '*', '?']
const SEGMENT_LENGTH = 3
function allSegments() {
  const out = ['**', '[a]']
  const grow = (prefix) => {
    if (prefix.length === SEGMENT_LENGTH) return
    for (const char of SEGMENT_CHARS) {
      const next = prefix + char
      if (isScopeEntry(next)) out.push(next)
      grow(next)
    }
  }
  grow('')
  return out
}
// A seeded generator (the C library's LCG constants, as in the checker's fuzz6.mjs), so a failure can be replayed.
const LCG = { a: 1103515245, c: 12345, m: 2147483648 }
const random = (seed) => {
  let state = seed
  return (n) => {
    state = (state * LCG.a + LCG.c) % LCG.m
    return Math.floor((state / LCG.m) * n)
  }
}
const MAX_DEPTH = 3
const TRAILING_SLASH_ONE_IN = 8
// Every allowed single name, then `count` entries of one to three names. The names in those are drawn from the ones
// that match some name of the universe (and "**"), so most pairs have a chance to share a path.
function patterns(rnd, segments, count) {
  const out = new Set(segments.filter((segment) => isScopeEntry(segment)))
  const useful = segments.filter((segment) => segment === '**' || NAMES.some((name) => matchesAny([segment], name)))
  while (out.size < segments.length + count) {
    const parts = Array.from({ length: 1 + rnd(MAX_DEPTH) }, () => useful[rnd(useful.length)])
    const entry = parts.join('/') + (rnd(TRAILING_SLASH_ONE_IN) === 0 ? '/' : '')
    if (isScopeEntry(entry)) out.add(entry)
  }
  return [...out]
}
// Which paths of the universe an entry matches, by the real matcher, as a bit set.
const WORD_BITS = 32
function matchBits(entry, paths) {
  const bits = new Uint32Array(Math.ceil(paths.length / WORD_BITS))
  paths.forEach((item, index) => {
    if (matchesAny([entry], item)) bits[index >>> 5] |= 1 << (index & (WORD_BITS - 1))
  })
  return bits
}
const meet = (x, y) => x.some((word, index) => (word & y[index]) !== 0)
const firstShared = (x, y, paths) => paths.find((item, index) => (x[index >>> 5] & y[index >>> 5] & (1 << (index & (WORD_BITS - 1)))) !== 0)

const OVERLAP_SEED = 7
const OVERLAP_PATTERNS = 500
test('fix7 item 3 (control, a proof over the allowed syntax): globsIntersect says "overlap" for every pair of allowed entries that share a path under the matcher', (t) => {
  const paths = universe()
  const list = patterns(random(OVERLAP_SEED), allSegments(), OVERLAP_PATTERNS)
  const bits = list.map((entry) => matchBits(entry, paths))
  const unsound = []
  let pairs = 0
  let shared = 0
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i; j < list.length; j += 1) {
      pairs += 1
      const yes = globsIntersect(list[i], list[j])
      assert.equal(yes, globsIntersect(list[j], list[i]), `asymmetric: ${list[i]} | ${list[j]}`)
      if (!meet(bits[i], bits[j])) continue
      shared += 1
      if (!yes && unsound.length < 10) unsound.push(`${list[i]} | ${list[j]} share ${firstShared(bits[i], bits[j], paths)}`)
    }
  }
  t.diagnostic(`overlap fuzz: ${list.length} entries, ${pairs} pairs, ${shared} sharing a path, ${unsound.length} unsound`)
  assert.ok(pairs > 100000 && shared > 10000, `the fuzz tried ${pairs} pairs, ${shared} sharing a path`)
  assert.deepEqual(unsound, [], 'unsound count must be 0')
})

// Entries a record written before the rule can hold. They are taken to meet everything and to cover nothing.
const OLD_ENTRIES = ['./', './/', ' ./', '.', 'a**/b', 'a**', '**b/a', '/a', 'a//b', ' a', 'a/./b', './a']
test('fix7 item 3 regression: an old entry outside the syntax overlaps every entry', () => {
  const list = patterns(random(OVERLAP_SEED), allSegments(), OVERLAP_PATTERNS)
  for (const old of OLD_ENTRIES) {
    const apart = list.filter((entry) => !globsIntersect(old, entry))
    assert.deepEqual(apart.slice(0, 5), [], `${JSON.stringify(old)} was called apart from these`)
  }
})

const COVER_SEEDS = [1, 7, 99, 1234, 4242]
const COVER_TRIES = 4000
const MAX_CARRIER = 3
// A carrier entry that is likely to cover the inner one: a folder over its literal start, the same entry, or "**".
function nearby(rnd, inner) {
  const names = inner.trim().split('/').filter(Boolean)
  const cut = rnd(names.length + 1)
  const start = names.slice(0, cut).join('/')
  const options = [inner, `${inner}/**`, start ? `${start}/**` : '**', start || '**', start ? `${start}/` : '**', '**']
  return options[rnd(options.length)]
}
test('fix7 item 3 regression: the cover rule says "covers" only when the carrier matches every path the cancelled entry matches', (t) => {
  const paths = universe()
  const segments = allSegments()
  // matchesAny(scope, p) is true when one entry of the scope matches p, so a scope's paths are the union of its
  // entries' paths, each found once by the real matcher.
  const known = new Map()
  const bitsOf = (entry) => {
    if (!known.has(entry)) known.set(entry, matchBits(entry, paths))
    return known.get(entry)
  }
  const unsound = []
  let yes = 0
  for (const seed of COVER_SEEDS) {
    const rnd = random(seed)
    const pool = [...patterns(rnd, segments, OVERLAP_PATTERNS), ...OLD_ENTRIES]
    for (let k = 0; k < COVER_TRIES; k += 1) {
      const inner = pool[rnd(pool.length)]
      const carrier = Array.from({ length: 1 + rnd(MAX_CARRIER) }, () => (rnd(2) ? nearby(rnd, inner) : pool[rnd(pool.length)]))
      if (!coversScope(carrier, { scope: [inner], files: [] })) continue
      yes += 1
      const covered = bitsOf(inner).map((word, index) => word & ~carrier.reduce((union, entry) => union | bitsOf(entry)[index], 0))
      const missed = paths.find((item, index) => (covered[index >>> 5] & (1 << (index & (WORD_BITS - 1)))) !== 0)
      if (missed && unsound.length < 10) unsound.push(`carrier ${JSON.stringify(carrier)} inner ${JSON.stringify(inner)} misses ${missed}`)
    }
  }
  // The check6 gap (seed 4242): a carrier ["b/ab/", "./"] was said to cover "*/ab".
  assert.equal(coversScope(['b/ab/', './'], { scope: ['*/ab'], files: [] }), false)
  t.diagnostic(`cover fuzz: ${COVER_SEEDS.length * COVER_TRIES} tries, ${yes} said "covers", ${unsound.length} unsound`)
  assert.ok(yes > 1000, `only ${yes} covering carriers were tried`)
  assert.deepEqual(unsound, [], 'unsound count must be 0')
})

// ---------------------------------------------------------------------------------------------------------
// Item 4. A remote-tracking symbolic ref that points outside refs/remotes/ is never the default branch.

function symrefProject(t) {
  const project = setup(t, { tier: 'T1' })
  initGit(project.root)
  const config = JSON.parse(fs.readFileSync(project.file('qms/project.json'), 'utf8'))
  fs.writeFileSync(project.file('qms/project.json'), `${JSON.stringify({ ...config, tier: 'T3' }, null, 2)}\n`)
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'baseline at T3')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Branch-only change', reason: 'Never reached main.', scope: ['code/a.txt'], tier: 'T3' })
  commitAll(project.root, 'change on feature')
  // A local branch anyone can move, at T1, holding another change under the same id.
  git(project.root, 'branch', 'evil', 'main')
  commitOnBranch(project.root, 'evil', 'qms/project.json', `${JSON.stringify({ ...config, tier: 'T1' }, null, 2)}\n`)
  commitOnBranch(project.root, 'evil', `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
  return { project, dev, id, config }
}

test('base regression (fix7 item 4, check6 regression 3): origin/HEAD pointing at a local branch is not the default branch', async (t) => {
  const { project, dev, id, config } = symrefProject(t)
  git(project.root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/evil')
  assert.deepEqual(defaultBranch(project.root), { ref: 'refs/heads/main', name: 'main' })
  assert.equal(governingTier(project.root, config).tier, 'T3')
  assert.equal(refResolves(project.root, 'refs/remotes/origin/HEAD'), false)
  assert.throws(() => renumberChange(dev, id, {}), (error) => error.code === 'no-collision', 'main holds no other change under that id')
  assert.throws(() => renumberChange(dev, id, { base: 'origin/HEAD' }), (error) => error.code === 'bad-base')
  assert.throws(() => renumberChange(dev, id, { base: 'refs/remotes/origin/HEAD' }), (error) => error.code === 'bad-base' && error.message.includes('is a symbolic ref to refs/heads/evil'))
  for (const base of ['origin/HEAD', 'refs/remotes/origin/HEAD']) {
    const result = await checkAll(project.base, { base })
    assert.ok(result.problems.some((problem) => problem.code === 'bad-base' && problem.message.includes('is a symbolic ref to refs/heads/evil')), `${base}: ${JSON.stringify(result.problems.map((problem) => problem.code))}`)
  }
})

test('fix7 item 4 (control): origin/HEAD pointing at a remote-tracking branch is still the default branch', (t) => {
  const { project, config } = symrefProject(t)
  git(project.root, 'update-ref', 'refs/remotes/origin/main', git(project.root, 'rev-parse', 'main'))
  git(project.root, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  assert.deepEqual(defaultBranch(project.root), { ref: 'refs/remotes/origin/HEAD', name: 'origin/HEAD' })
  assert.equal(governingTier(project.root, config).tier, 'T3')
})
