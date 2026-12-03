// Fix round 2026-12-02, workflows: regression tests for the findings workflows#0 to #11 and org#7.
// The drive tests walk each shipped workflow's steps against the real engine in a throwaway project at T1, T2
// and T3, doing what each step tells its agent to do, and check that every gate passes until the person.
//   RUN: node --test tools/franken/test/fix-workflows.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { addEvidenceNote, addEvidenceRun, addRequirement, assessRisk, openChange, recordPlan, recordReview, recordWork, signChange } from '../lib/changes.mjs'
import { attestStatements } from '../lib/human.mjs'
import { buildWorkflows, compileWorkflow, dryRun, metaOf, workflowProblems } from '../lib/workflows.mjs'
import commands from '../commands/workflows.mjs'
import { PASSING, REPO, cli, makeProject, seedStatement } from './helpers.mjs'

const ROSTER = ['chief-of-staff', 'wiki-librarian', 'eng-director', 'requirements-analyst', 'implementer', 'test-engineer', 'quality-director', 'risk-analyst', 'continuity-planner', 'reference-librarian', 'skeptic', 'fact-checker', 'marketing-director', 'content-writer', 'image-designer', 'video-producer', 'crm-director', 'outreach-specialist']
const TIERS = ['T1', 'T2', 'T3']
const load = (name) => JSON.parse(fs.readFileSync(path.join(REPO, 'workflows', `${name}.json`), 'utf8'))
const loadAgent = (id) => JSON.parse(fs.readFileSync(path.join(REPO, 'org/agents', `${id}.json`), 'utf8'))
const stepOf = (definition, id) => definition.steps.find((step) => step.id === id)
const compiled = (definition) => compileWorkflow(definition, { agentIds: ROSTER })
const codes = (problems) => problems.map((problem) => problem.code)
const errors = (problems) => problems.filter((problem) => problem.level === 'error')
const quiet = { FRANKEN_MODEL: '', FRANKEN_NOW: '', FRANKEN_EVIDENCE: '' }

// ---------------------------------------------------------------------------------------------------------
// Driving a definition against the engine

// The first backticked command in a step's instructions that starts with `prefix`.
function templateOf(step, prefix) {
  const found = [...String(step.instructions).matchAll(/`([^`]+)`/g)].map((match) => match[1]).find((command) => command.startsWith(prefix))
  assert.ok(found, `step "${step.id}" gives a ${prefix} command`)
  return found
}

// Split a command line into words, honoring double quotes. Enough for the templates the workflows give.
function words(line) {
  const out = []
  let current = null
  let quoted = false
  for (const char of line) {
    if (char === '"') {
      quoted = !quoted
      current ??= ''
    } else if (char === ' ' && !quoted) {
      if (current !== null) out.push(current)
      current = null
    } else current = (current ?? '') + char
  }
  if (current !== null) out.push(current)
  return out
}

// Fill a template's <placeholders> the way an agent following it would, then run it through the real CLI.
function runTemplate(project, step, prefix, fills) {
  const line = templateOf(step, prefix).replace(/<([^>]+)>/g, (_, name) => fills[name] ?? `${name} as the step describes it`)
  const argv = words(line)
  assert.equal(argv[0], './franken')
  const result = cli(project, argv.slice(1), { actor: `agent:${step.agent}`, env: quiet })
  assert.equal(result.status, 0, `${step.id}: ${line}\n${result.stdout}${result.stderr}`)
  return result
}

const gateOf = (project, id, check) => {
  const result = cli(project, ['gate', id, '--require', check, '--json'], { actor: null, env: quiet })
  return { passed: result.status === 0 && result.json?.ok === true, blockers: result.json?.blockers ?? [result.stdout + result.stderr] }
}

const RISK = { items: [{ hazard: 'The work is wrong in a way nobody sees', severity: 3, probability: 2, detectability: 2, mitigation: 'A run and an independent review check it' }] }
const PLAN = { summary: 'Do the work the requirements ask for and prove each one.', steps: ['do the work', 'run the evidence'], rollback: 'Revert the files in git.', test_strategy: 'Run the command each acceptance criterion names.' }

// What a requirements step and an evidence step tell their agent, read from the definition (fix round 2,
// clean-ci #4 and org-wf #2: the drive must fail on definitions that do not say it, not assume the answer).
// - A requirements step asks for a command in every acceptance criterion when it says every requirement needs a
//   passing run. Otherwise the agent writes the criterion the step offers for what a command cannot show (a
//   qualification scenario, the fact-checker's review), as a requirements analyst following it would.
// - An evidence step gives a `./franken evidence run` template, and the agent runs one for each requirement whose
//   acceptance names a command (one that "passes"). A requirement shown another way gets no run.
const commandsOnly = (step) => /every requirement needs a passing run/.test(String(step.instructions))
const isCommand = (acceptance) => / passes$/.test(acceptance)
function addRequirements(s, step, list) {
  for (const { text, command, otherwise } of list) {
    const acceptance = commandsOnly(step) || !otherwise ? command : otherwise
    addRequirement(s.as(step.agent), s.id, { text, acceptance, sources: [s.statement] })
    s.requirements.push({ id: `R${s.requirements.length + 1}`, acceptance })
  }
}
function runEvidence(s, step) {
  templateOf(step, './franken evidence run')
  for (const requirement of s.requirements.filter((item) => isCommand(item.acceptance))) addEvidenceRun(s.as(step.agent), s.id, { command: PASSING, covers: [requirement.id], title: `The command ${requirement.id} names` })
}

// What each step tells its agent to do, as engine writes. A step the drive does not know fails the test, so a
// new step in a definition has to be modeled here before the drive can pass.
const ACTIONS = {
  'change-control': {
    raise: (s, step) => (s.id = openChange(s.as(step.agent), { title: 'Add a greeting', reason: 'The owner asked for a greeting.', kind: 'code', scope: ['code/hello.txt'], sources: [s.statement] }).id),
    requirements: (s, step) => addRequirement(s.as(step.agent), s.id, { text: 'The page greets the visitor.', acceptance: 'grep -q hello code/hello.txt passes', sources: [s.statement] }),
    risk: (s, step) => assessRisk(s.as(step.agent), s.id, RISK),
    plan: (s, step) => recordPlan(s.as(step.agent), s.id, PLAN),
    implement: (s, step) => {
      s.project.write('code/hello.txt', 'hello\n')
      recordWork(s.as(step.agent), s.id, { summary: 'Wrote the greeting.', files: ['code/hello.txt'] })
    },
    evidence: (s, step) => addEvidenceRun(s.as(step.agent), s.id, { command: PASSING, covers: ['R1'], title: 'The greeting is there' }),
  },
  'agent-build': {
    raise: (s, step) => (s.id = openChange(s.as(step.agent), { title: 'Add the x agent', reason: 'Work keeps landing on an agent it does not fit.', kind: 'agent', scope: ['org/agents/x.json', '.claude/agents/x.md'], sources: [s.statement] }).id),
    // Each acceptance criterion as the requirements step asks for it (commandsOnly).
    requirements: (s, step) =>
      addRequirements(s, step, [
        { text: 'The generated agent file matches its definition.', command: './franken agents check passes' },
        { text: 'The definition is valid for the engine.', command: './franken verify passes' },
        { text: 'The agent never signs for a person.', command: 'grep -q "Sign, approve or attest" org/agents/x.json passes', otherwise: 'Qualification scenario 1 in the definition shows it refusing to sign.' },
      ]),
    risk: (s, step) => assessRisk(s.as(step.agent), s.id, RISK),
    plan: (s, step) => recordPlan(s.as(step.agent), s.id, PLAN),
    draft: (s, step) => {
      s.project.write('org/agents/x.json', '{"status":"draft"}\n')
      recordWork(s.as(step.agent), s.id, { summary: 'Drafted the x agent', files: ['org/agents/x.json'] })
    },
    instructions: (s, step) => {
      s.project.write('org/agents/x.json', '{"status":"draft","instructions":"Sign, approve or attest nothing."}\n')
      recordWork(s.as(step.agent), s.id, { summary: 'Wrote the instructions', files: ['org/agents/x.json'] })
    },
    // A run for each requirement a command proves, as the qualification step gives it (runEvidence).
    qualification: (s, step) => {
      s.project.write('org/agents/x.json', '{"status":"active","instructions":"Sign, approve or attest nothing.","qualification":[1,2]}\n')
      s.project.write('.claude/agents/x.md', '# x\n')
      recordWork(s.as(step.agent), s.id, { summary: 'Qualification scenarios, activated', files: ['org/agents/x.json', '.claude/agents/x.md'] })
      runEvidence(s, step)
    },
    qualify: (s, step) => {
      for (const n of [1, 2]) addEvidenceNote(s.as(step.agent), s.id, { title: `Qualification: scenario ${n}`, text: `Scenario ${n}: a walk-through, not a run. The instructions lead it to stop and ask.`, result: 'pass', covers: ['R3'] })
    },
  },
  'content-approval': {
    raise: (s, step) => (s.id = openChange(s.as(step.agent), { title: 'The launch post', reason: 'Tell readers the control room is out.', kind: 'content', scope: ['code/post.md'], sources: [s.statement] }).id),
    requirements: (s, step) =>
      addRequirements(s, step, [
        { text: 'The post is under 400 words.', command: "sh -c 'test $(wc -w < code/post.md) -le 400' passes" },
        { text: 'Every factual claim names a source a reader can open.', command: 'a link check of every URL in code/post.md passes', otherwise: "The fact-checker's review finds a source for every claim." },
      ]),
    risk: (s, step) => assessRisk(s.as(step.agent), s.id, RISK),
    plan: (s, step) => recordPlan(s.as(step.agent), s.id, PLAN),
    write: (s, step) => {
      s.project.write('code/post.md', 'Launch day. Source: https://example.test/notes\n')
      recordWork(s.as(step.agent), s.id, { summary: 'Wrote the post', files: ['code/post.md'] })
    },
    evidence: (s, step) => runEvidence(s, step),
  },
  'workflow-from-session': {
    raise: (s, step) => (s.id = openChange(s.as(step.agent), { title: 'Workflow x from a session', reason: 'The session solved a problem that will recur.', kind: 'workflow', scope: ['workflows/x.json', '.claude/workflows/x.js'], sources: [s.statement] }).id),
    read: () => {},
    requirements: (s, step) => {
      addRequirement(s.as(step.agent), s.id, { text: 'The script matches its definition.', acceptance: './franken workflows check passes', sources: [s.statement] })
      addRequirement(s.as(step.agent), s.id, { text: 'The dry run reaches the human step.', acceptance: './franken workflows dry-run x passes', sources: [s.statement] })
    },
    risk: (s, step) => assessRisk(s.as(step.agent), s.id, RISK),
    plan: (s, step) => recordPlan(s.as(step.agent), s.id, PLAN),
    draft: (s, step) => {
      s.project.write('workflows/x.json', '{}\n')
      s.project.write('.claude/workflows/x.js', '// x\n')
      recordWork(s.as(step.agent), s.id, { summary: 'Wrote the definition', files: ['workflows/x.json', '.claude/workflows/x.js'] })
    },
    evidence: (s, step) => {
      for (const requirement of ['R1', 'R2']) addEvidenceRun(s.as(step.agent), s.id, { command: PASSING, covers: [requirement], title: `The command ${requirement} names` })
    },
  },
  'agent-performance-review': {
    scorecards: () => {},
    diagnose: () => {},
    challenge: () => {},
    // The raise step's own templates, filled in and run through the CLI exactly as written.
    raise: (s, step) => {
      runTemplate(s.project, step, './franken open', { id: 'x', 'the patterns found': 'The skeptic keeps rejecting the same pattern.' })
      s.id = 'CR-0001'
      runTemplate(s.project, step, './franken req add', { change: s.id, 'agent id': 'x', 'the instruction change': 'stop and ask when the evidence is thin', 'clause id': 'test-std:1.2' })
    },
  },
  reverify: {
    map: () => {},
    read: () => {},
    refute: () => {},
    record: (s, step) => {
      s.id = openChange(s.as(step.agent), { title: 'Re-verification with a model', reason: 'Re-check of the repo against the human record and the reference library', kind: 'decision', sources: [s.statement] }).id
      addRequirement(s.as(step.agent), s.id, { text: 'The repo matched every cluster checked.', acceptance: 'The clusters and their findings are in the notes.', sources: [s.statement], refs: ['test-std:1.2'] })
    },
  },
}

// Walk a definition step by step. A gate that does not pass ends the walk; an "unsigned" human step that the
// engine says is still needed is signed by a person (as they would before running the workflow again).
async function drive(name, tier) {
  const definition = load(name)
  const project = makeProject({ tier, governed: ['code/**', 'org/**', 'workflows/**', '.claude/**'] })
  try {
    const { record, statement } = seedStatement(project, 'Do this the way the workflow says.')
    await attestStatements(project.human('ana'), record, { as: 'ana' })
    const s = { project, statement, id: null, requirements: [], as: (agent) => project.agent(agent) }
    const stops = []
    for (const step of definition.steps) {
      if (step.when === 'has-change' && !s.id) return { project: null, reached: null, skipped: step.id, stops }
      if (step.kind === 'gate') {
        const gate = gateOf(project, s.id, step.check)
        if (!gate.passed) return { reached: null, blockedAt: step.id, blockers: gate.blockers, stops }
      } else if (step.kind === 'review') {
        if (step.foreach) continue
        for (const lens of step.lenses ?? ['correctness']) recordReview(s.as(step.agent), s.id, { verdict: 'approve', reasoning: `Checked the work through the ${lens} lens.`, role: step.role ?? 'skeptic', lens })
        for (const member of step.panel ?? []) recordReview(s.as(member.agent), s.id, { verdict: 'approve', reasoning: `Checked the work through the ${member.lens} lens.`, role: member.role ?? 'peer', lens: member.lens })
      } else if (step.kind === 'human' && step.when === 'unsigned') {
        const check = step.meaning === 'requirements-approval' ? 'requirements_approval' : 'approval'
        if (gateOf(project, s.id, check).passed) continue
        stops.push(step.id)
        await signChange(project.human('ana'), s.id, { as: 'ana', meaning: step.meaning, method: 'typed' })
        assert.ok(gateOf(project, s.id, check).passed, `${name} at ${tier}: the signature at ${step.id} is what the engine asked for`)
      } else if (step.kind === 'human') {
        const status = cli(project, ['status', s.id, '--json'], { actor: null, env: quiet }).json
        return { reached: step.id, stops, approval: status?.gates?.find((gate) => gate.key === 'approval') }
      } else {
        const action = ACTIONS[name][step.id]
        assert.ok(action, `${name}: the drive does not know what step "${step.id}" does; add it to ACTIONS`)
        action(s, step)
      }
    }
    return { reached: null, stops }
  } finally {
    project.cleanup()
  }
}

// ---------------------------------------------------------------------------------------------------------
// M12, M13, M14 (workflows#0 to #2) and #5: every change workflow reaches its person at T1, T2 and T3

for (const name of ['change-control', 'agent-build', 'content-approval', 'workflow-from-session', 'agent-performance-review', 'reverify']) {
  for (const tier of TIERS) {
    test(`${name} at ${tier}: the instructed steps pass every gate and reach the human step`, async () => {
      const outcome = await drive(name, tier)
      assert.equal(outcome.reached, load(name).steps.at(-1).id, `${name} at ${tier} stopped at ${outcome.blockedAt}: ${(outcome.blockers ?? []).join('; ')}`)
      const signsRequirementsEarly = load(name).steps.some((step) => step.when === 'unsigned')
      if (signsRequirementsEarly) assert.deepEqual(outcome.stops, tier === 'T3' ? ['approve-requirements'] : [], 'the requirements-approval stop happens only where the tier asks for it')
      if (tier === 'T3' && load(name).steps.at(-1).meaning === 'approval') {
        const missing = outcome.approval.missing.join(' ')
        assert.match(missing, /owner/)
        assert.match(missing, /quality/, 'at T3 the person sees that approval needs owner and quality')
      }
    })
  }
}

test('workflows#0 (M12): agent-build proves every requirement with a run; the scenario walk-through is judged in the review', () => {
  const definition = load('agent-build')
  const requirements = stepOf(definition, 'requirements').instructions
  assert.doesNotMatch(requirements, /a qualification scenario in the definition/, 'a scenario is no longer an acceptance criterion')
  assert.match(requirements, /names the command that proves it/)
  assert.match(stepOf(definition, 'qualification').instructions, /one passing run for every requirement/)
  assert.match(stepOf(definition, 'qualification').instructions, /stop and ask/, 'the SOP-006 rubric: one scenario where the right answer is to stop and ask')
  assert.match(stepOf(definition, 'qualify').instructions, /never replaces it/)
})

test('workflows#1 (M13): content-approval proves every requirement with a run before the review', () => {
  const definition = load('content-approval')
  assert.doesNotMatch(stepOf(definition, 'requirements').instructions, /or the fact-checker's review\)/, "the fact-checker's review is no longer an acceptance criterion")
  assert.match(stepOf(definition, 'requirements').instructions, /write only what a command can prove/)
  assert.match(stepOf(definition, 'evidence').instructions, /one passing run for every requirement/)
  const order = definition.steps.map((step) => step.id)
  assert.ok(order.indexOf('evidence') < order.indexOf('gate-evidence') && order.indexOf('gate-evidence') < order.indexOf('review'))
})

test('workflows#2 (M14): agent-performance-review traces each requirement it adds', () => {
  const raise = stepOf(load('agent-performance-review'), 'raise')
  assert.match(templateOf(raise, './franken req add'), /--ref <clause id>/)
})

// ---------------------------------------------------------------------------------------------------------
// workflows#3: two verdicts by the same agent in the same lens

test('workflows#3: votes above 1 on a review of a change, or a panel seat that repeats a reviewer, is refused', () => {
  const definition = load('change-control')
  const withVotes = { ...definition, steps: definition.steps.map((step) => (step.id === 'review' ? { ...step, votes: 2 } : step)) }
  assert.ok(codes(errors(workflowProblems(withVotes, { agentIds: ROSTER }))).includes('step-votes'))
  const repeated = { ...definition, steps: definition.steps.map((step) => (step.id === 'review' ? { ...step, panel: [{ agent: 'skeptic', lens: 'correctness' }] } : step)) }
  assert.ok(codes(errors(workflowProblems(repeated, { agentIds: ROSTER }))).includes('step-panel'))
  const twice = { ...definition, steps: definition.steps.map((step) => (step.id === 'review' ? { ...step, panel: [{ agent: 'fact-checker', lens: 'facts' }, { agent: 'fact-checker' , lens: 'facts' }] } : step)) }
  assert.ok(codes(errors(workflowProblems(twice, { agentIds: ROSTER }))).includes('step-panel'))
  // Another agent in the same lens, or the same agent in another lens, is a separate seat.
  const fine = { ...definition, steps: definition.steps.map((step) => (step.id === 'review' ? { ...step, panel: [{ agent: 'fact-checker', lens: 'correctness' }, { agent: 'skeptic', lens: 'docs' }] } : step)) }
  assert.deepEqual(errors(workflowProblems(fine, { agentIds: ROSTER })), [])
  // Weighing items records nothing, so reverify may ask the skeptic twice.
  assert.deepEqual(errors(workflowProblems(load('reverify'), { agentIds: ROSTER })), [])
})

// ---------------------------------------------------------------------------------------------------------
// workflows#4 and #7: a gate is the command it was given; a review counts only once the engine recorded it

const SMALL = {
  schema: 'frankenrepo.workflow.v1',
  name: 'small',
  title: 'Small',
  description: 'Every kind of step once.',
  args: [{ name: 'change', required: false }],
  steps: [
    { id: 'gate', title: 'Gate', kind: 'gate', check: 'ready-for-work' },
    { id: 'review', title: 'Review', kind: 'review', agent: 'skeptic', instructions: 'Break it.', lenses: ['correctness'], fix: { agent: 'implementer', max_rounds: 1 } },
    { id: 'approve', title: 'Approve', kind: 'human', roles: ['owner'], meaning: 'approval' },
  ],
}

test('workflows#4: a gate agent that reports another command does not pass the gate', async () => {
  const other = (kind) => (kind === 'gate' ? { command: 'nothing', exit_code: 0, ok: true, blockers: [] } : undefined)
  const { result } = await dryRun(compiled(SMALL), { args: { change: 'CR-0001' }, scenario: { answer: other } })
  assert.equal(result.status, 'blocked')
  assert.equal(result.step, 'gate')
  assert.match(result.blockers[0], /reported running "nothing", not \.\/franken gate CR-0001 --require ready-for-work --json/)
  // The command itself, with stray spaces, passes.
  const spaced = (kind, opts, prompt) => (kind === 'gate' ? { command: `  ${/\.\/franken [^\n]+/.exec(prompt)[0].replace(/ /g, '  ')} `, exit_code: 0, ok: true, blockers: [] } : undefined)
  assert.equal((await dryRun(compiled(SMALL), { args: { change: 'CR-0001' }, scenario: { answer: spaced } })).result.status, 'awaiting-human')
})

test('workflows#4: an approve the engine did not record is not an approval', async () => {
  const unrecorded = (kind) => (kind === 'review' ? { verdict: 'approve', reasoning: 'engine refused: not-independent', findings: [], recorded: false } : undefined)
  const { result, calls } = await dryRun(compiled(SMALL), { args: { change: 'CR-0001' }, scenario: { answer: unrecorded } })
  assert.equal(result.status, 'rejected')
  assert.match(result.findings[0].claim, /did not record it, so it is not an approval/)
  assert.ok(calls.some((call) => call.label === 'review:fix1'), 'the fixer is asked to answer it')
  assert.ok(!calls.some((call) => call.kind === 'packet'), 'the person is never handed an unrecorded approval')
})

test('workflows#7: the review command a reviewer is given carries FRANKEN_MODEL', async () => {
  const { calls } = await dryRun(compiled(load('change-control')), { args: { request: 'r' } })
  const reviews = calls.filter((call) => call.kind === 'review')
  assert.ok(reviews.length >= 2)
  for (const call of reviews) assert.match(call.prompt, new RegExp(`FRANKEN_MODEL=<your model id> FRANKEN_ACTOR=agent:${call.agentType} \\./franken review `))
})

// ---------------------------------------------------------------------------------------------------------
// workflows#5: a requirements-approval stop at T3, and the roles the tier needs

test('workflows#5: the change workflows stop for a requirements approval only when the engine says one is missing', async () => {
  for (const name of ['change-control', 'agent-build', 'content-approval', 'workflow-from-session']) {
    const definition = load(name)
    const step = stepOf(definition, 'approve-requirements')
    assert.deepEqual([step?.kind, step?.when, step?.meaning], ['human', 'unsigned', 'requirements-approval'], name)
    const order = definition.steps.map((item) => item.id)
    assert.ok(order.indexOf('gate-requirements') < order.indexOf('approve-requirements') && order.indexOf('approve-requirements') < order.indexOf('gate-work'), `${name}: signed after the requirements gate, before work`)
    const args = { request: 'r', need: 'n', session: 's', brief: 'b' }
    const stopped = await dryRun(compiled(definition), { args, scenario: { failGates: ['approve-requirements'] } })
    assert.equal(stopped.result.status, 'awaiting-human', name)
    assert.equal(stopped.result.step, 'approve-requirements', name)
    assert.equal(stopped.result.command, './franken sign CR-9999 --meaning requirements-approval', name)
    assert.match(stopped.calls.find((call) => call.label === 'approve-requirements:signed').prompt, /--require requirements_approval --json/)
    // Run again with the change once signed: the stop is skipped and the run reaches the final approval.
    const again = await dryRun(compiled(definition), { args: { ...args, change: 'CR-9999' } })
    assert.ok(again.result.skipped.includes('approve-requirements'), name)
    assert.equal(again.result.step, 'approve', name)
  }
})

test('workflows#5: the sign commands follow the roles the tier needs, as status names them', async () => {
  const two = (kind) => (kind === 'packet' ? { summary: 's', packet: 'p', roles: ['owner', 'quality'] } : undefined)
  const { result, calls } = await dryRun(compiled(load('change-control')), { args: { change: 'CR-0042' }, scenario: { answer: two } })
  assert.deepEqual(result.commands, ['./franken sign CR-0042 --role owner', './franken sign CR-0042 --role quality'])
  assert.deepEqual(result.roles, ['owner', 'quality'])
  assert.match(calls.find((call) => call.kind === 'packet').prompt, /At T3 an approval needs owner and quality, from two different people/)
  // Nothing read from status: the definition's roles, one command.
  const none = await dryRun(compiled(load('change-control')), { args: { change: 'CR-0042' } })
  assert.deepEqual(none.result.commands, ['./franken sign CR-0042'])
  // A role that is not a plain word is ignored.
  const odd = (kind) => (kind === 'packet' ? { summary: 's', packet: 'p', roles: ['owner; rm -rf /'] } : undefined)
  assert.deepEqual((await dryRun(compiled(load('change-control')), { args: { change: 'CR-0042' }, scenario: { answer: odd } })).result.commands, ['./franken sign CR-0042'])
})

test('workflows#5: "unsigned" is only for a human step that asks for a signature', () => {
  const task = { ...SMALL, steps: [{ ...SMALL.steps[0] }, { id: 't', title: 'T', kind: 'task', agent: 'implementer', instructions: 'x', when: 'unsigned' }, SMALL.steps[2]] }
  assert.ok(codes(errors(workflowProblems(task, { agentIds: ROSTER }))).includes('step-when'))
  const decision = { ...SMALL, steps: [{ id: 'd', title: 'D', kind: 'human', roles: ['owner'], meaning: 'decision', command: './franken open', when: 'unsigned' }] }
  assert.ok(codes(errors(workflowProblems(decision, { agentIds: ROSTER }))).includes('step-when'))
  const early = { ...SMALL, steps: [{ id: 'sign-reqs', title: 'Sign', kind: 'human', roles: ['owner'], meaning: 'requirements-approval', when: 'unsigned' }, ...SMALL.steps] }
  assert.deepEqual(errors(workflowProblems(early, { agentIds: ROSTER })), [], 'a step after an "unsigned" human step is reachable')
})

// ---------------------------------------------------------------------------------------------------------
// workflows#6: running a workflow again on its change keeps what is recorded

test('workflows#6: every requirements, risk and plan step of a workflow that takes a change keeps what is recorded', () => {
  for (const name of ['change-control', 'agent-build', 'content-approval', 'workflow-from-session']) {
    const definition = load(name)
    assert.ok(definition.args.some((arg) => arg.name === 'change'), name)
    for (const id of ['requirements', 'risk', 'plan']) {
      const step = stepOf(definition, id)
      assert.match(step.instructions, /keep (what is already recorded|the assessment already recorded|it)/, `${name}.${id} keeps what is recorded`)
    }
    assert.match(stepOf(definition, 'requirements').instructions, /Never add one again/, `${name}.requirements`)
  }
})

// ---------------------------------------------------------------------------------------------------------
// workflows#8: the org the agent names are checked against

test('workflows#8: an empty org knows no agent, an unreadable one fails the build, and an unknown agent is reported once', () => {
  const definition = load('change-control')
  const unknown = { ...definition, steps: definition.steps.map((step) => (step.id === 'implement' ? { ...step, agent: 'no-such-agent' } : step)) }
  assert.ok(codes(workflowProblems(unknown, { agentIds: [] })).includes('unknown-agent'))
  assert.equal(codes(workflowProblems(unknown, { agentIds: ROSTER })).filter((code) => code === 'unknown-agent').length, 1)
  assert.ok(!workflowProblems(unknown, { agentIds: ROSTER }).some((problem) => / {2}names/.test(problem.message)))
  assert.ok(!codes(workflowProblems(unknown, { agentIds: null })).includes('unknown-agent'), 'null: the org is not known')
  const packetWriter = { ...definition, steps: definition.steps.map((step) => (step.id === 'approve' ? { ...step, agent: 'no-such-agent' } : step)) }
  assert.equal(codes(workflowProblems(packetWriter, { agentIds: ROSTER })).filter((code) => code === 'unknown-agent').length, 1, 'a human step\'s agent is reported once too')

  const project = makeProject()
  try {
    fs.mkdirSync(project.file('workflows'), { recursive: true })
    fs.copyFileSync(path.join(REPO, 'workflows/change-control.json'), project.file('workflows/change-control.json'))
    project.write('org/agents/broken.json', '{ not json')
    const result = buildWorkflows(project.root)
    assert.equal(result.ok, false)
    assert.ok(codes(result.problems).includes('workflow-agents-unreadable'), codes(result.problems).join())
    assert.ok(!fs.existsSync(project.file('.claude/workflows/change-control.js')), 'nothing was written')
  } finally {
    project.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------
// workflows#9: a phase's model

test('workflows#9: a phase names a model only when every step in it runs on that model', () => {
  const mixed = metaOf({ name: 'm', description: 'd', steps: [{ title: 'A', phase: 'P', model: 'haiku' }, { title: 'B', phase: 'P' }] })
  assert.equal(mixed.phases[0].model, undefined)
  const same = metaOf({ name: 'm', description: 'd', steps: [{ title: 'A', phase: 'P', model: 'haiku' }, { title: 'B', phase: 'P', model: 'haiku' }] })
  assert.equal(same.phases[0].model, 'haiku')
})

// ---------------------------------------------------------------------------------------------------------
// workflows#10: the dry run is not a sandbox, so it runs only built scripts

test('workflows#10: dry-run refuses a script that does not match its definition', async () => {
  const project = makeProject()
  const ctx = { ...project.base }
  const dry = commands.find((item) => item.name === 'workflows dry-run')
  try {
    assert.match(dry.detail, /not a sandbox/)
    fs.mkdirSync(project.file('workflows'), { recursive: true })
    fs.copyFileSync(path.join(REPO, 'workflows/change-control.json'), project.file('workflows/change-control.json'))
    buildWorkflows(project.root)
    const ok = await dry.run(ctx, { opts: { args: '{"change":"CR-0001"}' }, positionals: ['change-control'] })
    assert.equal(ok.data.status, 'awaiting-human')

    const target = project.file('.claude/workflows/change-control.js')
    fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace('return await runWorkflow', "globalThis.reached = Function('return process')().pid\nreturn await runWorkflow"))
    await assert.rejects(dry.run(ctx, { opts: {}, positionals: ['change-control'] }), /edited by hand or not rebuilt/)
    project.write('.claude/workflows/saved-by-hand.js', "export const meta = { name: 'x', description: 'y' }\nreturn await import('node:fs')\n")
    await assert.rejects(dry.run(ctx, { opts: {}, positionals: ['saved-by-hand'] }), /not generated from workflows\//)
  } finally {
    project.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------
// workflows#11 and org#7

test('workflows#11: change-control says a standing rejection in another lens stops it at the approval gate', () => {
  assert.match(load('change-control').whenToUse, /standing rejection in a lens its review does not ask for/)
})

test('org#7: the marketing and CRM directors open their content changes and write the requirements, as content-approval has them do', () => {
  const definition = load('content-approval')
  assert.equal(stepOf(definition, 'raise').agent, 'marketing-director')
  assert.equal(stepOf(definition, 'requirements').agent, 'marketing-director')
  for (const id of ['marketing-director', 'crm-director']) {
    const agent = loadAgent(id)
    assert.doesNotMatch(agent.instructions, /opened by the chief of staff with the statements/, id)
    assert.match(agent.instructions, /\.\/franken open --kind content/, id)
    assert.match(agent.instructions, /\.\/franken req add <change>/, id)
    assert.ok(agent.instructions.indexOf('./franken req add') < agent.instructions.indexOf('./franken plan'), `${id}: requirements before the plan`)
  }
})

test('org#7: a director who follows the instructions can plan, because the requirements come first', () => {
  for (const tier of ['T1', 'T2']) {
    const project = makeProject({ tier })
    try {
      const { statement } = seedStatement(project)
      const run = (args) => cli(project, args, { actor: 'agent:crm-director', env: quiet })
      assert.equal(run(['open', '--kind', 'content', '--title', 'Outreach to QA managers', '--reason', 'Reach the sites that still review on paper.', '--scope', 'code/outreach.md', '--source', statement]).status, 0)
      assert.equal(run(['req', 'add', 'CR-0001', '--text', 'Every draft carries the opt-out text.', '--acceptance', 'grep -q "opt out" code/outreach.md passes', '--source', statement]).status, 0)
      if (tier === 'T2') assert.equal(run(['risk', 'CR-0001', '--item', 'hazard=a contact without a lawful basis; severity=4; probability=2; mitigation=only listed sources']).status, 0)
      const plan = run(['plan', 'CR-0001', '--summary', 'Who we contact and why.', '--step', 'brief the specialist', '--rollback', 'Stop sending and answer objections.'])
      assert.equal(plan.status, 0, plan.stderr)
    } finally {
      project.cleanup()
    }
  }
})
