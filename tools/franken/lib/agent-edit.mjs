// Pure functions for drafting and checking an agent definition (org/agents/<id>.json).
// No imports and no Node APIs: the control room's "new agent" form loads this same file in the browser.

export const AGENT_SCHEMA_ID = 'frankenrepo.agent.v1'
export const AGENT_ROLES = ['director', 'specialist', 'verifier']
export const AGENT_STATUSES = ['draft', 'active', 'suspended', 'retired']
export const AGENT_MODELS = ['inherit', 'opus', 'sonnet', 'haiku', 'fable']
// The effort levels a Claude Code subagent file accepts. Source: code.claude.com/docs/en/sub-agents, the
// `effort` row of "Supported frontmatter fields": "Options: low, medium, high, xhigh, max; available levels
// depend on the model" (read 2026-12-02). The integer form the 2.1.326 binary also takes is left out on purpose.
export const AGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

// The built-in tool names a subagent's `tools` list may name. Source: code.claude.com/docs/en/tools-reference,
// the tools table, whose names "are the exact strings you use in ... subagent tool lists" (read 2026-12-02).
// MultiEdit is not in that table any more; it stays here so older definitions still read, and it counts as an
// editing tool. An MCP tool (mcp__<server>__<tool>) is accepted too. A name may carry a specifier, as in
// `Agent(worker)`. "*" is refused: Claude Code reads it as "no restriction", which hands over every tool.
// Task is the older name of Agent. Claude Code still accepts it as an alias (the 2.1.326 binary maps Task to
// Agent), so it is accepted here and treated as Agent.
export const KNOWN_TOOLS = [
  'Agent', 'AskUserQuestion', 'Bash', 'CronCreate', 'CronDelete', 'CronList', 'Edit', 'EnterPlanMode', 'EnterWorktree',
  'ExitPlanMode', 'ExitWorktree', 'Glob', 'Grep', 'ListMcpResourcesTool', 'LSP', 'Monitor', 'MultiEdit', 'NotebookEdit',
  'PowerShell', 'Read', 'ReadMcpResourceTool', 'Skill', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop',
  'TaskUpdate', 'TodoWrite', 'ToolSearch', 'WebFetch', 'WebSearch', 'Workflow', 'Write', 'Task',
]
const MCP_TOOL = /^mcp__[A-Za-z0-9_-]+(__[A-Za-z0-9_*-]+)?$/
// Tools that change files, the same set the guard hook watches. A verifier holds none of them.
export const WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']
// Tools that start another agent (Task is Agent's older name). A verifier holds none of them either: the agent it
// starts could make the edit for it. No shipped verifier holds one (fix round 3 checked org/agents/).
export const DELEGATE_TOOLS = ['Agent', 'Task']
// "Edit(/src/**)" -> "Edit": the tool a list entry grants, whatever specifier it carries.
export const toolBase = (tool) => String(tool ?? '').trim().replace(/\(.*\)$/s, '')

export const ROLE_LABELS = {
  director: 'Director: plans the work of a department and hands finished work to a human',
  specialist: 'Specialist: does one kind of work and reports to a director',
  verifier: 'Verifier: checks work it did not do, and says no when the evidence is thin',
}

// Verifiers read and run; they do not edit the thing they are checking.
const TOOLS = {
  director: ['Read', 'Grep', 'Glob', 'Bash'],
  specialist: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash'],
  verifier: ['Read', 'Grep', 'Glob', 'Bash'],
}

// Every agent, whatever its job, works under these.
export const STANDING_RULES = [
  'Sign, give a signature approval, or attest anything. Only a human signs; a review verdict is not a signature.',
  'Edit the records under qms/ by hand. They are written with ./franken.',
  'Claim a check passed without running it.',
]

const SLUG = /^[a-z0-9][a-z0-9._-]*$/

export const slugify = (text) =>
  String(text ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

// The text `newAgent` fills in, so an agent that is activated with it still in place can be caught.
export const PLACEHOLDERS = {
  mission: /^Describe in one sentence what .* is for\.$/,
  responsibility: 'List what this agent is responsible for, one line each.',
  instructions: 'Write how this agent should do its work: what it reads first, how it decides, what it hands over, and when it stops and asks.',
  scenario: 'Describe a task that shows the agent is fit for its job.',
  expect: 'Describe what a good result looks like.',
}

// A complete draft. It is valid as it stands, and marked "draft" until a change record activates it.
export function newAgent({ id, name, department, role = 'specialist', reports_to = null, mission = '', model } = {}) {
  const agentId = id || slugify(name)
  return {
    schema: AGENT_SCHEMA_ID,
    id: agentId,
    name: name || agentId,
    department: department ?? '',
    role,
    reports_to: role === 'director' ? null : reports_to,
    version: '0.1.0',
    status: 'draft',
    mission: mission || `Describe in one sentence what ${name || agentId} is for.`,
    responsibilities: [PLACEHOLDERS.responsibility],
    inputs: [],
    outputs: [],
    never: [...STANDING_RULES],
    tools: [...(TOOLS[role] ?? TOOLS.specialist)],
    model: model ?? (role === 'specialist' ? 'sonnet' : 'opus'),
    effort: 'medium',
    instructions: PLACEHOLDERS.instructions,
    qualification: [{ scenario: PLACEHOLDERS.scenario, expect: PLACEHOLDERS.expect }],
    kpis: ['first_pass_yield'],
  }
}

// The text fields of an agent and whether each may hold several lines. The name is printed on one line.
const TEXT_FIELDS = { name: false, mission: true, responsibilities: true, inputs: true, outputs: true, never: true, instructions: true, kpis: false }
const QUALIFICATION_FIELDS = ['scenario', 'expect']

// Control and bidi characters in the agent's text (CONTRACT C2): its instructions reach a session's context (the
// seat text of hooks/session-start.mjs) and a compiled agent file. `textProblem` is the one check of lib/text.mjs,
// handed in because this file imports nothing (the browser loads it as it is).
export function agentTextProblems(agent, textProblem) {
  if (typeof textProblem !== 'function' || !agent || typeof agent !== 'object') return []
  const problems = []
  const check = (label, value, lines) => {
    const problem = typeof value === 'string' ? textProblem(`agent's ${label}`, value, { lines }) : null
    if (problem) problems.push({ code: 'agent-text', message: problem })
  }
  for (const [field, lines] of Object.entries(TEXT_FIELDS)) {
    const value = agent[field]
    if (Array.isArray(value)) value.forEach((item, index) => check(`${field}[${index}]`, item, lines))
    else check(field, value, lines)
  }
  for (const [index, item] of (Array.isArray(agent.qualification) ? agent.qualification : []).entries()) {
    for (const field of QUALIFICATION_FIELDS) check(`qualification[${index}].${field}`, item?.[field], true)
  }
  return problems
}

// What is wrong with an agent beyond the shape of its fields. `departmentIds` and `agentIds` may be null
// when the org is not known. `agents` (the other definitions, with role and department) adds the warnings
// about the manager that `./franken agents check` also gives. `textProblem` (lib/text.mjs) adds the refusal of
// control and bidi characters in its text (agentTextProblems). Returns [{ code, message, level? }]; a problem
// with level "warn" is advice and does not make the definition invalid.
export function agentProblems(agent, { departmentIds = null, agentIds = null, agents = null, textProblem = null } = {}) {
  const problems = []
  const add = (code, message) => problems.push({ code, message })
  if (!agent || typeof agent !== 'object') return [{ code: 'agent-shape', message: 'not an agent definition' }]
  problems.push(...agentTextProblems(agent, textProblem))
  if (typeof agent.id !== 'string' || !SLUG.test(agent.id)) add('agent-id', `agent id "${agent.id}" must be lowercase letters, digits, dots or dashes`)
  if (!AGENT_ROLES.includes(agent.role)) add('agent-role', `role "${agent.role}" must be one of ${AGENT_ROLES.join(', ')}`)
  if (departmentIds && departmentIds.length && !departmentIds.includes(agent.department)) add('unknown-department', `department "${agent.department}" is not in org/departments.json`)
  if (agent.reports_to && agent.reports_to === agent.id) add('self-manager', 'an agent cannot report to itself')
  else if (agent.reports_to && agentIds && !agentIds.includes(agent.reports_to)) add('unknown-manager', `reports_to "${agent.reports_to}" is not an agent`)
  if (agent.role && agent.role !== 'director' && !agent.reports_to) add('no-manager', `a ${agent.role} reports to a director`)
  const manager = agent.reports_to && agent.reports_to !== agent.id ? (agents ?? []).find((item) => item?.id === agent.reports_to) : null
  if (manager && manager.role !== 'director') problems.push({ code: 'manager-not-director', level: 'warn', message: `reports to "${manager.id}", a ${manager.role}. Agents report to a director.` })
  if (manager && manager.department !== agent.department) problems.push({ code: 'cross-department', level: 'warn', message: `reports to "${manager.id}" in ${manager.department}, outside its own department ${agent.department}.` })
  const tools = Array.isArray(agent.tools) ? agent.tools : []
  for (const tool of tools) {
    const base = toolBase(tool)
    if (base.includes('*') && !MCP_TOOL.test(base)) add('tool-wildcard', `tool "${tool}" is a wildcard. Claude Code reads "*" as no restriction, so the agent would get every tool. Name each tool instead.`)
    else if (!KNOWN_TOOLS.includes(base) && !MCP_TOOL.test(base)) add('unknown-tool', `tool "${tool}" is not a Claude Code tool. Use one of ${KNOWN_TOOLS.join(', ')}, or an MCP tool named mcp__<server>__<tool>.`)
  }
  const edits = [...new Set(tools.map(toolBase).filter((base) => WRITE_TOOLS.includes(base) || DELEGATE_TOOLS.includes(base)))]
  if (agent.role === 'verifier' && edits.length) add('verifier-edits', `a verifier must not hold ${edits.join(' or ')}: it checks work, it does not change it or hand the change to another agent`)
  if (agent.status === 'active') {
    const left = placeholderFields(agent)
    if (left.length) add('agent-placeholder', `is active but its ${left.join(', ')} still hold the text \`agents new\` filled in. Write the real ones before the agent is activated (SOP-006).`)
  }
  return problems
}

// The fields of a definition that still hold the draft text from `newAgent`.
export function placeholderFields(agent) {
  const left = []
  if (PLACEHOLDERS.mission.test(String(agent?.mission ?? ''))) left.push('mission')
  if ((agent?.responsibilities ?? []).includes(PLACEHOLDERS.responsibility)) left.push('responsibilities')
  if (String(agent?.instructions ?? '').trim() === PLACEHOLDERS.instructions) left.push('instructions')
  if ((agent?.qualification ?? []).some((item) => item?.scenario === PLACEHOLDERS.scenario || item?.expect === PLACEHOLDERS.expect)) left.push('qualification scenarios')
  return left
}
