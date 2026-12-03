// Fix round 6 (2026-12-03), fix6: the C10 stop rule decides cover from the scopes alone (check5 regression 1, COVER),
// a full ref is taken only when it exists under exactly that name (check5 regression 2), and two wildcard segments
// whose literal ends differ no longer overlap (check5 regression 4). Each test marked "regression" fails on the
// engine as it was before this round.
//   RUN: node --test tools/franken/test/fix6.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { globToRegExp, globsIntersect, matchesAny } from '../lib/manifest.mjs'
import { cancelChange, inspectChange, openChange, recordReview, recordWork } from '../lib/changes.mjs'
import { checkAll } from '../lib/check.mjs'
import { defaultBranch, governingTier } from '../lib/base-branch.mjs'
import { renumberChange } from '../lib/renumber.mjs'
import { OTHER_FIRST_EVENT, commitAll, commitOnBranch, git, initGit, makeProject } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}

// ---------------------------------------------------------------------------------------------------------
// Item 1. The stop rule decides cover from the scopes, never from the files on disk.

const REJECT = { verdict: 'reject', reasoning: 'The wiring is unsafe.', findings: [{ severity: 'major', claim: 'The wire is bare.' }] }
const carries = (ctx, id, from) => inspectChange(ctx, id).agg.reviews.some((review) => review.inherited_from === from)
// Record timestamps have millisecond precision; the stop rule compares them strictly, so a change meant to open
// after an approve waits until the clock has moved on.
const CLOCK_STEP_MS = 2
const waitForClock = () => {
  const until = Date.now() + CLOCK_STEP_MS
  while (Date.now() < until) {
    // spin: the engine's clock is the wall clock
  }
}

// A T0 project where the skeptic rejected a change over `cancelledScope` and it was cancelled; then a carrier over
// `carrierScope` gets the skeptic's approve after the cancel. Returns what a later change needs.
function rejectedThenApproved(t, { cancelledScope, cancelledWork, carrierScope, carrierWork, files = {} }) {
  const project = setup(t, { tier: 'T0' })
  for (const [file, text] of Object.entries(files)) project.write(file, text)
  const dev = project.agent('implementer')
  const origin = openChange(dev, { title: 'The rejected change', reason: 'Testing the stop rule.', scope: cancelledScope }).id
  project.write(cancelledWork, 'work\n')
  recordWork(dev, origin, { summary: 'Did the work.', files: [cancelledWork] })
  recordReview(project.agent('skeptic'), origin, REJECT)
  cancelChange(dev, origin, { reason: 'Start over.' })
  const carrier = openChange(dev, { title: 'The carrier change', reason: 'Redo it properly.', scope: carrierScope }).id
  project.write(carrierWork, 'carrier\n')
  recordWork(dev, carrier, { summary: 'Redid the work.', files: [carrierWork] })
  recordReview(project.agent('skeptic'), carrier, { verdict: 'approve', reasoning: 'Fine now.' })
  waitForClock()
  return { project, dev, origin, carrier }
}

test('C10 regression (fix6 item 1, COVER): a carrier over code/* does not stop the carrying of code/a once code/a is gone from disk', (t) => {
  const { project, dev, origin, carrier } = rejectedThenApproved(t, {
    cancelledScope: ['code/a'],
    cancelledWork: 'code/a/y.txt',
    carrierScope: ['code/*', 'code/a/y.txt'],
    carrierWork: 'code/a/y.txt',
    files: { 'code/a/z.txt': 'z\n' },
  })
  assert.ok(carries(dev, carrier, origin) && inspectChange(dev, carrier).report.status !== 'rejected', 'the skeptic answered the carried rejection on the carrier')
  fs.rmSync(project.file('code/a'), { recursive: true })
  const later = openChange(dev, { title: 'A later change', reason: 'Remove the z file.', scope: ['code/a/z.txt'] }).id
  assert.ok(carries(dev, later, origin), 'code/* covers a file code/a but not a folder code/a, so it must not stop the carrying')
  assert.equal(inspectChange(dev, later).report.status, 'rejected')
})

test('C10 regression (fix6 item 1): a literal path that never existed on disk counts as a folder for the stop rule', (t) => {
  const { dev, origin } = rejectedThenApproved(t, {
    cancelledScope: ['code/a', 'code/q.txt'],
    cancelledWork: 'code/q.txt',
    carrierScope: ['code/*'],
    carrierWork: 'code/q.txt',
  })
  const later = openChange(dev, { title: 'A later change', reason: 'Touch code/a.', scope: ['code/a/**'] }).id
  assert.ok(carries(dev, later, origin), 'code/a may be a folder, and code/* does not cover what is below it')
})

test('fix6 item 1: a carrier whose scope holds the literal path as a folder still stops the carrying', (t) => {
  for (const carrierScope of [['code/a'], ['code/a/**', 'code/a'], ['code/**'], ['code'], ['**']]) {
    const { project, dev, origin } = rejectedThenApproved(t, {
      cancelledScope: ['code/a'],
      cancelledWork: 'code/a/y.txt',
      carrierScope,
      carrierWork: 'code/a/y.txt',
    })
    fs.rmSync(project.file('code/a'), { recursive: true })
    const later = openChange(dev, { title: 'A later change', reason: 'Touch code/a again.', scope: ['code/a/z.txt'] }).id
    assert.ok(!carries(dev, later, origin), `${JSON.stringify(carrierScope)} covers code/a and everything below it`)
  }
})

test('fix6 item 1: the stop rule gives the same answer with the files on disk and without them', (t) => {
  const answers = []
  for (const keep of [true, false]) {
    const { project, dev, origin } = rejectedThenApproved(t, {
      cancelledScope: ['code/a.txt'],
      cancelledWork: 'code/a.txt',
      carrierScope: ['code/*.txt'],
      carrierWork: 'code/a.txt',
    })
    if (!keep) fs.rmSync(project.file('code/a.txt'))
    const later = openChange(dev, { title: 'A later change', reason: 'Touch a.txt again.', scope: ['code/a.txt'] }).id
    answers.push(carries(dev, later, origin))
  }
  // A plain path stands for a file and a folder, and code/*.txt covers only the file, so the carrying goes on.
  assert.deepEqual(answers, [true, true])
})

test('fix6 item 1: a carrier that holds only what is below the literal path does not stop the carrying', (t) => {
  for (const carrierScope of [['code/a/**'], ['code/a/']]) {
    const { dev, origin } = rejectedThenApproved(t, {
      cancelledScope: ['code/a'],
      cancelledWork: 'code/a/y.txt',
      carrierScope,
      carrierWork: 'code/a/y.txt',
    })
    const later = openChange(dev, { title: 'A later change', reason: 'Touch code/a again.', scope: ['code/a/z.txt'] }).id
    assert.ok(carries(dev, later, origin), `${JSON.stringify(carrierScope)} does not cover a file named code/a`)
  }
})

// ---------------------------------------------------------------------------------------------------------
// Item 2. A full ref is taken only when it exists under exactly that name.

const FORGED = 'refs/remotes/origin/main' // stored by `git branch` as refs/heads/refs/remotes/origin/main

function forgedProject(t, tier = 'T1') {
  const project = setup(t, { tier })
  initGit(project.root)
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'baseline')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Branch-only change', reason: 'Never reached main.', scope: ['code/a.txt'] })
  commitAll(project.root, 'change on feature')
  return { project, dev, id }
}
// A local branch named like the remote-tracking ref, holding a record with the change's id and another first event.
function forge(project, id) {
  git(project.root, 'branch', FORGED, 'main')
  assert.equal(git(project.root, 'rev-parse', '--symbolic-full-name', FORGED), `refs/heads/${FORGED}`)
  commitOnBranch(project.root, FORGED, `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
}

test('base regression (fix6 item 2): a local branch stored as refs/heads/refs/remotes/origin/main is not the default branch', (t) => {
  const { project, id } = forgedProject(t)
  forge(project, id)
  assert.deepEqual(defaultBranch(project.root), { ref: 'refs/heads/main', name: 'main' })
})

test('renumber regression (fix6 item 2): the forged ref decides no collision, with or without --base', (t) => {
  const { project, dev, id } = forgedProject(t)
  forge(project, id)
  assert.throws(() => renumberChange(dev, id, {}), (error) => error.code === 'no-collision', 'no --base: main holds no other CR-0001')
  assert.throws(() => renumberChange(dev, id, { base: FORGED }), (error) => error.code === 'bad-base' && error.message.includes(`"${FORGED}" is not a branch`) && error.message.includes(`only the local branch refs/heads/${FORGED} carries it`))
  assert.throws(() => renumberChange(dev, id, { base: `${FORGED}~0` }), (error) => error.code === 'bad-base')
  assert.ok(fs.existsSync(project.file(`qms/change-control/${id}.jsonl`)), 'the forged ref renumbered the change')
})

test('check regression (fix6 item 2): check --base refs/remotes/origin/main refuses a ref that exists only as a local namesake', async (t) => {
  const { project, id } = forgedProject(t)
  forge(project, id)
  const result = await checkAll(project.base, { base: FORGED })
  assert.ok(result.problems.some((problem) => problem.code === 'bad-base' && problem.message.includes(`only the local branch refs/heads/${FORGED} carries it`)), JSON.stringify(result.problems))
  assert.ok(!result.problems.some((problem) => problem.code === 'id-collision'), 'the forged branch was read as the base')
})

test('tier regression (fix6 item 2): the tier comes from main, not from a forged remote-tracking name', (t) => {
  const { project } = forgedProject(t)
  git(project.root, 'branch', FORGED, 'main')
  git(project.root, 'checkout', '-q', 'main')
  const config = JSON.parse(fs.readFileSync(project.file('qms/project.json'), 'utf8'))
  fs.writeFileSync(project.file('qms/project.json'), `${JSON.stringify({ ...config, tier: 'T3' }, null, 2)}\n`)
  commitAll(project.root, 'T3 on main')
  git(project.root, 'checkout', '-q', 'feature')
  const tier = governingTier(project.root, config)
  assert.equal(tier.tier, 'T3')
  assert.equal(tier.ref, 'main')
})

test('fix6 item 2: a real remote-tracking ref is still found and read by its full name', async (t) => {
  const { project, dev, id } = forgedProject(t)
  git(project.root, 'branch', 'remote-copy', 'main')
  commitOnBranch(project.root, 'remote-copy', `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
  git(project.root, 'update-ref', 'refs/remotes/origin/main', git(project.root, 'rev-parse', 'remote-copy'))
  git(project.root, 'branch', FORGED, 'main') // a namesake next to it changes nothing
  assert.deepEqual(defaultBranch(project.root), { ref: 'refs/remotes/origin/main', name: 'origin/main' })
  const result = await checkAll(project.base, { base: 'refs/remotes/origin/main' })
  assert.ok(!result.problems.some((problem) => problem.code === 'bad-base'), JSON.stringify(result.problems))
  assert.equal(renumberChange(dev, id, { base: 'refs/remotes/origin/main' }).to, 'CR-0002')
})

// ---------------------------------------------------------------------------------------------------------
// Item 3. Two wildcard segments meet only when their literal ends allow it; no pair called apart shares a path.

test('overlap regression (fix6 item 3): wildcard segments with different literal ends do not overlap', () => {
  const no = [
    ['code/*.js', 'code/*.css'],
    ['code/a*', 'code/b*'],
    ['code/a*.js', 'code/b?.js'],
    ['code/??/x', 'code/???/x'],
    ['code/?.txt', 'code/??*.txt'],
    ['src/*.test.mjs', 'src/*.md'],
  ]
  for (const [a, b] of no) {
    assert.ok(!globsIntersect(a, b), `${a} and ${b}`)
    assert.ok(!globsIntersect(b, a), `${b} and ${a}`)
  }
})

test('fix6 item 3: wildcard segments that can share a name still overlap', () => {
  const yes = [
    ['code/*.js', 'code/*.test.js'],
    ['code/a*', 'code/ab*'],
    ['code/a*b', 'code/*c*'],
    ['code/?.txt', 'code/*.txt'],
    ['code/??/x', 'code/a*/x'],
    ['code/*.js', 'code/**'],
    ['code/*.js', '**/*.js'],
    ['code/a*', 'code/*z'],
  ]
  for (const [a, b] of yes) {
    assert.ok(globsIntersect(a, b), `${a} and ${b}`)
    assert.ok(globsIntersect(b, a), `${b} and ${a}`)
  }
})

// Every segment of up to SEGMENT_LENGTH characters over SEGMENT_ALPHABET with a wildcard, against every name of up to
// NAME_LENGTH characters over NAME_ALPHABET: a pair that some name matches must overlap. The lengths keep the run
// under a second while covering every prefix, suffix and length combination of that size.
const SEGMENT_ALPHABET = ['a', 'b', '.', '*', '?']
const SEGMENT_LENGTH = 3
const NAME_ALPHABET = ['a', 'b', '.']
const NAME_LENGTH = 5
const words = (alphabet, max) => {
  const out = []
  const grow = (prefix) => {
    if (prefix) out.push(prefix)
    if (prefix.length < max) for (const char of alphabet) grow(prefix + char)
  }
  grow('')
  return out
}

test('fix6 item 3: no two wildcard segments called apart match a common name (exhaustive)', () => {
  const names = words(NAME_ALPHABET, NAME_LENGTH)
  const segments = words(SEGMENT_ALPHABET, SEGMENT_LENGTH).filter((segment) => /[*?]/.test(segment))
  const matches = new Map(segments.map((segment) => {
    const re = globToRegExp(segment)
    return [segment, new Set(names.filter((name) => re.test(name)))]
  }))
  const unsound = []
  for (const a of segments) {
    for (const b of segments) {
      const witness = [...matches.get(a)].find((name) => matches.get(b).has(name))
      if (witness && !globsIntersect(`d/${a}`, `d/${b}`)) unsound.push(`${a} ${b} (both match ${witness})`)
    }
  }
  assert.deepEqual(unsound.slice(0, 10), [])
})

// The round-5 checker's fuzz (tmp/check5/s/fuzz.mjs), smaller and with segments that end in different extensions:
// random glob pairs, each tested against every path of up to FUZZ_DEPTH segments over FUZZ_NAMES with matchesAny.
const FUZZ_SEGMENTS = ['a', 'b', 'ab', 'x.js', '*', '?', '**', 'a*', '*b', 'a?', '*.js', '*.css', 'a**', '**b', '*.*', '?b', 'a.b', '[ab]', '.', 'x*.js', '??']
const FUZZ_NAMES = ['a', 'b', 'ab', 'x.js', 'y.css', 'ba', 'aab', 'a.b', '[ab]', 'xb', 'xa.js', 'a.css']
const FUZZ_DEPTH = 3
const FUZZ_PAIRS = 1500
const FUZZ_SEED = 7
const LCG = { multiplier: 1103515245, increment: 12345, modulus: 2147483648 } // the C library's rand() constants

test('fix6 item 3: no glob pair called apart shares a path (fuzz)', () => {
  let seed = FUZZ_SEED
  const random = (n) => {
    seed = (seed * LCG.multiplier + LCG.increment) % LCG.modulus
    return seed % n
  }
  const glob = () => {
    const parts = Array.from({ length: 1 + random(FUZZ_DEPTH) }, () => FUZZ_SEGMENTS[random(FUZZ_SEGMENTS.length)])
    return parts.join('/') + (random(8) === 0 ? '/' : '')
  }
  const paths = []
  const grow = (prefix, depth) => {
    if (!depth) return
    for (const name of FUZZ_NAMES) {
      const next = prefix ? `${prefix}/${name}` : name
      paths.push(next)
      grow(next, depth - 1)
    }
  }
  grow('', FUZZ_DEPTH)
  const unsound = []
  for (let k = 0; k < FUZZ_PAIRS; k += 1) {
    const [a, b] = [glob(), glob()]
    assert.equal(globsIntersect(a, b), globsIntersect(b, a), `asymmetric: ${a} ${b}`)
    const witness = paths.find((item) => matchesAny([a], item) && matchesAny([b], item))
    if (witness && !globsIntersect(a, b)) unsound.push(`${a} ${b} (both match ${witness})`)
  }
  assert.deepEqual(unsound.slice(0, 10), [])
})
