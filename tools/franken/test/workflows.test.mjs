// Workflows: the compiler from workflows/*.json to .claude/workflows/*.js, the runtime every compiled script
// carries, the sync check, and the commands. Scripts run against stub agents (lib/workflows.mjs dryRun),
// the owner's convention for testing a workflow without starting one.
//   RUN: node --test tools/franken/test/workflows.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { configSchema } from '../lib/config.mjs'
import { validate } from '../lib/schema.mjs'
import { stepProblems } from '../lib/workflow-edit.mjs'
import { DRY_RUN_CHANGE, GENERATED_MARK, buildWorkflows, compareWorkflows, compileWorkflow, dryRun, newWorkflow, readEmbedded, readMeta, runWorkflow, syncProblems, workflowProblems } from '../lib/workflows.mjs'
import commands from '../commands/workflows.mjs'
import sync from '../checks/workflows-sync.mjs'
import { IS_TEMPLATE, REPO, makeProject, templateOnly } from './helpers.mjs'

// The roster fixed in the build brief: every agent a shipped workflow names must be one of these.
const ROSTER = ['chief-of-staff', 'wiki-librarian', 'eng-director', 'requirements-analyst', 'implementer', 'test-engineer', 'quality-director', 'risk-analyst', 'continuity-planner', 'reference-librarian', 'skeptic', 'fact-checker', 'marketing-director', 'content-writer', 'image-designer', 'video-producer', 'crm-director', 'outreach-specialist']
const SHIPPED = ['change-control', 'agent-build', 'workflow-from-session', 'reverify', 'agent-performance-review', 'allocation-critique', 'content-approval']
const WORKFLOWS_DIR = path.join(REPO, 'workflows')
const load = (name) => JSON.parse(fs.readFileSync(path.join(WORKFLOWS_DIR, `${name}.json`), 'utf8'))
// A project made with ./franken init adds, changes and removes workflows with the shipped commands, so every test
// that reads this repo's own workflows/ (as the shipped set, or as a fixture) runs only in the template (helpers.mjs).
const TEMPLATE_ONLY = templateOnly('this reads the template\'s own workflows/, which a project made with ./franken init changes')
const definitions = IS_TEMPLATE ? SHIPPED.map((name) => ({ name, definition: load(name) })) : []
const command = (name) => commands.find((item) => item.name === name)
const errorsOf = (problems) => problems.filter((problem) => problem.level === 'error')
const codes = (problems) => problems.map((problem) => problem.code)

// A small definition that uses every step kind, for the runtime tests.
const SMALL = {
  schema: 'frankenrepo.workflow.v1',
  name: 'small',
  title: 'Small',
  description: 'Every kind of step once.',
  args: [{ name: 'request', required: false }, { name: 'change', required: false }],
  steps: [
    { id: 'raise', title: 'Raise', kind: 'task', when: 'no-change', raises: true, agent: 'chief-of-staff', instructions: 'Open the change.' },
    { id: 'gate', title: 'Gate', kind: 'gate', check: 'ready-for-work' },
    { id: 'build', title: 'Build', kind: 'task', agent: 'implementer', instructions: 'Do it.' },
    { id: 'review', title: 'Review', kind: 'review', agent: 'skeptic', instructions: 'Break it.', lenses: ['correctness'], fix: { agent: 'implementer', max_rounds: 2, gate: 'evidence' } },
    { id: 'approve', title: 'Approve', kind: 'human', roles: ['owner'], meaning: 'approval' },
  ],
}
const compiled = (definition) => compileWorkflow(definition, { agentIds: ROSTER })
const run = (definition, options) => dryRun(compiled(definition), options)
const labels = (calls) => calls.map((call) => call.label)

test('every shipped definition validates against the schema, the step rules and the compiler rules', TEMPLATE_ONLY, () => {
  assert.deepEqual(fs.readdirSync(WORKFLOWS_DIR).filter((name) => name.endsWith('.json')).sort(), [...SHIPPED].sort().map((name) => `${name}.json`))
  for (const { name, definition } of definitions) {
    assert.equal(definition.name, name)
    assert.deepEqual(validate(configSchema('workflow'), definition), [], name)
    assert.deepEqual(stepProblems(definition, { agentIds: ROSTER }), [], name)
    assert.deepEqual(workflowProblems(definition, { agentIds: ROSTER }), [], name)
    assert.ok(definition.whenToUse && definition.args?.length, `${name} has whenToUse and args`)
    assert.equal(definition.steps.at(-1).kind, 'human', `${name} ends with a human step`)
    const agents = definition.steps.flatMap((step) => [step.agent, step.fix?.agent, ...(step.panel ?? []).map((member) => member.agent)]).filter(Boolean)
    for (const agent of agents) assert.ok(ROSTER.includes(agent), `${name} names ${agent}, which is not in the roster`)
  }
})

test('the shipped workflows have the steps the brief asks for', TEMPLATE_ONLY, () => {
  const kinds = (name) => load(name).steps.map((step) => step.kind)
  const byId = (name, id) => load(name).steps.find((step) => step.id === id)
  for (const name of ['change-control', 'agent-build', 'workflow-from-session', 'content-approval']) {
    assert.ok(kinds(name).includes('gate'), `${name} has gates`)
    const review = load(name).steps.find((step) => step.kind === 'review')
    assert.ok(review.fix?.agent, `${name} has a review with a fix loop`)
  }
  assert.equal(byId('change-control', 'review').agent, 'skeptic')
  assert.ok(load('agent-build').steps.some((step) => /\.\/franken agents new --id/.test(step.instructions ?? '')), 'agent-build drafts with agents new')
  assert.equal(byId('reverify', 'read').foreach, 'map', 'reverify has one reader per cluster')
  assert.equal(byId('reverify', 'refute').foreach, 'read', 'reverify puts skeptics on each finding')
  assert.equal(byId('content-approval', 'review').agent, 'fact-checker')
  assert.equal(byId('content-approval', 'review').panel[0].agent, 'marketing-director')
  assert.equal(byId('allocation-critique', 'critique').agent, 'chief-of-staff')
  assert.ok(/kind agent/.test(byId('agent-performance-review', 'raise').instructions), 'performance review proposes a change of kind agent')
})

test('agent-build: a verifier walks each qualification scenario as evidence before the evidence gate, and the signature alone does not activate', TEMPLATE_ONLY, () => {
  const steps = load('agent-build').steps
  const at = (id) => steps.findIndex((step) => step.id === id)
  const qualify = steps[at('qualify')]
  assert.equal(qualify?.agent, 'skeptic')
  assert.match(qualify.instructions, /\.\/franken evidence note <change> .*--covers <R>/)
  assert.ok(at('qualification') < at('qualify') && at('qualify') < at('gate-evidence'), 'the walk-through runs after the scenarios are written and before the evidence gate')
  assert.doesNotMatch(steps[at('approve')].detail, /signature activates/)
  assert.doesNotMatch(load('agent-build').description, /approval that activates/)
})

test('change-control: the plan step leaves widening the scope to the chief of staff, as eng-director is told', TEMPLATE_ONLY, () => {
  const plan = load('change-control').steps.find((step) => step.id === 'plan')
  const director = JSON.parse(fs.readFileSync(path.join(REPO, 'org/agents', `${plan.agent}.json`), 'utf8'))
  assert.match(director.instructions, /ask the chief of staff to widen it/)
  assert.doesNotMatch(plan.instructions, /widen it with/)
  assert.match(plan.instructions, /chief of staff widens the scope/)
})

test('every compiled script runs to its human step on the happy path, and never signs', TEMPLATE_ONLY, async () => {
  for (const { name, definition } of definitions) {
    const { result, calls } = await run(definition, { args: { request: 'r', need: 'n', session: 's', model: 'm', brief: 'b' } })
    const human = definition.steps.at(-1)
    assert.equal(result.status, 'awaiting-human', name)
    assert.equal(result.step, human.id, name)
    assert.equal(result.change, human.meaning === 'decision' ? null : DRY_RUN_CHANGE, name)
    if (human.meaning === 'decision') assert.ok(result.command.startsWith('./franken open'), name)
    else assert.ok(result.command.startsWith(`./franken sign ${DRY_RUN_CHANGE}`), name)
    assert.equal(result.packet, '# Packet\n', name)
    // Only the packet writer is shown the sign command, and only to hand it to the person.
    for (const call of calls.filter((item) => item.kind !== 'packet')) assert.ok(!call.prompt.includes('./franken sign'), `${name}: ${call.label} is never told to sign`)
    for (const call of calls.filter((item) => item.kind !== 'gate')) assert.ok(call.prompt.includes(`FRANKEN_ACTOR=agent:${call.agentType}`), `${name}: ${call.label} is told who it is`)
    for (const call of calls.filter((item) => item.kind === 'gate')) assert.equal(call.effort, 'low', `${name}: ${call.label} runs at low effort`)
  }
})

test('the scripts on disk are what the definitions compile to, and dry-run the same', TEMPLATE_ONLY, async () => {
  for (const { name, definition } of definitions) {
    const file = path.join(REPO, '.claude/workflows', `${name}.js`)
    assert.ok(fs.existsSync(file), `${name}.js is built (./franken workflows build)`)
    const source = fs.readFileSync(file, 'utf8')
    assert.equal(source, compileWorkflow(definition), `${name}.js matches its definition`)
    const { result } = await dryRun(source, { args: { request: 'r', need: 'n', session: 's', model: 'm', brief: 'b' } })
    assert.equal(result.status, 'awaiting-human', name)
  }
})

test('a failing gate stops the script and returns blocked with the blockers', TEMPLATE_ONLY, async () => {
  for (const { name, definition } of definitions) {
    const gates = definition.steps.filter((step) => step.kind === 'gate' && !step.when)
    if (!gates.length) continue
    const first = gates[0]
    const { result, calls } = await run(definition, { args: { request: 'r', need: 'n', session: 's', model: 'm', brief: 'b' }, scenario: { failGates: [first.id] } })
    assert.equal(result.status, 'blocked', name)
    assert.equal(result.step, first.id, name)
    assert.equal(result.check, first.check, name)
    assert.deepEqual(result.blockers, [`stub: ${first.id} did not pass`], name)
    assert.equal(labels(calls).at(-1), first.id, `${name}: nothing runs after the gate`)
  }
})

test('a gate passes only when the exit code and "ok" agree; on_fail warn goes on', async () => {
  const lying = (kind) => (kind === 'gate' ? { command: 'x', exit_code: 0, ok: false, blockers: [] } : undefined)
  const { result } = await run(SMALL, { args: { change: 'CR-0001' }, scenario: { answer: lying } })
  assert.equal(result.status, 'blocked')
  assert.deepEqual(result.blockers, ['./franken gate CR-0001 --require ready-for-work --json exited with 0'])

  const warned = { ...SMALL, steps: SMALL.steps.map((step) => (step.id === 'gate' ? { ...step, on_fail: 'warn' } : step)) }
  const soft = await run(warned, { args: { change: 'CR-0001' }, scenario: { failGates: ['gate'] } })
  assert.equal(soft.result.status, 'awaiting-human')
  assert.equal(soft.result.outputs.gate.passed, false)
  assert.ok(soft.logs.some((line) => line.includes('did not pass, going on')))

  const whole = { ...SMALL, steps: [{ id: 'verify', title: 'Verify', kind: 'gate', check: 'verify' }, SMALL.steps[4]] }
  const verified = await run(whole, { args: { change: 'CR-0001' } })
  assert.ok(verified.calls[0].prompt.includes('./franken verify --json'))
})

test('a rejected review runs the fix loop, re-checks the gate, and then passes', TEMPLATE_ONLY, async () => {
  const { result, calls, reviewRounds } = await run(load('change-control'), { args: { request: 'r' }, scenario: { reject: { review: 1 } } })
  assert.equal(result.status, 'awaiting-human')
  assert.equal(reviewRounds.review, 2)
  const order = labels(calls)
  const fix = order.indexOf('review:fix1')
  assert.ok(fix > order.indexOf('review:r1:correctness'), 'the fix follows the first round')
  assert.equal(order[fix + 1], 'review:fix1:gate', 'the fix gate runs after the fix')
  assert.ok(order.indexOf('review:r2:correctness') > fix + 1, 'every reviewer reviews again')
  assert.equal(calls[fix].agentType, 'implementer')
  assert.ok(calls[fix].prompt.includes('stub finding in round 1'), 'the fixer sees the findings')
  assert.ok(calls[order.indexOf('review:r2:requirements')].prompt.includes('Earlier rounds'), 'round two reviewers see the history')
  assert.equal(result.outputs.review.rounds, 2)
})

test('an exhausted fix loop returns rejected with the findings', TEMPLATE_ONLY, async () => {
  const { result, calls } = await run(load('change-control'), { args: { request: 'r' }, scenario: { reject: { review: 99 } } })
  assert.equal(result.status, 'rejected')
  assert.equal(result.step, 'review')
  assert.equal(result.rounds, 3, 'max_rounds 2 means three reviews')
  assert.equal(labels(calls).filter((label) => /^review:fix\d$/.test(label)).length, 2)
  assert.ok(result.findings.length >= 1)
  assert.ok(!calls.some((call) => call.kind === 'packet'), 'a rejected run never reaches the person')

  const noFix = { ...SMALL, steps: SMALL.steps.map((step) => (step.id === 'review' ? { ...step, fix: undefined } : step)) }
  const once = await run(noFix, { args: { change: 'CR-0001' }, scenario: { reject: { review: 1 } } })
  assert.equal(once.result.status, 'rejected')
  assert.equal(once.result.rounds, 1)
})

test('a failing fix gate stops the loop as blocked', async () => {
  const { result } = await run(SMALL, { args: { change: 'CR-0001' }, scenario: { reject: { review: 1 }, answer: (kind, opts) => (kind === 'gate' && opts.label === 'review:fix1:gate' ? { command: 'x', exit_code: 1, ok: false, blockers: ['evidence is stale'] } : undefined) } })
  assert.equal(result.status, 'blocked')
  assert.equal(result.step, 'review')
  assert.deepEqual(result.blockers, ['evidence is stale'])
})

test('a reviewer that gives no verdict is not an approval', async () => {
  let first = true
  const silent = (kind) => {
    if (kind !== 'review' || !first) return undefined
    first = false
    return null
  }
  const { result, calls } = await run(SMALL, { args: { change: 'CR-0001' }, scenario: { answer: silent } })
  assert.equal(result.status, 'awaiting-human')
  assert.ok(labels(calls).includes('review:fix1'), 'the missing verdict sent the work round the fix loop')
})

test('panel reviewers review alongside the main reviewer, every round', TEMPLATE_ONLY, async () => {
  const { calls } = await run(load('content-approval'), { args: { brief: 'b' }, scenario: { reject: { review: 1 } } })
  const reviews = calls.filter((call) => call.kind === 'review').map((call) => `${call.label}/${call.agentType}`)
  assert.deepEqual(reviews, ['review:r1:facts/fact-checker', 'review:r1:marketing-director-brief/marketing-director', 'review:r2:facts/fact-checker', 'review:r2:marketing-director-brief/marketing-director'])
  assert.ok(calls.find((call) => call.label === 'review:r1:marketing-director-brief').prompt.includes('--role director'))
})

test('weighing findings: one reader per item, claims upheld only by a majority', TEMPLATE_ONLY, async () => {
  const fused = await run(load('reverify'), { args: { model: 'm' } })
  const order = labels(fused.calls)
  assert.deepEqual(order.slice(0, 4), ['map', 'read:1', 'refute:1.1:refute-1', 'refute:1.1:refute-2'])
  assert.equal(fused.result.outputs.refute.items.length, 1)

  const refuted = await run(load('reverify'), { args: { model: 'm' }, scenario: { refute: ['refute'] } })
  assert.equal(refuted.result.outputs.refute.items.length, 0)
  assert.equal(refuted.result.outputs.refute.refuted.length, 1)
  assert.equal(refuted.result.status, 'awaiting-human', 'a run with nothing upheld still records its result')

  // One of two skeptics upholds: not a majority, so the claim falls.
  let vote = 0
  const split = (kind) => (kind === 'refute' ? { refuted: (vote += 1) % 2 === 0, reasoning: 'split' } : undefined)
  const halves = await run(load('reverify'), { args: { model: 'm' }, scenario: { answer: split } })
  assert.equal(halves.result.outputs.refute.items.length, 0)

  // A weighing step that does not directly follow its reader runs on its own, over the finished list.
  const reverify = load('reverify')
  const between = { id: 'tally', title: 'Tally', kind: 'task', agent: 'chief-of-staff', instructions: 'Count the findings.' }
  const apart = await run({ ...reverify, steps: [reverify.steps[0], reverify.steps[1], between, ...reverify.steps.slice(2)] }, { args: { model: 'm' } })
  assert.deepEqual(labels(apart.calls).slice(0, 5), ['map', 'read:1', 'tally', 'refute:1:refute-1', 'refute:1:refute-2'])
  assert.equal(apart.result.outputs.refute.items.length, 1)
})

test('steps that need a change are skipped without one; a run with nothing to propose ends done', TEMPLATE_ONLY, async () => {
  const noChange = (kind, opts) => (kind === 'task' && opts.label === 'raise' ? { summary: 'nothing upheld', change: '', blocked: false } : undefined)
  const { result, logs } = await run(load('agent-performance-review'), { scenario: { answer: noChange } })
  assert.equal(result.status, 'done')
  assert.equal(result.change, null)
  assert.deepEqual(result.skipped, ['gate-requirements', 'decide'])
  assert.ok(logs.some((line) => line.includes('skipped')))

  // A reader that mentions a change id does not set the change: only a step marked "raises" does.
  const chatty = await run({ ...SMALL, steps: [{ id: 'read', title: 'Read', kind: 'task', agent: 'implementer', instructions: 'x' }, SMALL.steps[4]] }, {})
  assert.equal(chatty.result.status, 'blocked')
  assert.match(chatty.result.blockers[0], /no change for a person to sign/)

  const carried = await run(load('change-control'), { args: { change: 'CR-0042' } })
  // The stub gate says no signature is missing, so the T3 requirements-approval stop is skipped too.
  assert.deepEqual(carried.result.skipped, ['raise', 'approve-requirements'])
  assert.equal(carried.result.change, 'CR-0042')
  assert.equal(carried.result.command, './franken sign CR-0042')
})

test('arguments: required ones are enforced, a bad change id is refused, a bare string answers the first', TEMPLATE_ONLY, async () => {
  const missing = await run(load('agent-build'), {})
  assert.equal(missing.result.status, 'blocked')
  assert.equal(missing.result.step, null)
  assert.match(missing.result.blockers[0], /missing argument "need"/)
  assert.equal(missing.calls.length, 0)

  const bad = await run(SMALL, { args: { change: 'CR-1' } })
  assert.match(bad.result.blockers[0], /must be a change id/)

  const bare = await run(SMALL, { args: 'add a greeting' })
  assert.ok(bare.calls[0].prompt.includes('"request": "add a greeting"'))
})

test('a task that is blocked, returns nothing or throws stops the run as blocked', async () => {
  const blocked = await run(SMALL, { args: { request: 'r' }, scenario: { blockTask: ['raise'] } })
  assert.deepEqual([blocked.result.status, blocked.result.step, blocked.result.blockers], ['blocked', 'raise', ['stub: raise is blocked']])

  const nothing = await run(SMALL, { args: { change: 'CR-0001' }, scenario: { answer: (kind, opts) => (opts.label === 'build' ? null : undefined) } })
  assert.match(nothing.result.blockers[0], /implementer returned nothing/)

  const thrown = await run(SMALL, {
    args: { change: 'CR-0001' },
    scenario: {
      answer: (kind, opts) => {
        if (opts.label === 'build') throw new Error('unknown agent type')
        return undefined
      },
    },
  })
  assert.equal(thrown.result.status, 'blocked')
  assert.ok(thrown.logs.some((line) => line.includes('unknown agent type')))

  const noChange = await run(SMALL, { scenario: { answer: (kind, opts) => (opts.label === 'raise' ? { summary: 'x', change: '', blocked: false } : undefined) } })
  assert.equal(noChange.result.step, 'gate')
  assert.match(noChange.result.blockers[0], /no change to check/)
})

test('a human step with several roles gives one command per role', async () => {
  const two = { ...SMALL, steps: SMALL.steps.map((step) => (step.kind === 'human' ? { ...step, roles: ['owner', 'quality'] } : step)) }
  const { result } = await run(two, { args: { change: 'CR-0001' } })
  assert.deepEqual(result.commands, ['./franken sign CR-0001 --role owner', './franken sign CR-0001 --role quality'])
  assert.equal(result.command, result.commands[0])
})

test('meta is a pure literal and its phases match the phase() calls', TEMPLATE_ONLY, async () => {
  for (const { name, definition } of definitions) {
    const source = compiled(definition)
    assert.ok(source.startsWith('export const meta = {'), `${name}: meta is the first statement`)
    const meta = readMeta(source)
    // A pure literal: with its bare keys quoted it is plain JSON (no variables, calls, spreads or templates).
    assert.doesNotThrow(() => JSON.parse(meta.text.replace(/^(\s*)([A-Za-z_$][\w$]*):/gm, '$1"$2":').replace(/,(\s*[}\]])/g, '$1')), name)
    assert.equal(meta.value.name, name)
    assert.ok(meta.value.description && meta.value.whenToUse, name)
    const titles = meta.value.phases.map((item) => item.title)
    assert.equal(new Set(titles).size, titles.length, `${name}: phase titles are unique`)
    const { phases, calls, result } = await dryRun(source, { args: { request: 'r', need: 'n', session: 's', model: 'm', brief: 'b' } })
    for (const title of phases) assert.ok(titles.includes(title), `${name}: phase("${title}") is in meta`)
    for (const call of calls) assert.ok(titles.includes(call.phase), `${name}: ${call.label} reports to a phase in meta`)
    const skippedPhases = definition.steps.filter((step) => result.skipped.includes(step.id)).map((step) => step.phase ?? step.title)
    for (const title of titles) assert.ok(phases.includes(title) || skippedPhases.includes(title), `${name}: meta phase "${title}" is used`)
  }
})

test('no compiled script uses a forbidden API, and the dry run would catch one at run time', TEMPLATE_ONLY, async () => {
  const FORBIDDEN = [/Date\.now\s*\(/, /Math\.random\s*\(/, /new Date\s*\(\s*\)/, /\brequire\s*\(/, /^\s*import\s/m, /\bimport\s*\(/, /\bprocess\./, /\bfetch\s*\(/, /node:/, /\bfs\./]
  for (const { name, definition } of definitions) {
    const source = compiled(definition)
    for (const pattern of FORBIDDEN) assert.ok(!pattern.test(source), `${name} uses ${pattern}`)
    assert.ok(!/budget|workflow\(/.test(source.replace(/WORKFLOW|runWorkflow|workflows?\b/g, '')), `${name} touches only the hooks the test harness provides`)
  }
  const sneaky = compiled(SMALL).replace('return await runWorkflow', 'Date.now()\nreturn await runWorkflow')
  await assert.rejects(dryRun(sneaky, { args: { change: 'CR-0001' } }), /may not call Date\.now/)
  const random = compiled(SMALL).replace('return await runWorkflow', 'Math.random()\nreturn await runWorkflow')
  await assert.rejects(dryRun(random, { args: { change: 'CR-0001' } }), /may not call Math\.random/)
})

test('the runtime is self-contained: it runs the same imported as it does copied into a script', async () => {
  const calls = []
  const hooks = {
    agent: async (prompt, opts) => {
      calls.push(opts.label)
      if (opts.schema.properties.exit_code) return { command: /\.\/franken [^\n]+/.exec(prompt)[0], exit_code: 0, ok: true, blockers: [] }
      if (opts.schema.properties.verdict) return { verdict: 'approve', reasoning: 'ok', findings: [], recorded: true }
      if (opts.schema.properties.packet) return { summary: 's', packet: 'p' }
      return { summary: 's', change: 'CR-0005', blocked: false }
    },
    parallel: (thunks) => Promise.all(thunks.map((thunk) => thunk())),
    pipeline: async () => [],
    log: () => {},
    phase: () => {},
  }
  const direct = await runWorkflow({ name: SMALL.name, title: SMALL.title, args: SMALL.args, steps: SMALL.steps }, { request: 'r' }, hooks)
  const viaScript = await run(SMALL, { args: { request: 'r' } })
  assert.equal(direct.status, viaScript.result.status)
  assert.deepEqual(calls, labels(viaScript.calls))
  assert.deepEqual(readEmbedded(compiled(SMALL)).steps, SMALL.steps)
})

test('the compiler is deterministic and refuses a definition with errors', TEMPLATE_ONLY, () => {
  for (const { definition } of definitions) {
    const a = compiled(definition)
    const b = compiled(JSON.parse(JSON.stringify(definition)))
    assert.equal(a, b)
    assert.ok(a.includes(`${GENERATED_MARK}workflows/${definition.name}.json`))
  }
  assert.throws(() => compileWorkflow({ ...SMALL, steps: [] }), /cannot be compiled/)
})

test('compiler rules: each way a definition can be wrong has its own code', () => {
  const broken = {
    ...SMALL,
    args: [{ name: 'Bad-Name' }, { name: 'x' }, { name: 'x' }],
    steps: [
      { id: 'a', title: 'A', kind: 'task', agent: 'implementer', instructions: 'x', foreach: 'later', when: 'sometimes', model: 'gpt', effort: 'huge', colour: 'red', raises: 'yes' },
      { id: 'later', title: 'Later', kind: 'task', agent: 'implementer', instructions: 'x' },
      { id: 'g', title: 'G', kind: 'gate', check: 'evidence', on_fail: 'ignore' },
      { id: 'r', title: 'R', kind: 'review', agent: 'skeptic', instructions: 'x', role: 'judge', lenses: [], fix: { agent: 'skeptic', max_rounds: 9, gate: 'vibes' } },
      { id: 'w', title: 'W', kind: 'review', agent: 'skeptic', instructions: 'x', foreach: 'g', panel: [{ lens: 'x' }], fix: { agent: 'implementer' } },
      { id: 'h', title: 'H', kind: 'human', roles: ['owner'], meaning: 'decision' },
      { id: 'after', title: 'After', kind: 'task', agent: 'implementer', instructions: 'x' },
    ],
  }
  const found = codes(workflowProblems(broken, { agentIds: ROSTER }))
  for (const code of ['arg-name', 'duplicate-arg', 'step-foreach', 'step-when', 'step-model', 'step-effort', 'unknown-field', 'step-on-fail', 'step-role', 'step-lenses', 'step-fix', 'step-panel', 'step-command', 'after-human', 'step-raises']) assert.ok(found.includes(code), `expected ${code} in ${found.join(', ')}`)
  const unknownField = workflowProblems(broken, { agentIds: ROSTER }).find((problem) => problem.code === 'unknown-field')
  assert.equal(unknownField.level, 'warn', 'an unknown field is a warning, not an error')

  const skipHuman = { ...SMALL, steps: [...SMALL.steps.slice(0, 4), { ...SMALL.steps[4], when: 'has-change' }, { id: 'tail', title: 'Tail', kind: 'task', agent: 'implementer', instructions: 'x' }] }
  assert.ok(!codes(workflowProblems(skipHuman, { agentIds: ROSTER })).includes('after-human'), 'a step after a human step that can be skipped is reachable')
  const inactive = workflowProblems(SMALL, { agentIds: ROSTER, agentStatus: { implementer: 'draft' } })
  assert.ok(inactive.some((problem) => problem.code === 'inactive-agent' && problem.level === 'warn'))
  assert.ok(codes(workflowProblems(SMALL, { agentIds: ['skeptic'] })).includes('unknown-agent'))
})

function projectWithWorkflows() {
  const project = makeProject()
  fs.mkdirSync(project.file('workflows'), { recursive: true })
  for (const name of SHIPPED) fs.copyFileSync(path.join(WORKFLOWS_DIR, `${name}.json`), project.file('workflows', `${name}.json`))
  return project
}

test('build writes every script, then has nothing to do; the sync check catches a hand edit, a missing and a stale file', TEMPLATE_ONLY, () => {
  const project = projectWithWorkflows()
  try {
    const first = buildWorkflows(project.root)
    assert.equal(first.ok, true)
    assert.equal(first.written.length, SHIPPED.length)
    const again = buildWorkflows(project.root)
    assert.deepEqual([again.written.length, again.unchanged.length], [0, SHIPPED.length])
    assert.deepEqual(syncProblems(project.root), [])

    const target = project.file('.claude/workflows/change-control.js')
    fs.appendFileSync(target, '// a hand edit\n')
    assert.deepEqual(codes(syncProblems(project.root)), ['workflow-edited'])
    assert.equal(syncProblems(project.root)[0].where, '.claude/workflows/change-control.js')
    assert.deepEqual(codes(sync.run({ root: project.root })), ['workflow-edited'], 'the check for ./franken check reports the same')

    fs.rmSync(target)
    assert.deepEqual(codes(syncProblems(project.root)), ['workflow-missing'])
    // A Windows checkout may turn line endings into CRLF; that is not a hand edit.
    buildWorkflows(project.root)
    fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace(/\n/g, '\r\n'))
    assert.deepEqual(syncProblems(project.root), [])

    fs.rmSync(project.file('workflows/allocation-critique.json'))
    assert.deepEqual(codes(syncProblems(project.root)), ['workflow-stale'])
    fs.writeFileSync(project.file('.claude/workflows/saved-by-hand.js'), 'export const meta = { name: "x", description: "y" }\n')
    const result = buildWorkflows(project.root)
    assert.deepEqual(result.removed, ['.claude/workflows/allocation-critique.js'])
    assert.deepEqual(result.unmanaged, ['.claude/workflows/saved-by-hand.js'])
    assert.ok(fs.existsSync(project.file('.claude/workflows/saved-by-hand.js')), 'a script nobody generated is never deleted')
    assert.deepEqual(syncProblems(project.root).map((problem) => `${problem.level}:${problem.code}`), ['warn:workflow-unmanaged'])
  } finally {
    project.cleanup()
  }
})

test('build writes nothing while any definition has an error', TEMPLATE_ONLY, () => {
  const project = projectWithWorkflows()
  try {
    const bad = load('change-control')
    bad.steps[0].agent = 'nobody-at-all'
    bad.steps.push({ id: 'late', title: 'Late', kind: 'gate', check: 'verify' })
    fs.writeFileSync(project.file('workflows/change-control.json'), JSON.stringify(bad))
    // The org is not on disk here, so the unknown agent is not caught; the step after the human one is.
    const result = buildWorkflows(project.root)
    assert.equal(result.ok, false)
    assert.ok(codes(result.problems).includes('workflow-after-human'))
    assert.ok(!fs.existsSync(project.file('.claude/workflows')), 'nothing was written')
    assert.deepEqual(compareWorkflows(project.root).find((entry) => entry.name === 'change-control').state, 'invalid')

    fs.writeFileSync(project.file('workflows/renamed.json'), JSON.stringify(load('reverify')))
    assert.ok(codes(syncProblems(project.root)).includes('workflow-file-name'))
  } finally {
    project.cleanup()
  }
})

test('workflows new writes a minimal definition that compiles, and refuses to overwrite', async () => {
  const project = makeProject()
  const ctx = { ...project.base }
  try {
    const out = await command('workflows new').run(ctx, { opts: { name: 'release-notes', title: 'Write the release notes' }, positionals: [] })
    assert.equal(out.data.file, 'workflows/release-notes.json')
    const written = JSON.parse(fs.readFileSync(project.file('workflows/release-notes.json'), 'utf8'))
    assert.deepEqual(written, newWorkflow({ name: 'release-notes', title: 'Write the release notes' }))
    assert.deepEqual(errorsOf(workflowProblems(written, { agentIds: ROSTER })), [])
    assert.throws(() => command('workflows new').run(ctx, { opts: { name: 'release-notes', title: 'Again' }, positionals: [] }), /already exists/)
    assert.throws(() => newWorkflow({ name: 'Bad Name', title: 't' }), /lowercase/)

    const built = await command('workflows build').run(ctx, { opts: {}, positionals: [] })
    assert.deepEqual(built.data.written, ['.claude/workflows/release-notes.js'])
    const checked = await command('workflows check').run(ctx, { opts: {}, positionals: [] })
    assert.equal(checked.exitCode, 0)
    const listed = await command('workflows list').run(ctx, { opts: {}, positionals: [] })
    assert.deepEqual(listed.data.map((row) => [row.name, row.state, row.steps]), [['release-notes', 'in-sync', 2]])
    const dry = await command('workflows dry-run').run(ctx, { opts: { args: '{"change":"CR-0003"}' }, positionals: ['release-notes'] })
    assert.equal(dry.exitCode, 0)
    assert.equal(dry.data.status, 'awaiting-human')
    const blocked = await command('workflows dry-run').run(ctx, { opts: {}, positionals: ['release-notes'] })
    assert.equal(blocked.exitCode, 1, 'with no change, the human step has nothing to sign')
    await assert.rejects(command('workflows dry-run').run(ctx, { opts: {}, positionals: ['nope'] }), /workflows build first/)
  } finally {
    project.cleanup()
  }
})
