// Fix round 2 (2026-12-02), fix2-engine: what the independent checkers found after the first fix round.
// Each test names the checker finding it answers and fails on the engine as it was before this round.
//   RUN: node --test tools/franken/test/fix2-engine.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { addEvidenceRun, addRequirement, assessRisk, cancelChange, closeChange, inspectChange, openChange, recordPlan, recordReview, recordWork, signChange } from '../lib/changes.mjs'
import { resolveActor } from '../lib/actor.mjs'
import { agentProblems } from '../lib/agent-edit.mjs'
import { buildAgents } from '../lib/agents.mjs'
import { checkAll, verifyAll } from '../lib/check.mjs'
import { textProblem } from '../lib/text.mjs'
import { seatLines } from '../hooks/session-start.mjs'
import { decide } from '../hooks/guard.mjs'
import { WIKI, exportPaths, planExport, viewDrift } from '../lib/wiki.mjs'
import { projectEngine } from '../lib/engine-home.mjs'
import { initProject } from '../lib/init.mjs'
import { renumberChange } from '../lib/renumber.mjs'
import { buildState } from '../lib/state.mjs'
import { OTHER_FIRST_EVENT, PASSING, REPO, SIGNERS, cli, commitAll, commitOnBranch, defineAndBuild, git, hermeticEnv, initGit, makeProject, seedStatement } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const codes = (result, level) => result.problems.filter((problem) => problem.level === level).map((problem) => problem.code)
const setTier = (project, tier, type) => writeJson(project.file('qms/project.json'), { ...readJson(project.file('qms/project.json')), tier, type })

// ---------------------------------------------------------------------------------------------------------
// Item 1. C6: the change that raises the tier is judged at the tier on the base it will merge into
// (engine-a #1, engine-a #6, docs #1, docs #2)

test('C6: the governance change that raises T1 to T2 passes local check and is not told to cancel itself', async (t) => {
  const project = setup(t, { tier: 'T1', governed: ['code/**', 'qms/project.json'] })
  initGit(project.root)
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'baseline')
  git(project.root, 'checkout', '-q', '-b', 'raise')
  const dev = project.agent('chief-of-staff')
  const { id } = openChange(dev, { title: 'Raise the tier to T2', reason: 'The project now needs controlled rigor.', scope: ['qms/project.json'], kind: 'governance' })
  addRequirement(dev, id, { text: 'The project is classified at tier T2.', acceptance: 'project.json says T2.', refs: ['test-std:1.1'] })
  setTier(project, 'T2', 'governance-template')
  recordWork(dev, id, { summary: 'Raised the tier.', files: ['qms/project.json'] })

  const local = await checkAll(project.agent('reader'))
  assert.ok(local.ok, local.problems.map((problem) => problem.message).join('\n'))
  assert.ok(!codes(local, 'warn').includes('below-tier'))
  const state = buildState(project.agent('reader'))
  assert.ok(!state.inbox.some((item) => item.kind === 'tier-below'), 'status tells the raise to cancel itself')
  const view = state.changes.find((change) => change.id === id)
  assert.equal(view.below_tier, null)
  assert.doesNotMatch(view.next_step, /cancel/)

  // Committed on the raise branch, it is still judged at T1: main has not taken the raise yet.
  commitAll(project.root, 'raise')
  const committed = await checkAll(project.agent('reader'))
  assert.ok(committed.ok, committed.problems.map((problem) => problem.message).join('\n'))
})

test('C6: once the raise is on the default branch, local check warns about every change below the tier, and status CR-xxxx says cancel and reopen', async (t) => {
  const project = setup(t, { tier: 'T1' })
  initGit(project.root)
  const { statement } = seedStatement(project)
  commitAll(project.root, 'baseline')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Low tier change', reason: 'Opened before the tier was raised.', scope: ['code/**'], sources: [statement] })
  setTier(project, 'T2', 'governance-template')
  commitAll(project.root, 'raise the tier on main')

  // Nothing uncommitted: the check passes, and still says the change covers nothing (docs #2).
  const result = await checkAll(project.agent('reader'))
  assert.ok(result.ok, result.problems.map((problem) => problem.message).join('\n'))
  const warning = result.problems.find((problem) => problem.code === 'below-tier')
  assert.ok(warning, 'local check says nothing about the change below the tier')
  assert.match(warning.message, new RegExp(`${id} was opened at tier T1, below tier T2 that qms/project.json on main sets, and a change below the project's tier covers nothing\\. Cancel it`))

  // status CR-0001 shows the warning and names cancel-and-reopen, never sign (docs #1).
  const one = cli(project, ['status', id])
  assert.match(one.stdout, /WARNING: CR-0001 was opened at tier T1, below tier T2/)
  assert.match(one.stdout, /Next: \.\/franken cancel CR-0001 --reason "opened below the project's tier"/)
  assert.match(one.stdout, /open a new change at tier T2 \(\.\/franken open\)/)
  assert.doesNotMatch(one.stdout, /Next: \.\/franken sign/)

  // Terminal status prints the whole sentence, not only the title (engine-a #6).
  const all = cli(project, ['status'])
  assert.match(all.stdout, /a change below the project's tier covers nothing\. Cancel it \(\.\/franken cancel CR-0001/)
  assert.match(all.stdout, /open a new change at tier T2 \(\.\/franken open\)/)
})

test('C6: an uncommitted tier edit does not strand an open change', async (t) => {
  const project = setup(t, { tier: 'T1' })
  initGit(project.root)
  const { statement } = seedStatement(project)
  commitAll(project.root, 'baseline')
  openChange(project.agent('implementer'), { title: 'A change', reason: 'Opened at T1.', scope: ['code/**'], sources: [statement] })
  setTier(project, 'T2', 'governance-template')
  project.write('code/x.txt', 'x\n')
  const state = buildState(project.agent('reader'))
  assert.ok(!state.inbox.some((item) => item.kind === 'tier-below'))
  const result = await checkAll(project.agent('reader'))
  assert.ok(!codes(result, 'warn').includes('below-tier'))
  assert.ok(!codes(result, 'error').includes('uncovered'), result.problems.map((problem) => problem.message).join('\n'))
})

// ---------------------------------------------------------------------------------------------------------
// Item 6. C5: renumber only on a real collision with the base (engine-a #4)

test('C5: renumber is refused when the base holds no record with that id, and works on a real collision', (t) => {
  const project = setup(t, { tier: 'T0' })
  initGit(project.root)
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'baseline')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Branch-only change', reason: 'Never reached main.', scope: ['code/a.txt'] })
  commitAll(project.root, 'change on feature')

  const refused = cli(project, ['renumber', id, '--base', 'main'], { actor: 'agent:chief-of-staff' })
  assert.equal(refused.status, 1, refused.stdout)
  assert.match(refused.stdout + refused.stderr, /main holds no CR-0001, so CR-0001 collides with nothing there and is not renumbered/)
  assert.ok(fs.existsSync(project.file(`qms/change-control/${id}.jsonl`)))
  assert.throws(() => renumberChange(dev, id), /collides with nothing/)

  commitOnBranch(project.root, 'main', `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
  const result = renumberChange(dev, id, { base: 'main' })
  assert.equal(result.to, 'CR-0002')
})

// ---------------------------------------------------------------------------------------------------------
// Item 2. C10: a carried rejection goes into every overlapping change open at the cancel or opened later, and
// carries no further once its reviewer has answered it on a carrier over the whole scope (engine-b #1, engine#3; C10 as
// rewritten for fix round 3: each carrier also needs its own answer, see fix3.test.mjs)

test('C10: once the reviewer answered a carried rejection on a change that carries it, a later change does not inherit it', async (t) => {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const skeptic = project.agent('skeptic')
  const open = (title) => openChange(dev, { title, reason: 'A porch light.', scope: ['code/**'] }).id
  const first = open('Porch one')
  project.write('code/a.txt', 'a\n')
  recordWork(dev, first, { summary: 'Wired it.', files: ['code/a.txt'] })
  recordReview(skeptic, first, { verdict: 'reject', lens: 'safety', reasoning: 'Bare wire.', findings: [{ severity: 'major', claim: 'The wire is bare.' }] })
  cancelChange(dev, first, { reason: 'Start over.' })

  const second = open('Porch two')
  assert.equal(inspectChange(dev, second).report.status, 'rejected', 'the rejection did not carry at all')
  project.write('code/a.txt', 'a2\n')
  recordWork(dev, second, { summary: 'Wired it again.', files: ['code/a.txt'] })
  addEvidenceRun(dev, second, { command: PASSING })
  recordReview(skeptic, second, { verdict: 'approve', lens: 'safety', reasoning: 'Insulated now.' })
  closeChange(dev, second)

  const third = open('An unrelated later fix')
  project.write('code/b.txt', 'b\n')
  recordWork(dev, third, { summary: 'Fixed b.', files: ['code/b.txt'] })
  addEvidenceRun(dev, third, { command: PASSING })
  assert.ok(!inspectChange(dev, third).agg.reviews.some((review) => review.inherited_from), 'the answered rejection carried again')
  closeChange(dev, third)
})

test('C10: a change opened before the rejected one and still open at its cancel inherits the rejection', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  const dev = project.agent('implementer')
  const earlier = openChange(dev, { title: 'Greeting', reason: 'The owner asked for a greeting.', scope: ['code/**'], sources: [statement] }).id
  const { id: later } = defineAndBuild(project, { statement })
  addEvidenceRun(dev, later, { command: PASSING, covers: ['R1'] })
  recordReview(project.agent('skeptic'), later, { verdict: 'reject', reasoning: 'Unsafe greeting.', findings: [{ severity: 'blocker', claim: 'It greets in a way that is unsafe.' }] })
  cancelChange(dev, later, { reason: 'Start over.' })

  addRequirement(dev, earlier, { text: 'The page greets the visitor by saying hello.', acceptance: 'A run shows it.', sources: [statement] })
  assessRisk(dev, earlier, { items: [{ hazard: 'Wrong greeting', severity: 2, probability: 2, detectability: 2, mitigation: 'A run checks it' }] })
  recordPlan(dev, earlier, { summary: 'Write it.', steps: ['write'], rollback: 'Delete it.', test_strategy: 'Run it.' })
  recordWork(dev, earlier, { summary: 'The same greeting.', files: ['code/hello.txt'] })
  addEvidenceRun(dev, earlier, { command: PASSING, covers: ['R1'] })
  recordReview(project.agent('peer'), earlier, { verdict: 'approve', reasoning: 'Looks fine.' })
  const before = inspectChange(dev, earlier)
  assert.equal(before.report.status, 'rejected')
  assert.ok(before.agg.reviews.some((review) => review.inherited_from === later))
  await assert.rejects(signChange(project.human('ana'), earlier, { as: 'ana' }), /carried over from CR-0002/)

  recordReview(project.agent('skeptic'), earlier, { verdict: 'approve', reasoning: 'Safe now.' })
  assert.equal(inspectChange(dev, earlier).report.status, 'in-review')
})

test('C10: a change released before the cancel does not inherit, and a change cancelled before answering passes the rejection on', (t) => {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const open = (title, scope = ['code/**']) => openChange(dev, { title, reason: 'Testing the carry-over.', scope }).id
  const released = open('Released early')
  project.write('code/r.txt', 'r\n')
  recordWork(dev, released, { summary: 'r', files: ['code/r.txt'] })
  addEvidenceRun(dev, released, { command: PASSING })
  closeChange(dev, released)
  const rejected = open('Rejected')
  project.write('code/x.txt', 'x\n')
  recordWork(dev, rejected, { summary: 'x', files: ['code/x.txt'] })
  recordReview(project.agent('skeptic'), rejected, { verdict: 'reject', reasoning: 'No.', findings: [{ severity: 'major', claim: 'Wrong.' }] })
  const middle = open('Open at the cancel, cancelled too')
  cancelChange(dev, rejected, { reason: 'Again.' })
  assert.ok(!inspectChange(dev, released).agg.reviews.some((review) => review.inherited_from))
  assert.ok(inspectChange(dev, middle).agg.reviews.some((review) => review.inherited_from === rejected))
  cancelChange(dev, middle, { reason: 'And again.' })
  const last = open('Opened after both')
  assert.ok(inspectChange(dev, last).agg.reviews.some((review) => review.inherited_from === rejected))
})

// ---------------------------------------------------------------------------------------------------------
// Items 3 and 13. C11: a declared human actor must be the person git email or an SSH key identified, at every
// tier; human work under an id no signer holds is refused only where the gate has distinct_from_author
// (engine#5, engine-b #2)

// A terminal whose git email is `email`, with no FRANKEN variable and a HOME with no SSH keys.
const terminal = (project, email, name = 'Ana Rivera') => {
  initGit(project.root)
  git(project.root, 'config', 'user.name', name)
  git(project.root, 'config', 'user.email', email)
  return { root: project.root, env: { ...hermeticEnv(), HOME: project.root }, tty: true }
}

for (const tier of ['T0', 'T1', 'T3']) {
  test(`C11 at ${tier}: a person identified by git email cannot declare another signer's id, and may declare their own`, (t) => {
    const project = setup(t, { tier, demo: tier === 'T3' })
    const at = terminal(project, 'ana@example.test')
    assert.throws(() => resolveActor({ ...at, declared: 'human:luis' }), /This terminal is Ana Rivera \(signer id "ana".*"human:luis" names someone else/)
    assert.throws(() => resolveActor({ ...at, env: { ...at.env, FRANKEN_ACTOR: 'human:eva' } }), /names someone else/)
    assert.throws(() => resolveActor({ ...at, declared: 'human:somebody' }), /names someone else/)
    assert.deepEqual(resolveActor({ ...at, declared: 'human:ana' }), { kind: 'human', id: 'ana', name: 'Ana Rivera' })
    assert.deepEqual(resolveActor(at), { kind: 'human', id: 'ana', name: 'Ana Rivera' })
  })
}

test('C11: the refusal for unregistered human work no longer suggests declaring a signer id', (t) => {
  const project = setup(t, { tier: 'T3', demo: true })
  const actor = resolveActor(terminal(project, 'ana.personal@example.org'))
  const { statement } = seedStatement(project)
  const { id } = openChange(project.agent('implementer'), { title: 'Fix a label', reason: 'A typo that mattered.', scope: ['code/**'], sources: [statement] })
  assert.throws(() => recordWork({ ...project.base, tty: true, actor }, id, { summary: 'By hand.' }), (error) => {
    assert.match(error.message, /no signer in qms\/signers.json has the id "ana-rivera"/)
    assert.doesNotMatch(error.message, /--actor human:/)
    return true
  })
})

for (const tier of ['T0', 'T1', 'T2']) {
  test(`C11 at ${tier}: a person with no signer entry records work from their own shell`, (t) => {
    const project = setup(t, { tier, signers: tier === 'T0' ? [] : SIGNERS })
    const actor = resolveActor(terminal(project, 'someone@example.org', 'Sam Lee'))
    assert.deepEqual(actor, { kind: 'human', id: 'sam-lee', name: 'Sam Lee' })
    const { statement } = seedStatement(project)
    const { id } = openChange(project.agent('implementer'), { title: 'A small fix', reason: 'Testing who may record work.', scope: ['code/**'], sources: tier === 'T0' ? [] : [statement] })
    if (tier !== 'T0') addRequirement(project.agent('implementer'), id, { text: 'The fix file says fixed.', acceptance: 'A run reads the file.', sources: [statement] })
    if (tier === 'T2') {
      assessRisk(project.agent('implementer'), id, { items: [{ hazard: 'h', severity: 1, probability: 1, detectability: 1, mitigation: 'm' }] })
      recordPlan(project.agent('implementer'), id, { summary: 'Do it.', steps: ['do'], rollback: 'Undo.', test_strategy: 'Run.' })
    }
    project.write('code/fix.txt', 'fixed\n')
    const event = recordWork({ ...project.base, tty: true, actor }, id, { summary: 'Fixed it by hand.', files: ['code/fix.txt'] })
    assert.equal(event.actor.id, 'sam-lee')
  })
}

// ---------------------------------------------------------------------------------------------------------
// Item 4. The guard's own timer never lets through a call it has decided to deny, and denies a call that could
// write when it cannot finish judging it (guardrails#3, engine-a #2)

const HOOKS = path.join(REPO, 'tools/franken/hooks')
// A hook process like the guard, whose body is slow: `decided` makes it decide to deny and then linger (as a
// process with a large input does while its output drains), otherwise it never decides in time.
function slowHook(dir, { decided }) {
  const file = path.join(dir, `slow-${decided ? 'decided' : 'undecided'}.mjs`)
  const common = pathToFileURL(path.join(HOOKS, 'common.mjs')).href
  const guard = pathToFileURL(path.join(HOOKS, 'guard.mjs')).href
  const LINGER_MS = 9_500 // past SELF_TIMEOUT_MS (8 s), short of the test's patience
  fs.writeFileSync(file, `import { runHook, EXIT_DENY } from ${JSON.stringify(common)}
import * as guard from ${JSON.stringify(guard)}
await runHook('guard', async () => {
  ${decided ? `setTimeout(() => {}, ${LINGER_MS}) // keeps the process alive after the decision
  return { exitCode: EXIT_DENY, stderr: 'frankenrepo guard: Agents never sign.' }` : `await new Promise((resolve) => setTimeout(resolve, ${LINGER_MS}))
  return {}`}
}, { onTimeout: guard.timedOut ? (seen) => guard.timedOut(seen) : undefined })
`)
  return file
}
const runNode = (file, input, env) =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [file], { env })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('close', (code) => resolve({ code, stderr }))
    child.stdin.end(JSON.stringify(input))
  })

test('guard timer: a decided denial stays a denial, and a write it cannot judge in time is denied; a read is allowed', async (t) => {
  const project = setup(t, { tier: 'T2' })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'franken-slow-hook-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const env = { ...hermeticEnv(), CLAUDE_PROJECT_DIR: project.root }
  const bash = { hook_event_name: 'PreToolUse', cwd: project.root, tool_name: 'Bash', tool_input: { command: './franken sign CR-0001' } }
  const grep = { hook_event_name: 'PreToolUse', cwd: project.root, tool_name: 'Grep', tool_input: { pattern: 'x' } }
  const [decided, undecided, read] = await Promise.all([
    runNode(slowHook(dir, { decided: true }), bash, env),
    runNode(slowHook(dir, { decided: false }), bash, env),
    runNode(slowHook(dir, { decided: false }), grep, env),
  ])
  assert.equal(decided.code, 2, decided.stderr)
  assert.doesNotMatch(decided.stderr, /gave up/)
  assert.equal(undecided.code, 2, undecided.stderr)
  assert.match(undecided.stderr, /could not finish judging this Bash call within 8 s, and it refuses a write it cannot judge/)
  assert.equal(read.code, 0, read.stderr)
})

// ---------------------------------------------------------------------------------------------------------
// Item 5. --out through a hard link replaces the link, never writes through it (engine-a #3)

test('--out: a hard link to qms/signers.json or a record is replaced, and the file it named keeps its content', (t) => {
  const project = setup(t, { tier: 'T2' })
  const { statement } = seedStatement(project)
  defineAndBuild(project, { statement })
  const signers = fs.readFileSync(project.file('qms/signers.json'), 'utf8')
  const record = fs.readFileSync(project.file('qms/change-control/CR-0001.jsonl'), 'utf8')
  fs.linkSync(project.file('qms/signers.json'), project.file('hard.html'))
  fs.linkSync(project.file('qms/change-control/CR-0001.jsonl'), project.file('hard.json'))
  const dashboard = cli(project, ['dashboard', '--out', 'hard.html'], { actor: null })
  assert.equal(dashboard.status, 0, dashboard.stdout + dashboard.stderr)
  const state = cli(project, ['state', '--out', 'hard.json'], { actor: null })
  assert.equal(state.status, 0, state.stdout + state.stderr)
  assert.equal(fs.readFileSync(project.file('qms/signers.json'), 'utf8'), signers)
  assert.equal(fs.readFileSync(project.file('qms/change-control/CR-0001.jsonl'), 'utf8'), record)
  assert.match(fs.readFileSync(project.file('hard.html'), 'utf8'), /^<!doctype html>/i)
  assert.ok(JSON.parse(fs.readFileSync(project.file('hard.json'), 'utf8')).changes)
  assert.deepEqual(fs.readdirSync(project.root).filter((name) => name.endsWith('.tmp')), [], 'a temporary file was left behind')
  // A symbolic link to a safe file still updates that file.
  project.write('.franken/real.html', 'old\n')
  fs.symlinkSync(project.file('.franken/real.html'), project.file('soft.html'))
  assert.equal(cli(project, ['dashboard', '--out', 'soft.html'], { actor: null }).status, 0)
  assert.ok(fs.lstatSync(project.file('soft.html')).isSymbolicLink())
  assert.match(fs.readFileSync(project.file('.franken/real.html'), 'utf8'), /^<!doctype html>/i)
})

// ---------------------------------------------------------------------------------------------------------
// Item 7. init --owner-from-git: the git name and email pass the text check signer add applies (engine-a #5)

test('init --owner-from-git refuses a git user.name or user.email that holds a control or bidi character', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-owner-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const gitEnv = (name, email) => {
    const config = path.join(dir, `${Math.random().toString(16).slice(2)}.gitconfig`)
    fs.writeFileSync(config, `[user]\n\tname = ${name}\n\temail = ${email}\n`)
    return { ...hermeticEnv(), GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', CLAUDE_OBSIDIAN_CORE: '' }
  }
  const make = (env, sub) => initProject({ target: path.join(dir, sub), name: 'lights', type: 'home-automation', ownerFromGit: true, git: false, vault: 'scaffold', env, now: new Date('2026-12-02T10:00:00Z') })
  assert.throws(() => make(gitEnv('Ana \x1b[2KRivera', 'ana@example.test'), 'a'), /The git user.name contains U\+001B .* at character 5/)
  assert.throws(() => make(gitEnv('Ana \u202eRivera', 'ana@example.test'), 'b'), /The git user.name contains U\+202E/)
  assert.throws(() => make(gitEnv('Ana Rivera', 'ana\u2066@example.test'), 'c'), /The git user.email contains U\+2066/)
  assert.ok(!fs.existsSync(path.join(dir, 'a', 'qms/signers.json')))
  const { root } = make(gitEnv('Ana Rivera', 'ana@example.test'), 'd')
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'qms/signers.json'), 'utf8')).signers[0].name, 'Ana Rivera')
})

// ---------------------------------------------------------------------------------------------------------
// Item 8. Under a different engine, only the checks that compare a tree with its own engine are skipped; the
// data checks (references, guardrails) still run from the running engine (clean-ci #2)

test('a tree with a different engine still gets the data checks: a forged reference mark fails check', async (t) => {
  const project = setup(t, { tier: 'T2' })
  project.write('tools/franken/README.md', 'a different engine\n')
  assert.equal(projectEngine(project.root), 'differs')
  const file = project.file('qms/references/test-std.json')
  const library = readJson(file)
  library.clauses[1].verification = { status: 'human-verified', by: 'agent:implementer', at: '2026-01-01', method: 'said so' }
  writeJson(file, library)
  const result = await checkAll(project.agent('ci'))
  assert.deepEqual(result.extensions, ['guardrails', 'references'])
  assert.ok(result.problems.some((problem) => problem.level === 'error' && problem.code === 'human-verified-by'), result.problems.map((problem) => problem.message).join('\n'))
  const skipped = result.problems.find((problem) => problem.code === 'extensions-skipped')
  assert.match(skipped.message, /\(agents-sync, docs-commands, workflows-sync\) were not run/)
  // Every shipped check says which kind it is.
  for (const name of fs.readdirSync(path.join(REPO, 'tools/franken/checks'))) {
    const check = (await import(pathToFileURL(path.join(REPO, 'tools/franken/checks', name)).href)).default
    assert.ok(['engine', 'data'].includes(check.kind), `${name} names no kind`)
  }
})

// ---------------------------------------------------------------------------------------------------------
// Item 9. The seat text goes through visible(), and an agent's text fields refuse control and bidi characters
// (org-wf #1)

test('the seat text escapes control and bidi characters, and agents build, verify and agentProblems refuse them', (t) => {
  const project = setup(t, { tier: 'T1' })
  fs.mkdirSync(project.file('org/agents'), { recursive: true })
  fs.copyFileSync(path.join(REPO, 'org/departments.json'), project.file('org/departments.json'))
  const agent = readJson(path.join(REPO, 'org/agents/chief-of-staff.json'))
  agent.instructions = `Start here.\n\nThen \u202eevery\u001b[2J thing.`
  agent.never = [...agent.never, 'Hide \u2066this.']
  writeJson(project.file('org/agents/chief-of-staff.json'), agent)

  const seat = seatLines(project.root).join('\n')
  assert.ok(!/[\u001b\u202e\u2066]/.test(seat), 'a raw control or bidi character reached the seat text')
  assert.match(seat, /Then <U\+202E>every<U\+001B>\[2J thing\./)
  assert.match(seat, /- Hide <U\+2066>this\./)

  const problems = agentProblems(agent, { textProblem }).filter((problem) => problem.code === 'agent-text')
  assert.deepEqual(problems.map((problem) => problem.message.split(' contains ')[0]).sort(), ["The agent's instructions", `The agent's never[${agent.never.length - 1}]`])
  assert.match(problems.find((problem) => problem.message.startsWith("The agent's instructions")).message, /U\+202E \(right-to-left override, a bidi control\)/)
  const build = buildAgents(project.root)
  assert.equal(build.ok, false)
  assert.ok(build.problems.some((problem) => problem.code === 'agent-text'))
  assert.ok(verifyAll(project.agent('reader')).problems.some((problem) => problem.code === 'agent-text' && problem.level === 'error'))
})

// ---------------------------------------------------------------------------------------------------------
// Item 11. wiki export --check sees a hand edit to a generated page's frontmatter or to the QMS views section of
// wiki/index.md (docs #3)

test('wiki export --check reports an edited frontmatter and an edited QMS views section of the index', (t) => {
  const project = setup(t, { tier: 'T1' })
  const state = JSON.parse(JSON.stringify(buildState(project.agent('reader'))))
  const files = Object.fromEntries(exportPaths().map((file) => [file, file === WIKI.index ? '---\ntype: meta\n---\n# Index\n' : file === WIKI.log ? '---\ntype: meta\n---\n# Log\n' : null]))
  for (const write of planExport(state, files).bundle.writes) files[write.path] = write.content
  assert.deepEqual(viewDrift(state, files), [])
  assert.equal(planExport(state, files).bundle, null)

  const page = 'wiki/meta/qms/signature-log.md'
  const forgedTitle = { ...files, [page]: files[page].replace(/^title: .*$/m, 'title: Forged') }
  assert.deepEqual(viewDrift(state, forgedTitle), [{ path: page, why: 'differs from the records' }])
  assert.ok(planExport(state, forgedTitle).writes.some((write) => write.path === page), 'the next export does not repair it')

  const forgedIndex = { ...files, [WIKI.index]: files[WIKI.index].replace(/: who signed what[^\n]*/, ': nobody ever signs here') }
  assert.notEqual(forgedIndex[WIKI.index], files[WIKI.index], 'the index line this test edits is still there')
  assert.deepEqual(viewDrift(state, forgedIndex).map((item) => item.path), [WIKI.index])
})

// Item 11. The guard reads node with a script spelled as a glob, or a link to the CLI, as the CLI (guardrails#4 note)

test('guard: node with a globbed or linked path to the CLI does not hide a human-only command', async (t) => {
  const project = setup(t, { tier: 'T2' })
  fs.mkdirSync(project.file('tools/franken'), { recursive: true })
  project.write('tools/franken/cli.mjs', '// stand-in\n')
  fs.symlinkSync(project.file('tools/franken/cli.mjs'), project.file('run.mjs'))
  const env = { ...hermeticEnv(), CLAUDE_PROJECT_DIR: project.root }
  const bash = (command) => decide({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: project.root }, env)
  for (const command of ['node tools/franken/cli.m* sign CR-0001', 'node tools/franken/*.mjs sign CR-0001', 'node run.mjs human attest HR-0001']) {
    assert.equal((await bash(command)).decision, 'deny', command)
  }
  for (const command of ['node build.mjs sign-docs', 'node tools/franken/*.mjs status']) assert.equal((await bash(command)).decision, 'allow', command)
})
