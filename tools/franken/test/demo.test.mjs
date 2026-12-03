// demo: the simulated project verifies clean, covers every status and the stories the control room shows,
// and comes out the same every time.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, describe, test } from 'node:test'
import { verifyAll } from '../lib/check.mjs'
import { DEFAULT_WEEKS, MAX_WEEKS, MIN_WEEKS, demoContext, generateDemo } from '../lib/demo.mjs'
import { buildState } from '../lib/state.mjs'
import { CLI, REPO, hermeticEnv } from './helpers.mjs'

const STATUSES = ['defining', 'in-progress', 'in-review', 'rejected', 'approved', 'released', 'cancelled']
const EXPECTED_CHANGES = 30
const temps = []
const tempDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-demo-')))
  temps.push(dir)
  return dir
}
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true })
})

const first = generateDemo({ out: path.join(tempDir(), 'demo') })
const state = buildState(demoContext(first.root, first.now))
const byTitle = (title) => state.changes.find((change) => change.title.startsWith(title))

describe('the demo project', () => {
  test('verifies clean', () => {
    const result = verifyAll({ root: first.root })
    assert.deepEqual(result.problems.filter((problem) => problem.level === 'error'), [])
    assert.ok(result.streams.length > EXPECTED_CHANGES, 'changes and human records are all there')
  })

  test('is marked as a demo at tier T3, with simulated signatures and a pinned clock', () => {
    assert.equal(state.project.demo, true)
    assert.equal(state.project.tier, 'T3')
    const events = fs.readFileSync(path.join(first.root, 'qms/change-control/CR-0001.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.ok(events.every((event) => event.clock === 'simulated'))
    assert.ok(events.filter((event) => event.type === 'signature').every((event) => event.data.method === 'simulated'))
  })

  test('has thirty changes over about twelve weeks, in every status', () => {
    assert.equal(state.changes.length, EXPECTED_CHANGES)
    assert.equal(first.weeks, DEFAULT_WEEKS)
    const statuses = new Set(state.changes.map((change) => change.status))
    for (const status of STATUSES) assert.ok(statuses.has(status), `no change is ${status}`)
    const opened = state.changes.map((change) => Date.parse(change.opened_at))
    const spanWeeks = (Math.max(...opened) - Math.min(...opened)) / (7 * 86_400_000)
    assert.ok(spanWeeks > DEFAULT_WEEKS - 2 && spanWeeks <= DEFAULT_WEEKS, `changes span ${spanWeeks} weeks`)
  })

  test('has rejections by an agent and by a human', () => {
    const reviewRejections = state.changes.flatMap((change) => change.reviews.filter((review) => review.verdict === 'reject'))
    const humanRejections = state.changes.flatMap((change) => change.signatures.filter((signature) => signature.meaning === 'rejection'))
    assert.ok(reviewRejections.length >= 3)
    assert.ok(humanRejections.length >= 2)
    assert.ok(reviewRejections.every((review) => review.findings.length > 0), 'every rejection carries a finding')
  })

  test('has a deviation with its corrective change, released', () => {
    const deviated = state.changes.find((change) => change.deviations.length)
    assert.ok(deviated)
    const [deviation] = deviated.deviations
    const corrective = state.changes.find((change) => change.id === deviation.corrective)
    assert.equal(corrective.corrects, deviated.id)
    assert.equal(corrective.status, 'released')
    assert.equal(deviation.attributed_to, 'agent:test-engineer')
  })

  test('refines the content writer after rejections, and it does better afterwards', () => {
    const refine = byTitle('Content writer: state the basis')
    assert.equal(refine.kind, 'agent')
    assert.equal(refine.status, 'released')
    const card = state.scorecards.agents.find((item) => item.id === 'content-writer')
    const versions = Object.keys(card.by_version).sort()
    assert.equal(versions.length, 2, 'two versions of the writer did work')
    const [before, afterRefine] = versions.map((version) => card.by_version[version])
    assert.equal(before.first_pass, 0)
    assert.ok(before.rejected >= 2)
    assert.equal(afterRefine.rejected, 0)
    assert.equal(afterRefine.first_pass, afterRefine.decided)
    assert.ok(afterRefine.decided >= 2)
    const definition = JSON.parse(fs.readFileSync(path.join(first.root, 'org/agents/content-writer.json'), 'utf8'))
    assert.equal(definition.version, versions[1])
    assert.match(definition.instructions, /basis of every number/)
  })

  test('leaves changes waiting for a signature', () => {
    const kinds = new Set(state.inbox.map((item) => item.kind))
    for (const kind of ['approval', 'requirements-approval', 'close', 'rework', 'attestation']) assert.ok(kinds.has(kind), `the inbox has no ${kind} item`)
    const waiting = state.changes.filter((change) => change.awaiting === 'human')
    assert.ok(waiting.length >= 3)
  })

  test('moves effort from engineering to marketing and CRM', () => {
    const weeks = state.allocation.weeks
    assert.ok(weeks.length >= DEFAULT_WEEKS)
    const shareOf = (week, department) => {
      const total = Object.values(week.departments).reduce((sum, units) => sum + units.tokens, 0)
      return (week.departments[department]?.tokens ?? 0) / total
    }
    const [early, late] = [weeks[0], weeks.at(-1)]
    assert.ok(shareOf(late, 'engineering') < shareOf(early, 'engineering'))
    assert.ok(shareOf(late, 'marketing') > shareOf(early, 'marketing'))
    assert.ok(shareOf(late, 'crm') > shareOf(early, 'crm'))
    // Marketing and CRM work is content; it starts halfway through and makes up about a third of the changes.
    const content = state.changes.filter((change) => change.kind === 'content')
    assert.ok(content.length >= 10)
    assert.ok(content.every((change) => Date.parse(change.opened_at) > Date.parse(state.changes[0].opened_at) + 5 * 7 * 86_400_000))
  })

  test('traces requirements to attested statements, with one directive left unaddressed', () => {
    assert.ok(state.trace.rows.length >= EXPECTED_CHANGES - 2)
    assert.equal(state.trace.unaddressed.length, 1)
    const blocked = byTitle('Follow-up after the webinar')
    assert.equal(blocked.status, 'defining')
    assert.ok(blocked.requirements[0].unattested_sources.length, 'its source is not attested')
  })
})

describe('determinism', () => {
  const second = generateDemo({ out: path.join(tempDir(), 'demo') })
  const files = (root, dir) => fs.readdirSync(path.join(root, dir)).sort()

  test('writes the same human record and usage, byte for byte', () => {
    for (const dir of ['qms/human-record', 'qms/telemetry']) {
      assert.deepEqual(files(second.root, dir), files(first.root, dir))
      for (const file of files(first.root, dir)) assert.equal(fs.readFileSync(path.join(second.root, dir, file), 'utf8'), fs.readFileSync(path.join(first.root, dir, file), 'utf8'), `${dir}/${file} differs`)
    }
  })

  test('writes the same changes and timelines; only measured run times may differ', () => {
    const other = buildState(demoContext(second.root, second.now))
    const shape = (s) => s.changes.map((change) => ({ id: change.id, status: change.status, phase: change.phase, title: change.title, timeline: change.timeline.map(({ at, type, by, summary }) => ({ at, type, by, summary })) }))
    assert.deepEqual(shape(other), shape(state))
    assert.equal(second.now.toISOString(), first.now.toISOString())
  })
})

describe('the output folder', () => {
  test('an earlier demo is replaced', () => {
    const out = path.join(tempDir(), 'demo')
    generateDemo({ out, weeks: MIN_WEEKS })
    fs.writeFileSync(path.join(out, 'stray.txt'), 'old\n')
    const again = generateDemo({ out, weeks: MIN_WEEKS })
    assert.ok(!fs.existsSync(path.join(out, 'stray.txt')))
    assert.equal(verifyAll({ root: again.root }).ok, true)
  })

  test('a folder that is not an earlier demo is never touched', () => {
    const out = tempDir()
    fs.writeFileSync(path.join(out, 'mine.txt'), 'keep\n')
    assert.throws(() => generateDemo({ out }), { code: 'unsafe-out' })
    assert.deepEqual(fs.readdirSync(out), ['mine.txt'])
  })

  test('the template itself, or a folder holding it, is refused', () => {
    assert.throws(() => generateDemo({ out: REPO }), { code: 'unsafe-out' })
    assert.throws(() => generateDemo({ out: path.dirname(REPO) }), { code: 'unsafe-out' })
  })

  test('weeks outside the range are refused', () => {
    for (const weeks of [MIN_WEEKS - 1, MAX_WEEKS + 1, 10.5]) assert.throws(() => generateDemo({ out: path.join(tempDir(), 'demo'), weeks }), /--weeks must be/)
  })
})

describe('the command', () => {
  test('writes the demo and, when the control room is installed, its page', () => {
    const out = path.join(tempDir(), 'demo')
    const result = spawnSync(process.execPath, [CLI, 'demo', '--out', out, '--json'], { cwd: REPO, encoding: 'utf8', env: hermeticEnv() })
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
    const data = JSON.parse(result.stdout)
    assert.equal(data.changes, EXPECTED_CHANGES)
    const dashboardInstalled = fs.existsSync(path.join(REPO, 'tools/franken/commands/dashboard.mjs'))
    if (dashboardInstalled) {
      assert.ok(data.dashboard && fs.existsSync(data.dashboard), 'the control room page was written')
      assert.match(fs.readFileSync(data.dashboard, 'utf8'), /Batch record review assistant/)
    } else assert.equal(data.dashboard, null)
  })
})
