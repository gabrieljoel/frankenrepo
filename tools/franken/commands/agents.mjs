// Agent commands: compile the org to Claude Code subagents, check they match, list the roster, draft a new agent.
import fs from 'node:fs'
import { AGENT_ROLES, agentProblems, newAgent, slugify } from '../lib/agent-edit.mjs'
import { buildAgents, compareAgents, generatedPath, readOrg, syncProblems } from '../lib/agents.mjs'
import { inspectChange } from '../lib/changes.mjs'
import { configSchema, loadProject } from '../lib/config.mjs'
import { listStreamIds } from '../lib/ledger.mjs'
import { matchesAny } from '../lib/manifest.mjs'
import { DIRS, FILES, at } from '../lib/paths.mjs'
import { validate } from '../lib/schema.mjs'
import { fail, writeJson } from '../lib/util.mjs'
import { textProblem } from '../lib/text.mjs'

const GROUP = 'Agents'
const ID_COLUMN = 24
const ROLE_COLUMN = 12
const MODEL_COLUMN = 16
const STATUS_COLUMN = 10
const INDENT = '  '

// The draft is written either way: refusing would only push people to write the JSON by hand. The warning says
// that ./franken check will fail until a change ready for work covers the files. Both the JSON and the file that
// `./franken agents build` makes from it count, since both are usually governed.
function uncoveredWarning(ctx, files) {
  let governed
  try {
    governed = loadProject(ctx.root).governed ?? []
  } catch {
    return [] // no readable project.json: ./franken verify reports that
  }
  const open = []
  for (const id of listStreamIds(ctx.root, 'CR')) {
    try {
      const { agg, report } = inspectChange(ctx, id, { manifest: false })
      if (!agg.closed && report.ready.work) open.push(agg.scope)
    } catch {
      // a damaged record covers nothing here; ./franken verify reports it
    }
  }
  const uncovered = files.filter((rel) => matchesAny(governed, rel) && !open.some((scope) => matchesAny(scope, rel)))
  if (!uncovered.length) return []
  const scopes = files.filter((rel) => matchesAny(governed, rel)).map((rel) => `--scope ${rel}`).join(' ')
  return [`Warning: ${uncovered.join(' and ')} ${uncovered.length > 1 ? 'are' : 'is'} governed and no open change ready for work covers ${uncovered.length > 1 ? 'them' : 'it'}, so ./franken check will fail. Open one: ./franken open --kind agent --title "<what>" --reason "<why>" ${scopes}`]
}

// The per-agent rules (lib/agent-edit.mjs), the same ones ./franken verify applies, so `agents check` alone is
// enough to see whether the org is fit to build.
function agentRuleProblems(root) {
  const org = readOrg(root)
  const departmentIds = org.departments.map((department) => department.id)
  const agentIds = org.agents.map(({ value }) => value?.id)
  return org.agents.flatMap(({ file, value }) =>
    agentProblems(value, { departmentIds: departmentIds.length ? departmentIds : null, agentIds, textProblem }).map((problem) => ({ level: problem.level ?? 'error', code: problem.code, where: file, message: problem.message })),
  )
}

const problemLines = (problems) => problems.map((problem) => `  ${problem.level === 'error' ? 'ERROR' : 'warn '}  ${problem.where}: ${problem.message}`)
const hasErrors = (problems) => problems.some((problem) => problem.level === 'error')

const build = {
  name: 'agents build',
  group: GROUP,
  summary: 'Compile org/agents/*.json to .claude/agents/*.md',
  usage: './franken agents build [--dry-run]',
  detail: 'Writes one Claude Code subagent file per active agent and removes generated files for agents that are no\nlonger active. A file in .claude/agents/ that was not generated is reported and left alone. Nothing is written\nwhile a definition has an error. org/ and .claude/ are governed: the edit that led here needs a change record.',
  options: { 'dry-run': { type: 'boolean', help: 'say what would change without writing' } },
  run(ctx, { opts }) {
    const result = buildAgents(ctx.root, { dryRun: Boolean(opts.dry_run) })
    if (!result.ok) {
      return { text: ['Nothing was built. Fix these definitions first:', ...problemLines(result.problems)], data: result, exitCode: 1 }
    }
    const verb = opts.dry_run ? 'Would write' : 'Wrote'
    const lines = [
      `${verb} ${result.written.length} agent file(s); ${result.unchanged.length} already up to date; ${opts.dry_run ? 'would remove' : 'removed'} ${result.removed.length} stale file(s).`,
      ...result.written.map((file) => `  write   ${file}`),
      ...result.removed.map((file) => `  remove  ${file}`),
      ...result.unmanaged.map((file) => `  left    ${file} (not generated from ${DIRS.agents}/: move it into a definition)`),
    ]
    return { text: lines, data: result, exitCode: result.unmanaged.length ? 1 : 0 }
  },
}

const check = {
  name: 'agents check',
  group: GROUP,
  summary: 'Check that .claude/agents matches org/agents and that the org holds together',
  usage: './franken agents check',
  detail: 'Reports a generated file that is missing, edited by hand or stale, a file nobody generated, and org problems:\na department without its director, a reporting cycle, a verifier with an editing or agent-starting tool, a tool that is not a\nClaude Code tool or is a wildcard, an active agent that still holds the text `agents new` filled in.\n./franken check runs the same comparison as the agents-sync check; ./franken verify reports the per-agent rules.',
  options: {},
  run(ctx) {
    const rules = agentRuleProblems(ctx.root)
    const edits = new Set(rules.filter((problem) => problem.code === 'verifier-edits').map((problem) => problem.where))
    const problems = [...rules, ...syncProblems(ctx.root).filter((problem) => !(problem.code === 'verifier-writes' && edits.has(problem.where)))]
    const { entries } = compareAgents(ctx.root)
    const inSync = entries.filter((entry) => entry.state === 'in-sync').length
    const errors = problems.filter((problem) => problem.level === 'error')
    const text = errors.length ? [`FAILED: ${errors.length} problem(s).`, ...problemLines(problems)] : [`OK: ${inSync} agent file(s) match their definitions.`, ...problemLines(problems)]
    return { text, data: { ok: !errors.length, problems, entries }, exitCode: errors.length ? 1 : 0 }
  },
}

const list = {
  name: 'agents list',
  group: GROUP,
  summary: 'The roster: departments, directors and their reports',
  usage: './franken agents list [--all]',
  detail: 'Shows each department with its agents under the one they report to, their role, model, status, version\nand whether the generated file matches. Without --all, retired agents are left out.',
  options: { all: { type: 'boolean', help: 'include retired agents' } },
  run(ctx, { opts }) {
    const org = readOrg(ctx.root)
    const agents = org.agents.map(({ value }) => value).filter((value) => value && typeof value === 'object' && (opts.all || value.status !== 'retired'))
    if (!agents.length) return { text: `No agents yet. Draft one: ./franken agents new --name "<name>" --department <dept> --role specialist`, data: { departments: [], agents: [] } }
    const states = new Map(compareAgents(ctx.root, org).entries.map((entry) => [entry.id, entry.state]))
    const row = (agent, depth) =>
      `${INDENT.repeat(depth + 1)}${agent.id}`.padEnd(ID_COLUMN + INDENT.length * 2) +
      `${agent.role}`.padEnd(ROLE_COLUMN) +
      `${agent.model}${agent.effort ? `/${agent.effort}` : ''}`.padEnd(MODEL_COLUMN) +
      `${agent.status}`.padEnd(STATUS_COLUMN) +
      `${agent.version}  ${states.get(agent.id) ?? 'not-compiled'}`
    const lines = []
    const shown = new Set()
    const walk = (agent, depth, pool) => {
      if (shown.has(agent.id)) return
      shown.add(agent.id)
      lines.push(row(agent, depth))
      for (const report of pool.filter((item) => item.reports_to === agent.id).sort((a, b) => a.id.localeCompare(b.id))) walk(report, depth + 1, pool)
    }
    const departmentIds = org.departments.map((department) => department.id)
    const groups = [...org.departments, ...[...new Set(agents.map((agent) => agent.department))].filter((id) => !departmentIds.includes(id)).sort().map((id) => ({ id, name: id, director: null }))]
    for (const department of groups) {
      const members = agents.filter((agent) => agent.department === department.id)
      lines.push(`${department.name} (${department.id})${department.director ? `, director ${department.director}` : ', no director'}`)
      const tops = members.filter((agent) => !agent.reports_to || !members.some((item) => item.id === agent.reports_to))
      // The director first, then anyone whose manager is outside the department, then whatever a cycle left over.
      tops.sort((a, b) => (a.id === department.director ? -1 : b.id === department.director ? 1 : a.id.localeCompare(b.id)))
      for (const top of tops) walk(top, 0, members)
      for (const rest of members.filter((agent) => !shown.has(agent.id))) walk(rest, 0, members)
      if (!members.length) lines.push(`${INDENT}(no agents)`)
    }
    return {
      text: lines,
      data: {
        departments: groups.map((department) => ({ id: department.id, name: department.name, director: department.director ?? null })),
        agents: agents.map(({ id, name, department, role, reports_to, model, effort, status, version }) => ({ id, name, department, role, reports_to, model, effort: effort ?? null, status, version, compiled: states.get(id) ?? 'not-compiled' })),
      },
    }
  },
}

const create = {
  name: 'agents new',
  group: GROUP,
  summary: 'Write a draft agent definition to org/agents/<id>.json',
  usage: './franken agents new --id <id> --name "<name>" --department <dept> --role <role> [--reports-to <id>]',
  detail: [
    `Roles: ${AGENT_ROLES.join(', ')}. A specialist or a verifier reports to someone (--reports-to); a director reports to the human.`,
    'The model follows the role (sonnet for a specialist, opus otherwise); change it in the JSON. The draft is valid but',
    'not compiled: a change of kind agent fills in its instructions and qualification scenarios, sets its status to',
    'active, and runs `./franken agents build` (SOP-006).',
  ].join('\n'),
  options: {
    id: { type: 'string', help: 'lowercase id, also the file name (default: from the name)' },
    name: { type: 'string', required: true, help: 'display name' },
    department: { type: 'string', required: true, help: 'a department id from org/departments.json' },
    role: { type: 'string', required: true, help: AGENT_ROLES.join(', ') },
    'reports-to': { type: 'string', help: 'the agent this one reports to (not for a director)' },
    mission: { type: 'string', help: 'what this agent is for, in one sentence' },
  },
  run(ctx, { opts }) {
    if (!AGENT_ROLES.includes(opts.role)) fail('usage', `Role "${opts.role}" is not one of ${AGENT_ROLES.join(', ')}.`)
    if (opts.role === 'director' && opts.reports_to) fail('usage', 'A director reports to the human, not to an agent. Drop --reports-to, or choose role specialist or verifier.')
    if (opts.role !== 'director' && !opts.reports_to) fail('usage', `A ${opts.role} reports to a director. Add --reports-to <id>.`)
    const id = opts.id ?? slugify(opts.name)
    const file = at(ctx.root, DIRS.agents, `${id}.json`)
    if (fs.existsSync(file)) fail('exists', `${DIRS.agents}/${id}.json already exists. Edit it under a change record of kind agent, or choose another --id.`)
    const org = readOrg(ctx.root)
    const departmentIds = org.departments.map((department) => department.id)
    if (!fs.existsSync(at(ctx.root, FILES.departments))) fail('no-departments', `There is no ${FILES.departments}. Define the departments before adding agents to them.`)
    const draft = newAgent({ id, name: opts.name, department: opts.department, role: opts.role, reports_to: opts.reports_to ?? null, mission: opts.mission })
    const agentIds = [...org.agents.map(({ value }) => value?.id).filter(Boolean), id]
    const problems = [...validate(configSchema('agent'), draft, 'agent'), ...agentProblems(draft, { departmentIds, agentIds, textProblem }).map((problem) => problem.message)]
    if (problems.length) fail('invalid-agent', `The draft would not be valid, so nothing was written:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`)
    writeJson(file, draft)
    const warning = uncoveredWarning(ctx, [`${DIRS.agents}/${id}.json`, generatedPath(id)])
    return {
      text: [
        `Wrote ${DIRS.agents}/${id}.json (status draft, version ${draft.version}).`,
        ...warning,
        'Next: fill in its mission, responsibilities, instructions and qualification scenarios. The file is governed, so do it',
        'under a change record of kind agent (./franken open --kind agent). When the change activates it (status active),',
        'run ./franken agents build to compile it for Claude Code.',
      ],
      data: { ok: true, id, file: `${DIRS.agents}/${id}.json`, agent: draft, warning: warning[0] ?? null },
    }
  },
}

export default [build, check, list, create]
