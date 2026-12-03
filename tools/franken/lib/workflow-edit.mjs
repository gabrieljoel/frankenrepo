// Pure functions for editing a workflow definition (workflows/<name>.json).
// No imports and no Node APIs: the control room loads this same file in the browser, so the builder's
// plus button and the engine's validation cannot disagree about what a valid step is.

export const STEP_KINDS = ['task', 'gate', 'review', 'human']

// What a gate step may ask the engine: any value `./franken gate --require` accepts, or a whole-repo check.
export const GATE_CHECKS = ['ready-for-work', 'ready-for-approval', 'ready-to-close', 'requirements', 'requirements_approval', 'risk', 'plan', 'implementation', 'evidence', 'review', 'approval', 'verify', 'check']

export const STEP_KIND_LABELS = {
  task: 'Task: an agent does a piece of work',
  gate: 'Gate: the engine decides whether the change may go on',
  review: 'Review: agents who did not do the work try to refute it',
  human: 'Human: a person reads the packet and signs or rejects',
}

const SLUG = /^[a-z0-9][a-z0-9._-]*$/

const TEMPLATES = {
  task: { title: 'New step', kind: 'task', detail: '', agent: '', instructions: '' },
  gate: { title: 'Gate', kind: 'gate', detail: 'Stop here unless the engine says the change may go on.', check: 'ready-for-work', on_fail: 'stop' },
  review: { title: 'Independent review', kind: 'review', detail: 'Reviewers who did not do the work try to refute it.', agent: 'skeptic', instructions: 'Try to prove the work wrong. Re-run the evidence. Approve only what you could not break.', lenses: ['correctness'], votes: 1 },
  human: { title: 'Human approval', kind: 'human', detail: 'A human reads the packet and signs or rejects.', roles: ['owner'], meaning: 'approval' },
}

const clone = (value) => JSON.parse(JSON.stringify(value))

// "review", then "review-2", "review-3": the first id not taken.
export function uniqueStepId(base, existingIds = []) {
  const taken = new Set(existingIds)
  const root = SLUG.test(base) ? base : 'step'
  if (!taken.has(root)) return root
  let n = 2
  while (taken.has(`${root}-${n}`)) n += 1
  return `${root}-${n}`
}

export function newStep(kind, existingIds = []) {
  if (!STEP_KINDS.includes(kind)) throw new Error(`Unknown step kind "${kind}". Kinds: ${STEP_KINDS.join(', ')}.`)
  return { id: uniqueStepId(kind, existingIds), ...clone(TEMPLATES[kind]) }
}

// Insert a step so that it becomes steps[index]. Returns a new definition; the one passed in is untouched.
export function insertStep(definition, index, step) {
  const next = clone(definition)
  const steps = next.steps ?? []
  const position = Math.max(0, Math.min(steps.length, Number.isInteger(index) ? index : steps.length))
  const id = uniqueStepId(step.id ?? step.kind ?? 'step', steps.map((item) => item.id))
  steps.splice(position, 0, { ...clone(step), id })
  next.steps = steps
  return next
}

export function removeStep(definition, stepId) {
  const next = clone(definition)
  next.steps = (next.steps ?? []).filter((step) => step.id !== stepId)
  return next
}

export function moveStep(definition, stepId, toIndex) {
  const next = clone(definition)
  const steps = next.steps ?? []
  const from = steps.findIndex((step) => step.id === stepId)
  if (from < 0) return next
  const [step] = steps.splice(from, 1)
  steps.splice(Math.max(0, Math.min(steps.length, toIndex)), 0, step)
  return next
}

export function updateStep(definition, stepId, patch) {
  const next = clone(definition)
  next.steps = (next.steps ?? []).map((step) => (step.id === stepId ? { ...step, ...clone(patch), id: step.id } : step))
  return next
}

// The rules a list of steps must satisfy. `agentIds` (a list, or null when the org is not known) lets
// the caller also check that each named agent exists; an empty list is an org with no agents, so every
// name is unknown. Returns [{ code, step, message }].
export function stepProblems(definition, { agentIds = null } = {}) {
  const problems = []
  const add = (code, step, message) => problems.push({ code, step, message })
  const steps = Array.isArray(definition?.steps) ? definition.steps : []
  if (!steps.length) add('no-steps', null, 'a workflow needs at least one step')
  const seen = new Set()
  // A workflow stops when it reaches a person, so a step after a human step never runs, unless that human step
  // has a `when` and can be skipped. The same rule as workflowProblems in lib/workflows.mjs (code after-human).
  let humanStep = null
  for (const step of steps) {
    const id = step?.id
    if (typeof id !== 'string' || !SLUG.test(id)) {
      add('step-id', id ?? null, `step id "${id}" must be lowercase letters, digits, dots or dashes`)
      continue
    }
    if (seen.has(id)) add('duplicate-step', id, `step "${id}" appears twice`)
    seen.add(id)
    if (!String(step.title ?? '').trim()) add('step-title', id, `step "${id}" needs a title`)
    if (!STEP_KINDS.includes(step.kind)) {
      add('step-kind', id, `step "${id}" has kind "${step.kind}"; kinds are ${STEP_KINDS.join(', ')}`)
      continue
    }
    if (humanStep) add('after-human', id, `step "${id}" comes after the human step "${humanStep}" and would never run: a workflow stops when it reaches a person`)
    if (step.kind === 'human') humanStep = step.when ? null : id
    const needsAgent = step.kind === 'task' || step.kind === 'review'
    if (needsAgent && !step.agent) add('step-agent', id, `step "${id}" (${step.kind}) needs an agent`)
    if (needsAgent && !String(step.instructions ?? '').trim()) add('step-instructions', id, `step "${id}" (${step.kind}) needs instructions`)
    if (step.agent && Array.isArray(agentIds) && !agentIds.includes(step.agent)) add('unknown-agent', id, `step "${id}" names agent "${step.agent}", which is not in org/agents/`)
    if (step.kind === 'gate') {
      if (!step.check) add('step-check', id, `step "${id}" (gate) needs a check`)
      else if (!GATE_CHECKS.includes(step.check)) add('step-check', id, `step "${id}" (gate) has check "${step.check}"; checks are ${GATE_CHECKS.join(', ')}`)
    }
    if (step.kind === 'human' && !(Array.isArray(step.roles) && step.roles.length)) add('step-roles', id, `step "${id}" (human) needs roles`)
    if (step.kind === 'review' && step.votes !== undefined && !(Number.isInteger(step.votes) && step.votes >= 1)) add('step-votes', id, `step "${id}" (review) needs votes to be a whole number, 1 or more`)
  }
  return problems
}
