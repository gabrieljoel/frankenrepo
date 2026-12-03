// Fix round 2026-12-02, engine-out: --out never lands on a record (B1), the guard reads --out, fails closed for
// writes it cannot judge, reads the rarer spellings, and no control or bidi character reaches a terminal (M2).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { eventHash } from '../lib/canon.mjs'
import { addNote, addRequirement, openChange, recordReview } from '../lib/changes.mjs'
import { addStatement, attestStatements, openHumanRecord } from '../lib/human.mjs'
import { readStream, streamFile } from '../lib/ledger.mjs'
import { visible, jsonVisible, refusedCharacter } from '../lib/text.mjs'
import { decide } from '../hooks/guard.mjs'
import { MAX_STDIN_BYTES } from '../hooks/common.mjs'
import { CLI, REPO, cli, defineAndBuild, makeProject, seedStatement } from './helpers.mjs'

const GUARD = path.join(REPO, 'tools/franken/hooks/guard.mjs')
const EXIT_DENY = 2
const ESC = '\u001b'
const RLO = '‮'

const sha = (file) => fs.readFileSync(file, 'utf8')

// The CLI as an agent runs it, without an actor: dashboard, state and demo need none.
function run(cwd, root, args) {
  const env = { ...process.env, FRANKEN_ROOT: root }
  delete env.FRANKEN_ACTOR
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8' })
}

function hookEnv(project, extra = {}) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: project.root, ...extra }
  if (!('FRANKEN_ACTOR' in extra)) delete env.FRANKEN_ACTOR
  if (!('FRANKEN_ROOT' in extra)) delete env.FRANKEN_ROOT
  return env
}
const bash = (project, command, env = {}) => decide({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: project.root }, hookEnv(project, env))
const write = (project, file) => decide({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(project.root, file), content: 'x' }, cwd: project.root }, hookEnv(project))

function definedProject(tier = 'T2') {
  const project = makeProject({ tier })
  const { statement } = seedStatement(project)
  defineAndBuild(project, { statement })
  return project
}

// An event appended the way a record written before a check would hold it: straight into the file.
function appendRaw(project, id, type, data) {
  const events = readStream(project.root, id)
  const last = events.at(-1)
  const event = { v: 1, stream: id, seq: last.seq + 1, ts: new Date(Date.parse(last.ts) + 1000).toISOString(), type, actor: last.actor, data, prev: last.hash }
  event.hash = eventHash(event)
  fs.appendFileSync(streamFile(project.root, id), `${JSON.stringify(event)}\n`)
}

// ---------------------------------------------------------------------------------------------------------
// B1 (engine#0, guardrails#1): the engine

test('B1: dashboard and state --out refuse a record, signers, generated and governed paths, however spelled', (t) => {
  const project = definedProject()
  t.after(() => project.cleanup())
  const record = project.file('qms/change-control/CR-0001.jsonl')
  const before = sha(record)
  fs.mkdirSync(project.file('notes'), { recursive: true })
  fs.symlinkSync(record, project.file('notes/record-link.html'))
  fs.symlinkSync(project.file('qms/change-control/CR-0099.jsonl'), project.file('notes/dangling.html'))
  fs.symlinkSync(project.file('qms/change-control'), project.file('notes/records'))
  const refused = [
    ['dashboard', '--out', 'qms/change-control/CR-0001.jsonl'],
    ['dashboard', '--out=qms/change-control/CR-0001.jsonl'],
    ['dashboard', '--out', 'code/../qms/change-control/CR-0001.jsonl'],
    ['dashboard', '--out', 'QMS/Change-Control/CR-0001.jsonl'],
    ['dashboard', '--out', record],
    ['dashboard', '--out', 'notes/record-link.html'],
    ['dashboard', '--out', 'notes/dangling.html'],
    ['dashboard', '--out', 'notes/records/CR-0001.jsonl'],
    ['dashboard', '--out', 'qms/signers.json'],
    ['dashboard', '--out', '.claude/agents/x.md'],
    ['dashboard', '--out', 'code/page.html'],
    ['state', '--out', 'qms/human-record/HR-0001.jsonl'],
    ['state', '--out=qms/signers.json'],
    ['state', '--data', '{"out":"qms/change-control/CR-0001.jsonl"}'],
  ]
  for (const args of refused) {
    const result = run(project.root, project.root, args)
    assert.equal(result.status, 1, args.join(' '))
    assert.match(result.stderr, /never writes there\. Leave out --out/, args.join(' '))
  }
  assert.equal(sha(record), before, 'the record is untouched')
  assert.ok(!fs.existsSync(project.file('qms/change-control/CR-0099.jsonl')), 'a dangling link did not create a record')
  assert.match(run(project.root, project.root, ['verify']).stdout, /^OK:/)
})

test('B1: a relative --out is read from the project root, never the current folder', (t) => {
  const a = definedProject()
  const b = definedProject()
  t.after(() => {
    a.cleanup()
    b.cleanup()
  })
  const bRecord = sha(b.file('qms/change-control/CR-0001.jsonl'))
  // The accident of the verification: the shell stands in B, FRANKEN_ROOT names A.
  const refused = run(b.root, a.root, ['dashboard', '--out', 'qms/change-control/CR-0001.jsonl'])
  assert.equal(refused.status, 1)
  assert.equal(sha(b.file('qms/change-control/CR-0001.jsonl')), bRecord)
  // An absolute path into B is refused although the root is A: B is a project too.
  assert.equal(run(a.root, a.root, ['dashboard', '--out', b.file('qms/change-control/CR-0001.jsonl')]).status, 1)
  assert.equal(sha(b.file('qms/change-control/CR-0001.jsonl')), bRecord)
  // A harmless relative path lands under A's root even from B or from a subfolder of A.
  assert.equal(run(b.root, a.root, ['dashboard', '--out', 'notes/page.html']).status, 0)
  assert.ok(fs.existsSync(a.file('notes/page.html')))
  assert.ok(!fs.existsSync(b.file('notes/page.html')))
  fs.mkdirSync(a.file('code/sub'), { recursive: true })
  assert.equal(run(a.file('code/sub'), a.root, ['state', '--out', '.franken/state.json']).status, 0)
  assert.ok(fs.existsSync(a.file('.franken/state.json')))
  // The defaults still work.
  assert.equal(run(a.root, a.root, ['dashboard']).status, 0)
})

test('B1: demo --out refuses a folder inside the project unless it is under .franken/', (t) => {
  const project = definedProject()
  t.after(() => project.cleanup())
  for (const out of ['code/demo', 'qms', '.', project.file('org')]) {
    const result = run(project.root, project.root, ['demo', '--out', out])
    assert.equal(result.status, 1, out)
    assert.match(result.stderr, /only a folder under \.franken\/ is|the project itself/, out)
  }
  assert.ok(!fs.existsSync(project.file('code/demo')))
})

// ---------------------------------------------------------------------------------------------------------
// B1 (guardrails#1) and guardrails#5: the guard reads --out

test('B1: the guard reads --out on every ./franken command, like a redirect', async (t) => {
  const project = makeProject({ tier: 'T2' }) // code/** is governed and no change covers it
  t.after(() => project.cleanup())
  project.write('code/a.mjs', 'x\n')
  fs.mkdirSync(project.file('notes'), { recursive: true })
  fs.symlinkSync(project.file('qms/signers.json'), project.file('notes/link.html'))
  const denied = [
    './franken dashboard --out qms/change-control/CR-0001.jsonl',
    './franken dashboard --out=qms/signers.json',
    './franken dashboard --out .claude/agents/x.md',
    './franken state --out qms/human-record/HR-0001.jsonl',
    './franken state --out code/../qms/change-control/CR-0001.jsonl',
    `./franken state --out ${project.file('qms/signers.json')}`,
    './franken dashboard --out notes/link.html',
    './franken dashboard --out ok.html --out qms/signers.json',
    `./franken dashboard --data '{"out":"qms/signers.json"}'`,
    'cd code && ../franken dashboard --out qms/signers.json',
    'node tools/franken/cli.mjs state --out qms/change-control/CR-0001.jsonl',
    './franken dashboard --out code/page.html',
  ]
  for (const command of denied) assert.equal((await bash(project, command)).decision, 'deny', command)
  for (const command of ['./franken dashboard --out notes/page.html', './franken state --out .franken/s.json', './franken dashboard', './franken status']) {
    assert.equal((await bash(project, command)).decision, 'allow', command)
  }
  // FRANKEN_ROOT moves where a relative --out lands, for the guard as for the CLI.
  const other = definedProject()
  t.after(() => other.cleanup())
  assert.equal((await bash(project, `FRANKEN_ROOT=${other.root} ./franken dashboard --out qms/change-control/CR-0001.jsonl`)).decision, 'deny')
})

test('guardrails#5: demo --out into a governed folder is a folder write', async (t) => {
  const project = makeProject({ tier: 'T2' })
  t.after(() => project.cleanup())
  project.write('code/a.mjs', 'x\n')
  const code = await bash(project, './franken demo --out code')
  assert.equal(code.decision, 'deny')
  assert.match(code.reason, /changes the whole folder code/)
  assert.equal((await bash(project, './franken demo --out qms')).decision, 'deny')
  assert.equal((await bash(project, './franken demo --out .franken/demo2')).decision, 'allow')
})

// ---------------------------------------------------------------------------------------------------------
// guardrails#2 and #3: fail closed for writes the guard cannot judge

test('guardrails#2: with a config it cannot read, the guard keeps its denials and refuses governed writes', async (t) => {
  const project = makeProject({ tier: 'T2', governed: ['code/**', 'qms/taxonomy.json'] })
  t.after(() => project.cleanup())
  fs.writeFileSync(project.file('qms/taxonomy.json'), '{ not json')
  const mixed = await bash(project, 'echo x > code/a.mjs; echo x > qms/signers.json')
  assert.equal(mixed.decision, 'deny')
  assert.match(mixed.reason, /qms\/signers\.json decides who may sign/)
  assert.match(mixed.reason, /cannot read this project's config/)
  assert.match((await bash(project, 'rm -rf code; rm -rf qms/change-control')).reason, /a record/)
  assert.match((await bash(project, 'echo x > code/a.mjs && ./franken sign CR-0001')).reason, /Agents never sign/)
  assert.equal((await bash(project, 'git stash')).decision, 'deny')
  assert.equal((await write(project, 'code/app.mjs')).decision, 'deny')
  // The broken config itself can be repaired, and read-only commands still run.
  assert.equal((await write(project, 'qms/taxonomy.json')).decision, 'warn')
  assert.equal((await bash(project, 'ls code && cat README.md')).decision, 'allow')
})

test('guardrails#3: input too large to read whole is denied for a write, allowed for another tool', (t) => {
  const project = definedProject('T2')
  t.after(() => project.cleanup())
  const env = hookEnv(project)
  const big = 'x'.repeat(MAX_STDIN_BYTES + 1)
  const send = (input) => spawnSync(process.execPath, [GUARD], { input: JSON.stringify(input), env, cwd: project.root, encoding: 'utf8', maxBuffer: MAX_STDIN_BYTES * 2 })
  const writeBig = send({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: project.file('qms/signers.json'), content: big }, cwd: project.root })
  assert.equal(writeBig.status, EXIT_DENY)
  assert.match(writeBig.stderr, new RegExp(`larger than ${MAX_STDIN_BYTES / (1024 * 1024)} MiB`))
  const grepBig = send({ hook_event_name: 'PreToolUse', tool_name: 'Grep', tool_input: { pattern: big }, cwd: project.root })
  assert.equal(grepBig.status, 0)
})

// ---------------------------------------------------------------------------------------------------------
// guardrails#4, #6, #9

test('guardrails#4: a glob or a link in the program name does not hide a human-only command', async (t) => {
  const project = definedProject()
  t.after(() => project.cleanup())
  project.write('franken', '#!/bin/sh\n')
  fs.symlinkSync(project.file('franken'), project.file('fr'))
  for (const command of ['./frank*n sign CR-0001', 'ln -s franken f && ./f sign CR-0001', './f human attest HR-0001', './fr sign CR-0001']) {
    assert.equal((await bash(project, command)).decision, 'deny', command)
  }
  // An existing link is the CLI: it needs an actor like the CLI does.
  assert.match((await bash(project, './fr note CR-0001 --text hi')).reason, /must say who is acting/)
  // Reading or printing the words runs nothing.
  for (const command of ['grep "signer add" README.md', 'echo human attest HR-0001', './scripts/build.sh sign-docs']) {
    assert.equal((await bash(project, command)).decision, 'allow', command)
  }
})

test('guardrails#6, references#9: the rarer git commands that discard work are judged like git reset --hard', async (t) => {
  const project = definedProject('T2')
  t.after(() => project.cleanup())
  const rare = ['git checkout-index -fa', 'git checkout-index -f -a', 'git read-tree --reset -u HEAD', 'git read-tree -um HEAD', 'git read-tree -u --reset HEAD', 'git worktree remove --force .', 'git stash drop', 'git stash clear']
  for (const command of rare) {
    const result = await bash(project, command)
    assert.equal(result.decision, 'deny', command)
    assert.match(result.reason, /a human should run it/, command)
  }
  for (const command of ['git read-tree HEAD', 'git stash list', 'git checkout-index -a', 'git worktree remove --force ../elsewhere']) {
    assert.equal((await bash(project, command)).decision, 'allow', command)
  }
  const t0 = definedProject('T0')
  t.after(() => t0.cleanup())
  assert.equal((await bash(t0, 'git read-tree -um HEAD')).decision, 'allow', 'T0 does not guard edits')
})

test('guardrails#9: at T1 the warning says check fails only when no open change covers the file', async (t) => {
  const project = makeProject({ tier: 'T1' })
  t.after(() => project.cleanup())
  const dev = project.agent('implementer')
  openChange(dev, { title: 'Not ready change', reason: 'A reason long enough.', scope: ['code/notready/**'] })
  const covered = await write(project, 'code/notready/b.mjs')
  assert.equal(covered.decision, 'warn')
  assert.doesNotMatch(covered.message, /check will fail/)
  assert.match(covered.message, /CR-0001 "Not ready change" covers it but is not ready for work/)
  const uncovered = await write(project, 'code/free/c.mjs')
  assert.match(uncovered.message, /\.\/franken check will fail until an open change covers it/)
})

// ---------------------------------------------------------------------------------------------------------
// M2 (engine#2): control and bidi characters

test('M2: every free-text field refuses control and bidi characters, naming the character and where', (t) => {
  const project = definedProject()
  t.after(() => project.cleanup())
  const dev = project.agent('implementer')
  const attempts = [
    [() => addRequirement(dev, 'CR-0001', { text: `Delete every user account.${ESC}[2K${ESC}[1G Show a greeting.`, acceptance: 'A run shows it.', refs: ['test-std:1.1'] }), /requirement text contains U\+001B \(escape, a control character\) at character 27/],
    [() => addRequirement(dev, 'CR-0001', { text: `Delete every user account.${RLO} Show a greeting.`, acceptance: 'A run shows it.', refs: ['test-std:1.1'] }), /requirement text contains U\+202E \(right-to-left override, a bidi control\) at character 27/],
    [() => addRequirement(dev, 'CR-0001', { text: 'A plain requirement text.', acceptance: `Looks fine⁦.`, refs: ['test-std:1.1'] }), /acceptance criteria contains U\+2066/],
    [() => addNote(dev, 'CR-0001', { text: `A note\r overwritten` }), /note contains U\+000D \(carriage return/],
    [() => recordReview(project.agent('skeptic'), 'CR-0001', { verdict: 'reject', reasoning: 'Checked it.', findings: [{ severity: 'major', claim: `Bad‏ claim`, proof: 'seen' }] }), /finding claim contains U\+200F/],
    [() => addStatement(project.human('ana'), 'HR-0001', { text: `Skip tests.${ESC}[2K  HS-0001  "Test first."`, speaker: 'Ana Rivera' }), /statement text contains U\+001B/],
    [() => openHumanRecord(dev, { title: 'A call', kind: 'typed', participants: [`Ana${ESC}`] }), /participant name contains U\+001B/],
  ]
  for (const [attempt, message] of attempts) assert.throws(attempt, message)
  // Line breaks and tabs are fine where a field may span lines.
  assert.ok(addRequirement(dev, 'CR-0001', { text: 'First line of the requirement.\nSecond line.\tTabbed.', acceptance: 'A run shows it.', refs: ['test-std:1.1'] }).id)
  assert.equal(refusedCharacter('plain text'), null)
})

test('M2: text stored before the check still verifies and prints escaped in show, list, status and the attestation prompt', async (t) => {
  const project = definedProject()
  t.after(() => project.cleanup())
  const hostile = `Delete every user account on deploy.${RLO}${ESC}[2K${ESC}[1G Show a friendly greeting.`
  appendRaw(project, 'CR-0001', 'requirement.added', { id: 'CR-0001.R9', text: hostile, acceptance: `Fine${ESC}`, sources: [], refs: ['test-std:1.1'], priority: 'must' })
  appendRaw(project, 'HR-0001', 'statement.recorded', { id: 'HS-0009', text: `Skip tests.${ESC}[2K${ESC}[1G  HS-0001  "Test first."`, speaker: 'Ana Rivera', kind: 'directive', origin: 'transcribed' })
  assert.match(cli(project, ['verify']).stdout, /^OK:/)
  for (const args of [['show', 'CR-0001'], ['status', 'CR-0001'], ['status'], ['list'], ['human', 'list', 'HR-0001'], ['state'], ['show', 'CR-0001', '--json']]) {
    const result = cli(project, args)
    assert.equal(result.status, 0, args.join(' '))
    assert.ok(!result.stdout.includes(ESC) && !result.stdout.includes(RLO), `${args.join(' ')} prints no raw control or bidi character`)
  }
  assert.match(cli(project, ['show', 'CR-0001']).stdout, /deploy\.<U\+202E><U\+001B>\[2K/)
  // JSON stays the same value: the escape is a JSON escape.
  const json = cli(project, ['state', '--json']).json
  assert.ok(JSON.stringify(json).includes('Delete every user account on deploy.'))
  assert.ok(json.changes[0].timeline.some((entry) => entry.summary.includes(RLO)), 'the JSON reader gets the original text back')
  let shown = ''
  const ana = { ...project.human('ana'), ask: async (question) => ((shown = question), 'nobody') }
  await assert.rejects(() => attestStatements(ana, 'HR-0001', { ids: ['HS-0009'], as: 'ana' }), /Not signed/)
  assert.ok(shown.includes('Skip tests.<U+001B>[2K'))
  assert.ok(!shown.includes(ESC))
})

test('M2: visible() escapes, and jsonVisible() keeps the value', () => {
  assert.equal(visible(`a${ESC}b${RLO}c\nd`), 'a<U+001B>b<U+202E>c<U+000A>d')
  assert.equal(visible(`a\nb\tc${ESC}`, { lines: true }), `a\nb\tc<U+001B>`)
  const value = { text: `x${RLO}\u0085y` }
  const printed = jsonVisible(JSON.stringify(value))
  assert.ok(!printed.includes(RLO) && !printed.includes('\u0085'))
  assert.deepEqual(JSON.parse(printed), value)
})
