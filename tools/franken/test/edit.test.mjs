// The pure editing helpers the control room shares with the engine: workflow steps and agent drafts.
//   RUN: node --test tools/franken/test/edit.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENT_ROLES, agentProblems, newAgent } from '../lib/agent-edit.mjs'
import { configSchema, validateConfig } from '../lib/config.mjs'
import { validate } from '../lib/schema.mjs'
import { GATE_CHECKS, STEP_KINDS, insertStep, moveStep, newStep, removeStep, stepProblems, uniqueStepId, updateStep } from '../lib/workflow-edit.mjs'
import { makeProject } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BASE = {
  schema: 'frankenrepo.workflow.v1',
  name: 'ship',
  title: 'Ship a change',
  description: 'From request to signature.',
  steps: [
    { id: 'build', title: 'Build', kind: 'task', agent: 'implementer', instructions: 'Do the work.' },
    { id: 'sign', title: 'Sign', kind: 'human', roles: ['owner'] },
  ],
}
const codes = (problems) => problems.map((problem) => problem.code)

test('the plus button: a new step of any kind is valid as inserted, and lands where it was put', () => {
  for (const kind of STEP_KINDS) {
    const step = newStep(kind, BASE.steps.map((item) => item.id))
    const edited = insertStep(BASE, 1, kind === 'task' ? { ...step, agent: 'implementer', instructions: 'Check it.' } : step)
    assert.deepEqual(edited.steps.map((item) => item.id), ['build', step.id, 'sign'])
    // A human step put before another one leaves that one unreachable: the compiler's after-human rule
    // (workflowProblems in lib/workflows.mjs), which stepProblems applies too.
    const expected = kind === 'human' ? [{ code: 'after-human', step: 'sign' }] : []
    assert.deepEqual(stepProblems(edited, { agentIds: ['implementer', 'skeptic'] }).map(({ code, step: at }) => ({ code, step: at })), expected, kind)
    assert.deepEqual(validate(configSchema('workflow'), edited), [], kind)
  }
  assert.equal(BASE.steps.length, 2, 'the original definition is never mutated')
  assert.throws(() => newStep('dance'), /Unknown step kind/)
})

test('ids stay unique, positions are clamped, and steps can be moved, changed and removed', () => {
  assert.equal(uniqueStepId('review', []), 'review')
  assert.equal(uniqueStepId('review', ['review', 'review-2']), 'review-3')
  assert.equal(uniqueStepId('Not A Slug', []), 'step')
  const twice = insertStep(insertStep(BASE, 99, newStep('gate')), -5, newStep('gate'))
  assert.deepEqual(twice.steps.map((item) => item.id), ['gate-2', 'build', 'sign', 'gate'])
  assert.deepEqual(moveStep(twice, 'gate', 1).steps.map((item) => item.id), ['gate-2', 'gate', 'build', 'sign'])
  assert.deepEqual(moveStep(twice, 'nope', 0).steps.map((item) => item.id), twice.steps.map((item) => item.id))
  assert.deepEqual(removeStep(twice, 'gate-2').steps.map((item) => item.id), ['build', 'sign', 'gate'])
  const renamed = updateStep(BASE, 'build', { title: 'Build it', id: 'hijack' })
  assert.deepEqual([renamed.steps[0].id, renamed.steps[0].title], ['build', 'Build it'])
})

test('step rules: every way a step can be wrong has its own code', () => {
  const broken = {
    steps: [
      { id: 'a', title: 'No agent', kind: 'task' },
      { id: 'a', title: 'Twice', kind: 'gate' },
      { id: 'b', title: 'Bad check', kind: 'gate', check: 'vibes' },
      { id: 'c', title: 'No roles', kind: 'human' },
      { id: 'd', title: 'Stranger', kind: 'review', agent: 'nobody', instructions: 'Look.', votes: 0 },
      { id: 'e', title: '', kind: 'task', agent: 'implementer', instructions: 'x' },
      { id: 'f', title: 'Odd', kind: 'dance' },
      { id: 'Bad Id', title: 'x', kind: 'task' },
    ],
  }
  const found = codes(stepProblems(broken, { agentIds: ['implementer'] }))
  for (const code of ['step-agent', 'step-instructions', 'duplicate-step', 'step-check', 'step-roles', 'unknown-agent', 'step-votes', 'step-title', 'step-kind', 'step-id']) assert.ok(found.includes(code), `${code} missing from ${found}`)
  assert.deepEqual(codes(stepProblems({ steps: [] })), ['no-steps'])
  // With no org known, agent names are not checked.
  assert.ok(!codes(stepProblems(broken)).includes('unknown-agent'))
  assert.ok(GATE_CHECKS.includes('ready-for-work'))
})

test('a new agent draft is complete and valid, and the org rules catch what the shape cannot', () => {
  for (const role of AGENT_ROLES) {
    const draft = newAgent({ name: 'Claims Reviewer', department: 'quality', role, reports_to: role === 'director' ? null : 'quality-director' })
    assert.equal(draft.id, 'claims-reviewer')
    assert.equal(draft.status, 'draft')
    assert.deepEqual(validate(configSchema('agent'), draft), [], role)
    assert.deepEqual(agentProblems(draft, { departmentIds: ['quality'], agentIds: ['quality-director'] }), [], role)
  }
  assert.ok(!newAgent({ name: 'V', role: 'verifier' }).tools.includes('Edit'))
  assert.equal(newAgent({ name: 'D', role: 'director', reports_to: 'someone' }).reports_to, null)
  const bad = { ...newAgent({ name: 'Loose Cannon', department: 'finance', role: 'verifier', reports_to: 'ghost' }), tools: ['Read', 'Edit'] }
  assert.deepEqual(codes(agentProblems(bad, { departmentIds: ['quality'], agentIds: ['quality-director'] })).sort(), ['unknown-department', 'unknown-manager', 'verifier-edits'])
  assert.deepEqual(codes(agentProblems({ ...bad, reports_to: bad.id, tools: [] })), ['self-manager'])
  assert.deepEqual(codes(agentProblems({ ...bad, reports_to: null, tools: [] })), ['no-manager'])
})

test('the engine applies the very same rules to the files on disk', (t) => {
  const project = makeProject({ tier: 'T1' })
  t.after(project.cleanup)
  project.write('workflows/ship.json', JSON.stringify({ ...BASE, steps: [...BASE.steps, { id: 'gate', title: 'Gate', kind: 'gate', check: 'vibes' }] }))
  project.write('org/agents/loose.json', JSON.stringify({ ...newAgent({ id: 'loose', name: 'Loose', department: 'quality', role: 'verifier', reports_to: 'ghost' }), tools: ['Edit'] }))
  const found = codes(validateConfig(project.root))
  for (const code of ['step-check', 'unknown-agent', 'unknown-manager', 'verifier-edits']) assert.ok(found.includes(code), `${code} missing from ${found}`)
})

test('both helpers are browser-safe: no imports, no Node globals', () => {
  for (const file of ['workflow-edit.mjs', 'agent-edit.mjs']) {
    const source = fs.readFileSync(path.join(HERE, '../lib', file), 'utf8')
    assert.ok(!/^\s*import\s/m.test(source), `${file} must not import anything`)
    assert.ok(!/\bprocess\.|\brequire\(|\bBuffer\.|\b__dirname\b/.test(source), `${file} must not touch Node globals`)
  }
})

test('stepProblems: a step after a human step never runs, unless that human step has a when (control-room#4)', () => {
  const human = { id: 'approve', title: 'Approve', kind: 'human', roles: ['owner'] }
  const after = { id: 'close', title: 'Close', kind: 'gate', check: 'ready-to-close' }
  const blocked = stepProblems({ ...BASE, steps: [BASE.steps[0], human, after] }, { agentIds: ['implementer'] })
  assert.deepEqual(codes(blocked), ['after-human'])
  assert.match(blocked[0].message, /step "close" comes after the human step "approve" and would never run/)
  const skippable = { ...human, meaning: 'requirements-approval', when: 'unsigned' }
  assert.deepEqual(stepProblems({ ...BASE, steps: [BASE.steps[0], skippable, after] }, { agentIds: ['implementer'] }), [])
})
