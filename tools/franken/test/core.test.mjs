// The building blocks: hashing, schemas, argument parsing, scope globs, and the hash-chained ledger.
//   RUN: node --test tools/franken/test/core.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { parseArgs, parsePairs } from '../lib/args.mjs'
import { canonical, eventHash, hashOf } from '../lib/canon.mjs'
import { appendEvent, countOf, createStream, listStreamIds, parseStream, readStream, streamFile, verifyEvents } from '../lib/ledger.mjs'
import { computeManifest, listScopeFiles, matchesAny } from '../lib/manifest.mjs'
import { int, list, record, str, validate } from '../lib/schema.mjs'
import { isoWeek, sameName, slug } from '../lib/util.mjs'
import { makeProject } from './helpers.mjs'

const OPENING = { title: 'A test change', kind: 'code', reason: 'Needed for the test.', requested_by: 'agent:tester', tier: 'T0', scope: [], sources: [], corrects: null }

function ledgerProject(t) {
  const project = makeProject({ tier: 'T0' })
  t.after(project.cleanup)
  const ctx = project.agent('tester')
  const { id } = createStream(ctx, 'CR', OPENING, ctx.actor)
  return { project, ctx, id }
}

const rewrite = (project, id, mutate) => {
  const file = streamFile(project.root, id)
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
  fs.writeFileSync(file, `${mutate(lines).join('\n')}\n`)
}

const codes = (project, id) => {
  const { events, problems } = parseStream(fs.readFileSync(streamFile(project.root, id), 'utf8'), id)
  return [...problems, ...verifyEvents(events, id)].map((problem) => problem.code)
}

test('canonical JSON ignores key order and drops undefined', () => {
  assert.equal(canonical({ b: 1, a: [2, { d: 1, c: 2 }], skip: undefined }), '{"a":[2,{"c":2,"d":1}],"b":1}')
  assert.equal(hashOf({ x: 1, y: 2 }), hashOf({ y: 2, x: 1 }))
  assert.notEqual(hashOf({ x: 1 }), hashOf({ x: 2 }))
  assert.throws(() => canonical({ n: Number.NaN }), /non-finite/)
})

test('an event hash covers everything but itself', () => {
  const event = { v: 1, seq: 1, data: { a: 1 } }
  assert.equal(eventHash({ ...event, hash: 'anything' }), eventHash(event))
  assert.notEqual(eventHash({ ...event, seq: 2 }), eventHash(event))
})

test('names and ids: slugs are ASCII, names compare without accents or case', () => {
  assert.equal(slug('Gabriel J. Pérez Irizarry'), 'gabriel-j-perez-irizarry')
  assert.ok(sameName('  gabriel j. perez  irizarry', 'Gabriel J. Pérez Irizarry'))
  assert.ok(!sameName('Gabriel Perez', 'Gabriel J. Pérez Irizarry'))
  assert.ok(!sameName('', ''))
})

test('ISO weeks start on Monday and roll over the year correctly', () => {
  assert.deepEqual(isoWeek('2026-12-02'), { key: '2026-W49', start: '2026-11-30' })
  assert.deepEqual(isoWeek('2027-01-01'), { key: '2026-W53', start: '2026-12-28' })
  assert.deepEqual(isoWeek('2026-01-01T12:00:00.000Z'), { key: '2026-W01', start: '2025-12-29' })
})

test('schemas reject unknown fields, missing fields, blank strings and wrong types', () => {
  const schema = record({ name: str(3), count: int(1, 5), tags: list(str()) }, ['tags'])
  assert.deepEqual(validate(schema, { name: 'abc', count: 2 }), [])
  assert.match(validate(schema, { name: 'abc', count: 2, extra: true }).join(), /extra: unknown field/)
  assert.match(validate(schema, { count: 2 }).join(), /name: required/)
  assert.match(validate(schema, { name: '   ', count: 2 }).join(), /at least 3 characters/)
  assert.match(validate(schema, { name: 'abc', count: 9 }).join(), /at most 5/)
  assert.match(validate(schema, { name: 'abc', count: 1.5 }).join(), /expected integer/)
  assert.match(validate(schema, { name: 'abc', count: 2, tags: ['ok', 7] }).join(), /tags\[1\]: expected string/)
})

test('arguments: lists, booleans, JSON data, the rest after --, and unknown options', () => {
  const spec = { options: { title: { type: 'string', required: true }, scope: { type: 'list' }, covers: { type: 'list', split: true }, all: { type: 'boolean' }, 'timeout-ms': { type: 'number' } } }
  const parsed = parseArgs(['CR-0001', '--title', 'Hello', '--scope', 'a/**', '--scope=b,c', '--covers', 'R1,R2', '--all', '--timeout-ms', '50', '--', 'npm', 'test'], spec)
  assert.deepEqual(parsed.positionals, ['CR-0001'])
  assert.deepEqual(parsed.opts, { title: 'Hello', scope: ['a/**', 'b,c'], covers: ['R1', 'R2'], all: true, timeout_ms: 50 })
  assert.deepEqual(parsed.rest, ['npm', 'test'])
  assert.equal(parseArgs(['--title', 'x', '--no-all'], spec).opts.all, false)
  // Flags win over --data.
  assert.equal(parseArgs(['--data', '{"title":"from data","scope":["x"]}', '--title', 'from flag'], spec).opts.title, 'from flag')
  assert.deepEqual(parseArgs(['--data', '{"title":"from data","scope":["x"]}'], spec).opts.scope, ['x'])
  assert.throws(() => parseArgs(['--title', 'x', '--bogus'], spec), /Unknown option --bogus/)
  assert.throws(() => parseArgs([], spec), /Missing --title/)
  assert.throws(() => parseArgs(['--title'], spec), /needs a value/)
  assert.throws(() => parseArgs(['--title', 'x', '--data', '[1]'], spec), /JSON object/)
  assert.deepEqual(parsePairs('hazard=Wrong dose; severity=4; probability=2', ['severity', 'probability']), { hazard: 'Wrong dose', severity: 4, probability: 2 })
  assert.throws(() => parsePairs('no equals sign'), /key=value/)
})

test('scope globs: ** crosses folders, * stays in one, a bare folder covers everything below it', () => {
  assert.ok(matchesAny(['code/**'], 'code/a/b.js'))
  assert.ok(!matchesAny(['code/**'], 'codex/a.js'))
  assert.ok(matchesAny(['code/*.js'], 'code/a.js'))
  assert.ok(!matchesAny(['code/*.js'], 'code/x/a.js'))
  assert.ok(matchesAny(['code'], 'code/x/a.js'))
  assert.ok(matchesAny(['code/'], 'code/x/a.js'))
  assert.ok(matchesAny(['**/*.md'], 'a.md'))
  assert.ok(matchesAny(['**/*.md'], 'x/y/a.md'))
  assert.ok(matchesAny(['README.md'], 'README.md'))
  assert.ok(!matchesAny(['README.md'], 'docs/README.md'))
  assert.ok(matchesAny(['./code/**'], 'code/a.js'))
  assert.ok(!matchesAny([], 'anything'))
})

test('a manifest is one hash over the scope: it moves when a file changes, appears or disappears', (t) => {
  const project = makeProject({ tier: 'T1' })
  t.after(project.cleanup)
  project.write('code/a.txt', 'one')
  project.write('code/deep/b.txt', 'two')
  project.write('docs/c.txt', 'outside')
  project.write('.git/config', 'never hashed')
  project.write('qms/change-control/CR-9999.jsonl', 'never hashed')
  const scope = ['code/**']
  assert.deepEqual(listScopeFiles(project.root, scope), ['code/a.txt', 'code/deep/b.txt'])
  assert.deepEqual(listScopeFiles(project.root, ['**']).filter((file) => file.startsWith('.git') || file.startsWith('qms/change-control')), [])
  const first = computeManifest(project.root, scope)
  assert.deepEqual(computeManifest(project.root, scope), first)
  assert.equal(first.files, 2)
  project.write('docs/c.txt', 'outside changed')
  assert.equal(computeManifest(project.root, scope).sha256, first.sha256)
  project.write('code/a.txt', 'one!')
  const second = computeManifest(project.root, scope)
  assert.notEqual(second.sha256, first.sha256)
  project.write('code/new.txt', 'new')
  assert.notEqual(computeManifest(project.root, scope).sha256, second.sha256)
  fs.rmSync(project.file('code/new.txt'))
  assert.equal(computeManifest(project.root, scope).sha256, second.sha256)
  assert.equal(computeManifest(project.root, ['missing/**']).files, 0)
})

test('a record is a chain: events link to the one before and verify clean', (t) => {
  const { project, ctx, id } = ledgerProject(t)
  assert.equal(id, 'CR-0001')
  appendEvent(ctx, id, 'note', { text: 'first' }, ctx.actor)
  appendEvent(ctx, id, 'note', (events) => ({ text: `there are ${countOf(events, 'note')} notes before me` }), ctx.actor)
  const events = readStream(project.root, id)
  assert.equal(events.length, 3)
  assert.equal(events[0].prev, null)
  assert.equal(events[1].prev, events[0].hash)
  assert.equal(events[2].data.text, 'there are 1 notes before me')
  assert.deepEqual(verifyEvents(events, id), [])
  assert.deepEqual(listStreamIds(project.root, 'CR'), ['CR-0001'])
  assert.equal(createStream(ctx, 'CR', OPENING, ctx.actor).id, 'CR-0002')
})

test('tampering is detected: an edited event, a removed event, reordered events, a truncated file', (t) => {
  const { project, ctx, id } = ledgerProject(t)
  for (const text of ['one', 'two', 'three']) appendEvent(ctx, id, 'note', { text }, ctx.actor)
  const original = fs.readFileSync(streamFile(project.root, id), 'utf8')
  const restore = () => fs.writeFileSync(streamFile(project.root, id), original)

  rewrite(project, id, (lines) => lines.map((line, index) => (index === 1 ? line.replace('"one"', '"ONE"') : line)))
  assert.ok(codes(project, id).includes('bad-hash'))
  restore()

  // Edit an event and recompute its own hash: the next event no longer points at it.
  rewrite(project, id, (lines) => {
    const event = JSON.parse(lines[1])
    event.data.text = 'forged'
    event.hash = eventHash(event)
    return [lines[0], JSON.stringify(event), ...lines.slice(2)]
  })
  assert.ok(codes(project, id).includes('broken-chain'))
  restore()

  rewrite(project, id, (lines) => [lines[0], lines[2], lines[3]])
  assert.ok(codes(project, id).includes('bad-seq'))
  assert.ok(codes(project, id).includes('broken-chain'))
  restore()

  rewrite(project, id, (lines) => [lines[0], lines[2], lines[1], lines[3]])
  assert.ok(codes(project, id).includes('bad-seq'))
  restore()

  fs.writeFileSync(streamFile(project.root, id), original.slice(0, -20))
  assert.ok(codes(project, id).includes('no-trailing-newline'))
  assert.throws(() => readStream(project.root, id), /damaged/)
  restore()
  assert.deepEqual(codes(project, id), [])
})

test('the ledger refuses bad writes: wrong shape, wrong record kind, a moved head, anything after close', (t) => {
  const { project, ctx, id } = ledgerProject(t)
  assert.throws(() => appendEvent(ctx, id, 'note', { text: '' }, ctx.actor), /cannot record note/)
  assert.throws(() => appendEvent(ctx, id, 'note', { text: 'ok', extra: 1 }, ctx.actor), /unknown field/)
  assert.throws(() => appendEvent(ctx, id, 'statement.withdrawn', { id: 'HS-0001', reason: 'x' }, ctx.actor), /does not belong in a CR record/)
  assert.throws(() => appendEvent(ctx, 'CR-0042', 'note', { text: 'x' }, ctx.actor), /does not exist/)
  assert.throws(() => appendEvent(ctx, 'bogus', 'note', { text: 'x' }, ctx.actor), /not a record id/)
  assert.throws(() => appendEvent(ctx, id, 'note', { text: 'x' }, ctx.actor, { expectHead: 'f'.repeat(64) }), /changed while/)
  appendEvent(ctx, id, 'cr.closed', { outcome: 'cancelled', note: 'stop', manifest: null }, ctx.actor)
  assert.throws(() => appendEvent(ctx, id, 'work.recorded', { summary: 'late', files: [] }, ctx.actor), /is closed/)
  appendEvent(ctx, id, 'note', { text: 'a note is still allowed after close' }, ctx.actor)
  assert.deepEqual(verifyEvents(readStream(project.root, id), id), [])
  assert.equal(readStream(project.root, id).length, 3)
})

test('a clock that runs backwards is refused on write and reported on verify', (t) => {
  const { project, ctx, id } = ledgerProject(t)
  appendEvent(ctx, id, 'note', { text: 'now' }, ctx.actor)
  const past = { ...ctx, now: () => new Date('2020-01-01T00:00:00.000Z') }
  assert.throws(() => appendEvent(past, id, 'note', { text: 'earlier' }, ctx.actor), /behind the last event/)
  rewrite(project, id, (lines) => {
    const event = JSON.parse(lines[1])
    event.ts = '2020-01-01T00:00:00.000Z'
    event.hash = eventHash(event)
    return [lines[0], JSON.stringify(event)]
  })
  assert.ok(codes(project, id).includes('clock-backwards'))
})
