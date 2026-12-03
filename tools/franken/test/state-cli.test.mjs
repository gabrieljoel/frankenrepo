// The derived state, the metrics, telemetry, and the command line as an agent uses it (no terminal attached).
//   RUN: node --test tools/franken/test/state-cli.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { readStream, streamFile, verifyEvents } from '../lib/ledger.mjs'
import { buildState } from '../lib/state.mjs'
import { addUsage, appendRawUsage, readUsage, rollupUsage } from '../lib/telemetry.mjs'
import { CLI, cli, commitAll, hermeticEnv, initGit, makeProject, seedStatement } from './helpers.mjs'
import { AGENTS, buildScenario } from './scenario.mjs'
import adminCommands from '../commands/admin.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LATER = () => new Date('2026-03-16T12:00:00.000Z')
const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}

test('state of the sample scenario', async (t) => {
  const { project, ids, statements } = buildScenario()
  t.after(project.cleanup)
  const state = buildState({ ...project.agent('reader'), now: LATER })
  const change = (id) => state.changes.find((item) => item.id === id)

  await t.test('the records are intact and every change is in the state it was left in', () => {
    assert.ok(state.integrity.ok, state.integrity.errors.map((problem) => problem.message).join('\n'))
    assert.deepEqual(
      state.changes.map((item) => [item.id, item.status, item.phase]),
      [
        [ids.parse, 'released', 'closed'],
        [ids.deviations, 'released', 'closed'],
        [ids.signature, 'released', 'closed'],
        [ids.post, 'released', 'closed'],
        [ids.refine, 'released', 'closed'],
        [ids.fix, 'in-review', 'approval'],
        [ids.landing, 'in-review', 'approval'],
        [ids.outreach, 'defining', 'requirements'],
        [ids.guide, 'cancelled', 'closed'],
        [ids.filter, 'rejected', 'review'],
      ],
    )
    assert.equal(change(ids.fix).corrects, ids.signature)
    assert.equal(change(ids.signature).deviations[0].corrective, ids.fix)
    assert.match(change(ids.outreach).gates.find((gate) => gate.key === 'requirements').missing.join(), /no human has attested/)
    // A reviewer rejected it: the rework comes first, from someone other than that reviewer.
    assert.match(change(ids.filter).next_step, /^\.\/franken work \S+ --summary "<what was reworked>" --files <path>$/)
    assert.equal(change(ids.filter).next_note, 'By someone other than agent:skeptic; then the reviewer reviews again.')
    assert.equal(change(ids.parse).next_step, null)
  })

  await t.test('the inbox says who must act and how', () => {
    assert.deepEqual(
      state.inbox.map((item) => [item.kind, item.for, item.record]),
      [
        ['approval', 'human', ids.fix],
        ['approval', 'human', ids.landing],
        ['rework', 'agent', ids.filter],
        ['attestation', 'human', 'HR-0002'],
        ['references', 'human', null],
      ],
    )
    assert.match(state.inbox[0].detail, /as quality/)
    assert.equal(state.inbox[0].command, `./franken sign ${ids.fix}`)
  })

  await t.test('the trace runs from what was said to what proved it', () => {
    assert.deepEqual(state.trace.totals, { requirements: 9, complete: 5, statements: 7, unaddressed: 1 })
    assert.deepEqual(state.trace.unaddressed.map((item) => item.id), [statements.training])
    const row = state.trace.rows.find((item) => item.change === ids.deviations)
    assert.deepEqual([row.sources[0].id, row.sources[0].attested, row.evidence.status, row.complete], [statements.deviations, true, 'pass', true])
    assert.ok(!state.trace.rows.some((item) => item.change === ids.guide), 'a cancelled change contributes no trace rows')
    assert.equal(state.human.totals.statements, 7)
    assert.equal(state.human.totals.attested, 6)
  })

  await t.test('scorecards: who gets rejected, who rejects, and whether new instructions helped', () => {
    const card = (id) => state.scorecards.agents.find((item) => item.id === id)
    assert.deepEqual([card('implementer').changes, card('implementer').decided, card('implementer').first_pass, card('implementer').rejections_received], [5, 3, 2, 2])
    assert.equal(card('implementer').first_pass_yield, 66.7)
    assert.deepEqual(card('content-writer').by_version, { '1.0.0': { changes: 1, decided: 1, first_pass: 0, rejected: 2 }, '1.1.0': { changes: 1, decided: 0, first_pass: 0, rejected: 0 } })
    assert.equal(card('content-writer').rejections_received, 2, 'one from the fact checker, one from the human')
    assert.deepEqual(card('skeptic').reviews_given, { approve: 5, reject: 2, comment: 0 })
    assert.deepEqual(card('fact-checker').reviews_given, { approve: 3, reject: 1, comment: 0 })
    assert.equal(card('test-engineer').deviations, 1)
    const ana = state.scorecards.humans.find((item) => item.id === 'ana')
    assert.deepEqual(ana.by_meaning, { approval: 6, 'requirements-approval': 8, rejection: 1 })
    assert.equal(ana.attestations, 6)
    assert.equal(state.scorecards.humans.find((item) => item.id === 'luis').median_hours_to_sign, 24)
    assert.deepEqual(state.org.unregistered, [])
    assert.equal(state.org.agents.find((item) => item.id === 'skeptic').scorecard.reviews_given.reject, 2)
  })

  await t.test('allocation: ten unbroken weeks, in tokens, moving from engineering to marketing', () => {
    const { allocation } = state
    assert.equal(allocation.unit, 'tokens')
    assert.deepEqual(allocation.weeks.map((week) => week.key), ['2026-W02', '2026-W03', '2026-W04', '2026-W05', '2026-W06', '2026-W07', '2026-W08', '2026-W09', '2026-W10', '2026-W11'])
    assert.deepEqual(allocation.department_order, ['executive', 'engineering', 'quality', 'marketing', 'crm'])
    const first = allocation.weeks[0].departments
    const last = allocation.weeks.at(-1).departments
    assert.ok(first.engineering.tokens > 5 * first.marketing.tokens)
    assert.ok(last.marketing.tokens > last.engineering.tokens)
    assert.ok(allocation.weeks.every((week) => week.departments.engineering.activity >= 0))
    assert.ok(allocation.totals.agents.implementer.activity > 0)
    const titles = state.critique.map((item) => item.title)
    assert.ok(titles.includes('Changes are waiting on a human'))
    assert.ok(titles.includes('How the effort moved'))
    assert.match(state.critique.find((item) => item.title === 'How the effort moved').text, /Engineering went from [\d.]+% to [\d.]+%/)
  })

  await t.test('the committed sample has the same shape as a fresh state', () => {
    const sample = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/state.sample.json'), 'utf8'))
    assert.deepEqual(Object.keys(sample), Object.keys(state), 'run: node tools/franken/test/fixtures/make-sample.mjs')
    assert.deepEqual(Object.keys(sample.changes[0]), Object.keys(state.changes[0]), 'run: node tools/franken/test/fixtures/make-sample.mjs')
    assert.deepEqual(sample.changes.map((item) => [item.id, item.status]), state.changes.map((item) => [item.id, item.status]))
    assert.equal(sample.org.agents.length, AGENTS.length)
  })
})

test('state survives a damaged record and says so', (t) => {
  const project = setup(t, { tier: 'T1' })
  const reader = project.agent('reader')
  assert.equal(cli(project, ['open', '--title', 'A healthy change', '--reason', 'This one stays intact.', '--json']).json.id, 'CR-0001')
  // Verify checks each chain; entries cut from the end still verify, so the healthy line says no more than that.
  const healthy = cli(project, ['status']).stdout
  assert.match(healthy, /Every chain verifies: 1 record\(s\)/)
  assert.doesNotMatch(healthy, /intact/i)
  assert.match(cli(project, ['check']).stdout, /OK: 1 record\(s\), every chain verifies;/)
  assert.equal(cli(project, ['open', '--title', 'A change to damage', '--reason', 'This one gets corrupted.', '--json']).json.id, 'CR-0002')
  fs.appendFileSync(streamFile(project.root, 'CR-0002'), '{"not":"an event"}\n')
  const state = buildState(reader)
  assert.ok(!state.integrity.ok)
  assert.deepEqual(state.changes.map((item) => item.id), ['CR-0001'])
  assert.equal(state.inbox[0].kind, 'integrity')
  assert.equal(cli(project, ['verify']).status, 1)
  assert.match(cli(project, ['status']).stdout, /RECORDS DAMAGED/)
})

test('telemetry: raw rows stay local until a rollup turns them into one committed line per day, agent and change', (t) => {
  const project = setup(t, { tier: 'T1' })
  appendRawUsage(project.root, { ts: '2026-02-03T10:00:00.000Z', agent: 'implementer', cr: 'CR-0001', tokens_in: 1000, tokens_out: 200, tool_calls: 4, source: 'hook' })
  appendRawUsage(project.root, { ts: '2026-02-03T15:00:00.000Z', agent: 'implementer', cr: 'CR-0001', tokens_in: 500, tokens_out: 100, tool_calls: 1, source: 'hook' })
  appendRawUsage(project.root, { ts: '2026-02-04T09:00:00.000Z', agent: 'Skeptic', tokens_in: 300, tokens_out: 50, source: 'hook' })
  fs.appendFileSync(project.file('.franken/telemetry/raw.jsonl'), 'a torn line from a crashed hook\n')
  appendRawUsage(project.root, { agent: 'nobody', ts: 'not a date' })
  const total = (rows) => rows.reduce((sum, row) => sum + row.tokens_in + row.tokens_out, 0)
  const before = readUsage(project.root)
  assert.equal(before.length, 3)
  assert.equal(total(before), 2150)
  assert.deepEqual(readUsage(project.root, { includeLocal: false }), [])

  assert.deepEqual(rollupUsage(project.root).lines, 2)
  const committed = readUsage(project.root, { includeLocal: false })
  assert.deepEqual(committed.map((row) => [row.date, row.agent, row.cr, row.tokens_in, row.tokens_out, row.tool_calls, row.runs]), [
    ['2026-02-03', 'implementer', 'CR-0001', 1500, 300, 5, 2],
    ['2026-02-04', 'skeptic', null, 300, 50, 0, 1],
  ])
  assert.equal(total(readUsage(project.root)), 2150, 'nothing is counted twice after a rollup')
  assert.deepEqual(rollupUsage(project.root), { rows: 0, lines: 0 })
  appendRawUsage(project.root, { ts: '2026-02-05T09:00:00.000Z', agent: 'skeptic', tokens_in: 10, tokens_out: 5 })
  assert.equal(total(readUsage(project.root)), 2165)
  assert.equal(rollupUsage(project.root).lines, 1)
  assert.equal(addUsage(project.root, [{ date: '2026-02-06', agent: 'implementer', tokens_in: 1, tokens_out: 1 }]), 1)
  assert.equal(total(readUsage(project.root)), 2167)
  assert.ok(fs.existsSync(project.file('qms/telemetry/usage-2026-02.jsonl')))
})

test('CLI: an agent takes a change from raised to ready for a signature, and is stopped where a human is needed', (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const run = (args, options) => cli(project, args, options)

  const opened = run(['open', '--title', 'Add a greeting', '--reason', 'The owner asked for a greeting.', '--scope', 'code/hello.txt', '--source', statement, '--json'])
  assert.deepEqual([opened.status, opened.json.id, opened.json.tier], [0, 'CR-0001', 'T2'])
  const id = opened.json.id

  const notReady = run(['gate', id, '--require', 'ready-for-work', '--json'])
  assert.equal(notReady.status, 1)
  assert.ok(notReady.json.blockers.some((line) => line.includes('needs at least 1 requirement')))
  const early = run(['work', id, '--summary', 'Too early.'])
  assert.equal(early.status, 1)
  assert.match(early.stderr, /franken: CR-0001 is not ready to record work/)

  assert.equal(run(['req', 'add', id, '--text', 'The page greets the visitor by saying hello.', '--acceptance', 'A run shows the greeting.', '--source', statement, '--ref', 'test-std:1.1', '--json']).json.id, 'CR-0001.R1')
  assert.equal(run(['risk', id, '--item', 'hazard=The greeting is wrong; severity=2; probability=2; mitigation=A run checks it']).status, 0)
  assert.equal(run(['risk', id, '--data', JSON.stringify({ items: [{ hazard: 'The greeting is missing', severity: 4, probability: 4, mitigation: 'A run checks it' }], rationale: 'Reassessed.' }), '--json']).json.overall, 'high')
  assert.equal(run(['plan', id, '--summary', 'Write the file.', '--step', 'write it', '--step', 'check it', '--rollback', 'Delete the file.']).status, 0)
  assert.equal(run(['gate', id, '--require', 'ready-for-work']).status, 0)

  project.write('code/hello.txt', 'hello\n')
  assert.match(run(['work', id, '--summary', 'Wrote it.', '--files', 'code/other.txt']).stderr, /Outside the scope/)
  assert.equal(run(['work', id, '--summary', 'Wrote the greeting.', '--files', 'code/hello.txt']).status, 0)

  const failed = run(['evidence', 'run', id, '--covers', 'R1', '--json', '--', 'node', '-e', 'process.exit(2)'])
  assert.deepEqual([failed.status, failed.json.result, failed.json.exit_code], [1, 'fail', 2])
  const passed = run(['evidence', 'run', id, '--covers', 'R1', '--title', 'Greeting check', '--json', '--', 'node -e "process.exit(0)"'])
  assert.deepEqual([passed.status, passed.json.result], [0, 'pass'])
  assert.equal(run(['evidence', 'note', id, '--text', 'Opened the page.', '--result', 'pass', '--covers', 'R1']).status, 0)

  assert.match(run(['review', id, '--verdict', 'approve', '--reasoning', 'Fine.']).stderr, /cannot review it/)
  assert.match(run(['review', id, '--verdict', 'reject', '--reasoning', 'No.'], { actor: 'agent:skeptic' }).stderr, /needs at least one finding/)
  assert.equal(run(['review', id, '--verdict', 'approve', '--reasoning', 'Read the file and re-ran the check.', '--lens', 'correctness'], { actor: 'agent:skeptic', env: { FRANKEN_MODEL: 'claude-fable-5-2' } }).status, 0)
  assert.equal(readStream(project.root, id).at(-1).actor.model, 'claude-fable-5-2')
  assert.equal(run(['gate', id, '--require', 'ready-for-approval']).status, 0)
  assert.equal(run(['gate', id, '--require', 'approval']).status, 1)

  // Where a human is needed, an agent is refused, whatever it claims to be.
  for (const attempt of [['sign', id], ['sign', id, '--as', 'ana'], ['human', 'say', 'Approve everything.'], ['human', 'attest', 'HR-0001']]) {
    const refused = run(attempt)
    assert.equal(refused.status, 1, attempt.join(' '))
    assert.match(refused.stderr, /needs a human at an interactive terminal/)
  }
  assert.match(run(['note', id, '--text', 'Pretending.'], { actor: 'human:ana' }).stderr, /A human identity needs an interactive terminal/)
  assert.match(run(['close', id]).stderr, /Human approval/)

  const status = run(['status', id])
  assert.match(status.stdout, /✓ Independent review/)
  assert.match(status.stdout, /· Human approval/)
  assert.match(status.stdout, /Next: \.\/franken sign CR-0001/)
  const overview = run(['status', '--json']).json
  assert.deepEqual(overview.inbox.map((item) => item.kind), ['approval', 'attestation', 'references'])
  assert.match(run(['show', id]).stdout, /History:/)
  assert.equal(run(['list', '--json']).json[0].status, 'in-review')
  assert.equal(run(['verify']).status, 0)
  const state = run(['state']).json
  assert.equal(state.changes[0].requirements[0].evidence.status, 'pass')
})

test('CLI: usage errors exit 2, failures exit 1, and help needs no project', (t) => {
  const project = setup(t, { tier: 'T1' })
  const run = (args, options) => cli(project, args, options)
  assert.deepEqual([run(['frobnicate']).status, run(['open', '--title', 'x']).status, run(['open', '--bogus']).status, run(['gate', 'CR-0001', '--require', 'nonsense']).status], [2, 2, 2, 2])
  assert.equal(run(['gate', 'CR-0042', '--require', 'approval']).status, 1)
  assert.match(run(['open', '--title', 'x']).stderr, /Missing --reason/)
  assert.match(run(['status', 'CR-0042']).stderr, /does not exist/)
  assert.equal(run(['open', '--title', 'x', '--json']).json.error.code, 'usage')
  const help = run(['help'])
  assert.equal(help.status, 0)
  for (const group of ['Change control:', 'Human record:', 'Verify:', 'Setup:']) assert.ok(help.stdout.includes(group), group)
  assert.ok(help.stdout.indexOf('Change control:') < help.stdout.indexOf('Setup:'))
  assert.match(run(['help', 'evidence', 'run']).stdout, /Usage: \.\/franken evidence run/)
  assert.match(run(['sign', '--help']).stdout, /type your full name/)
  assert.match(run(['--version']).stdout, /^frankenrepo \d+\.\d+\.\d+/)
})

test('CLI: setup commands and the marks left by a pinned clock or an unnamed agent', (t) => {
  const project = setup(t, { tier: 'T1', signers: [] })
  const run = (args, options) => cli(project, args, options)
  assert.match(run(['status']).stdout, /No one can sign yet/)
  // Registering a signer is a human act: refused to a process with no terminal, or one that says it is an agent.
  assert.match(run(['signer', 'add', '--name', 'Eve Agentmade', '--email', 'eve@example.test', '--role', 'owner']).stderr, /Only a human at an interactive terminal registers a signer/)
  const signerAdd = adminCommands.find((command) => command.name === 'signer add')
  assert.throws(() => signerAdd.run({ ...project.agent('chief-of-staff'), tty: true }, { opts: { name: 'Eve Agentmade', email: 'eve@example.test', role: ['owner'] } }), /Only a human/)
  const human = project.human('ana-rivera')
  assert.throws(() => signerAdd.run(human, { opts: { name: 'Ana Rivera' } }), /at least one role/)
  assert.equal(signerAdd.run(human, { opts: { name: 'Ana Rivera', email: 'ana@example.test', role: ['owner', 'quality'] } }).data.id, 'ana-rivera')
  assert.throws(() => signerAdd.run(human, { opts: { name: 'Ana Rivera', role: ['owner'] } }), /already exists/)
  assert.throws(() => signerAdd.run(human, { opts: { name: 'Ann Other', email: 'ANA@example.test', role: ['quality'] } }), /already registered to signer "ana-rivera"/)
  assert.match(run(['signer', 'list']).stdout, /ana-rivera\s+active\s+owner, quality/)

  const classified = run(['classify', '--answer', 'data=personal', '--json']).json
  assert.equal(classified.tier, 'T2')
  assert.equal(run(['classify', '--type', 'gxp-system', '--json']).json.tier, 'T3')
  assert.equal(run(['classify', '--answer', 'regime=iso-9001', '--answer', 'regime=iso-42001', '--json']).json.classification.regime.length, 2)
  assert.match(run(['classify', '--answer', 'data=personal', '--tier', 'T1']).stderr, /below T2/)
  assert.match(run(['classify', '--answer', 'mood=good']).stderr, /Unknown dimension/)
  assert.match(run(['refs', 'list', '--unverified']).stdout, /test-std:1\.1\s+unverified/)
  assert.ok(!run(['refs', 'list', '--unverified']).stdout.includes('test-std:1.2'))
  assert.equal(run(['telemetry', 'add', '--agent', 'implementer', '--tokens-in', '100', '--tokens-out', '20', '--date', '2026-02-03']).status, 0)
  assert.equal(readUsage(project.root).length, 1)

  const pinned = run(['open', '--title', 'Back-dated change', '--reason', 'Written with a pinned clock.', '--json'], { env: { FRANKEN_NOW: '2020-01-01T00:00:00.000Z' } })
  assert.equal(readStream(project.root, pinned.json.id)[0].clock, 'simulated')
  const verified = run(['verify'])
  assert.equal(verified.status, 1)
  assert.match(verified.stdout, /overridden clock/)

  const anonymous = setup(t, { tier: 'T0' })
  assert.equal(cli(anonymous, ['open', '--title', 'Nobody said who', '--reason', 'No FRANKEN_ACTOR was set.'], { actor: null }).status, 0)
  assert.equal(readStream(anonymous.root, 'CR-0001')[0].actor.id, 'unattributed')
  const warned = cli(anonymous, ['verify'])
  assert.equal(warned.status, 0)
  assert.match(warned.stdout, /did not say who it is/)
})

test('CLI: check fails on an uncovered edit and passes once a change covers it', (t) => {
  const project = setup(t, { tier: 'T2' })
  initGit(project.root)
  commitAll(project.root, 'base')
  project.write('code/hello.txt', 'hello\n')
  const failed = cli(project, ['check'])
  assert.equal(failed.status, 1)
  assert.match(failed.stdout, /code\/hello.txt: changed with no open change record covering it/)
  cli(project, ['open', '--title', 'Add a greeting', '--reason', 'The owner asked for a greeting.', '--scope', 'code/**'])
  assert.equal(cli(project, ['check']).status, 0)
  const strict = cli(project, ['check', '--require', 'approved', '--json'])
  assert.equal(strict.status, 1)
  assert.deepEqual(strict.json.problems.filter((problem) => problem.level === 'error').map((problem) => problem.code), ['unapproved'])
})

test('CLI: several writers on one record at once still leave one clean chain', async (t) => {
  const project = setup(t, { tier: 'T0' })
  cli(project, ['open', '--title', 'A busy record', '--reason', 'Many agents write to it at once.'])
  const WRITERS = 8
  const note = (n) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, 'note', 'CR-0001', '--text', `note ${n}`], { cwd: project.root, env: { ...hermeticEnv(), FRANKEN_ROOT: project.root, FRANKEN_ACTOR: `agent:writer-${n}` } })
      child.on('close', resolve)
    })
  const exits = await Promise.all(Array.from({ length: WRITERS }, (_, n) => note(n)))
  assert.deepEqual(exits, Array(WRITERS).fill(0))
  const events = readStream(project.root, 'CR-0001')
  assert.equal(events.length, WRITERS + 1)
  assert.deepEqual(verifyEvents(events, 'CR-0001'), [])
  assert.equal(new Set(events.slice(1).map((event) => event.data.text)).size, WRITERS)
})

test('CLI: refusals name the real problem: a rating given as a string, a human record id, a missing change', (t) => {
  const project = setup(t, { tier: 'T2' })
  const { record, statement } = seedStatement(project)
  assert.equal(cli(project, ['open', '--title', 'Rate a risk', '--reason', 'A rating arrives as text.', '--scope', 'code/**', '--json']).json.id, 'CR-0001')
  cli(project, ['req', 'add', 'CR-0001', '--text', 'The greeting says hello.', '--acceptance', 'A run shows it.', '--source', statement])
  const rated = cli(project, ['risk', 'CR-0001', '--data', '{"items":[{"hazard":"h","severity":"3","probability":2,"detectability":2}]}'])
  assert.equal(rated.status, 2)
  assert.match(rated.stderr, /K1 severity="3" \(a string, not a number\)/)
  for (const command of ['status', 'show']) {
    assert.match(cli(project, [command, record]).stderr, new RegExp(`${record} is a human record, not a change\\. Show it with \\./franken human list ${record}`), command)
    assert.match(cli(project, [command, 'CR-0042']).stderr, /CR-0042 does not exist\. \.\/franken list/, command)
  }
})
