// The agent org: the roster in org/, the compiler to .claude/agents, the sync check and the agents commands.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { agentProblems } from '../lib/agent-edit.mjs'
import { COMPILED_STATUS, GENERATED_MARKER, WRITE_TOOLS, buildAgents, compareAgents, compileAgent, definitionProblems, generatedPath, orgProblems, readOrg, syncProblems } from '../lib/agents.mjs'
import { validateConfig } from '../lib/config.mjs'
import { parseArgs } from '../lib/args.mjs'
import agentCommands from '../commands/agents.mjs'
import agentsSync from '../checks/agents-sync.mjs'
import { REPO, makeProject, templateOnly } from './helpers.mjs'

const MIN_INSTRUCTION_WORDS = 150
const MAX_INSTRUCTION_WORDS = 400
const MIN_SCENARIOS = 2
const MAX_SCENARIOS = 3

// The roster fixed in .franken/build/BRIEF.md: id, department, role, reports_to, model.
const ROSTER = [
  ['chief-of-staff', 'executive', 'director', null, 'opus'],
  ['wiki-librarian', 'executive', 'specialist', 'chief-of-staff', 'sonnet'],
  ['eng-director', 'engineering', 'director', null, 'opus'],
  ['requirements-analyst', 'engineering', 'specialist', 'eng-director', 'sonnet'],
  ['implementer', 'engineering', 'specialist', 'eng-director', 'sonnet'],
  ['test-engineer', 'engineering', 'specialist', 'eng-director', 'sonnet'],
  ['quality-director', 'quality', 'director', null, 'opus'],
  ['risk-analyst', 'quality', 'specialist', 'quality-director', 'sonnet'],
  ['continuity-planner', 'quality', 'specialist', 'quality-director', 'sonnet'],
  ['reference-librarian', 'quality', 'specialist', 'quality-director', 'sonnet'],
  ['skeptic', 'quality', 'verifier', 'quality-director', 'opus'],
  ['fact-checker', 'quality', 'verifier', 'quality-director', 'opus'],
  ['marketing-director', 'marketing', 'director', null, 'opus'],
  ['content-writer', 'marketing', 'specialist', 'marketing-director', 'sonnet'],
  ['image-designer', 'marketing', 'specialist', 'marketing-director', 'sonnet'],
  ['video-producer', 'marketing', 'specialist', 'marketing-director', 'sonnet'],
  ['crm-director', 'crm', 'director', null, 'opus'],
  ['outreach-specialist', 'crm', 'specialist', 'crm-director', 'sonnet'],
]
const DEPARTMENT_IDS = ['executive', 'engineering', 'quality', 'marketing', 'crm']

// A project made with ./franken init adds, changes and retires agents with the shipped commands, so every test
// that reads this repo's own org/ (as the roster, or as a fixture) runs only in the template (helpers.mjs).
const TEMPLATE_ONLY = templateOnly('this reads the template\'s own org/, which a project made with ./franken init changes')
const repoOrg = readOrg(REPO)
const repoAgents = repoOrg.agents.map(({ value }) => value)
const command = (name) => agentCommands.find((item) => item.name === `agents ${name}`)
const codes = (problems, level = 'error') => problems.filter((problem) => problem.level === level).map((problem) => problem.code)

// A throwaway project holding a copy of this repo's org, so tests can break it freely.
function orgProject(t, { agents = repoAgents, departments = repoOrg.departments } = {}) {
  const project = makeProject({ agents: structuredClone(agents), departments: structuredClone(departments) })
  t.after(project.cleanup)
  return project
}

// Run an agents command through the same argument parser as the CLI.
function run(project, name, argv = []) {
  const spec = command(name)
  const parsed = parseArgs(argv, spec)
  return spec.run({ ...project.base, json: false }, parsed)
}

const frontmatter = (text) => {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  assert.ok(match, 'the file starts with a frontmatter block')
  return Object.fromEntries(
    match[1].split('\n').map((line) => {
      const index = line.indexOf(': ')
      const value = line.slice(index + 2)
      return [line.slice(0, index), value.startsWith('"') ? JSON.parse(value) : value]
    }),
  )
}

// ---------------------------------------------------------------------------------------------------------
// The roster as shipped

test('roster: the eighteen agents of the brief, with the fixed department, role, manager and model', TEMPLATE_ONLY, () => {
  assert.deepEqual(repoOrg.unreadable, [])
  assert.deepEqual(
    repoAgents.map((agent) => [agent.id, agent.department, agent.role, agent.reports_to, agent.model]).sort(),
    [...ROSTER].sort(),
  )
  assert.deepEqual(repoOrg.departments.map((department) => department.id), DEPARTMENT_IDS)
  for (const agent of repoAgents) {
    assert.equal(agent.status, COMPILED_STATUS, `${agent.id} is active`)
    // Activated at 1.0.0 (SOP-006 step 3); refinements since then bump the minor or patch (step 5), never the major.
    assert.match(agent.version, /^1\.\d+\.\d+$/, `${agent.id} is at a 1.x version`)
  }
})

test('roster: every definition and the departments file validate, with no org warning either', TEMPLATE_ONLY, () => {
  assert.deepEqual(definitionProblems(repoOrg), [])
  const configProblems = validateConfig(REPO).filter((problem) => problem.where.startsWith('org/'))
  assert.deepEqual(configProblems, [])
})

test('roster: instructions are long enough to be specific, say who to act as, and have 2 or 3 scenarios', TEMPLATE_ONLY, () => {
  for (const agent of repoAgents) {
    const words = agent.instructions.split(/\s+/).filter(Boolean).length
    assert.ok(words >= MIN_INSTRUCTION_WORDS && words <= MAX_INSTRUCTION_WORDS, `${agent.id} instructions have ${words} words`)
    assert.ok(agent.instructions.includes(`FRANKEN_ACTOR=agent:${agent.id}`), `${agent.id} instructions name its actor`)
    assert.ok(agent.instructions.includes('./franken '), `${agent.id} instructions name the commands it runs`)
    assert.ok(/stop and ask/i.test(agent.instructions), `${agent.id} instructions say when to stop and ask`)
    assert.ok(agent.qualification.length >= MIN_SCENARIOS && agent.qualification.length <= MAX_SCENARIOS, `${agent.id} has ${agent.qualification.length} scenarios`)
  }
})

test('roster: has agents for requirements, tests, risk analysis and continuity planning (CR-0001.R8)', TEMPLATE_ONLY, () => {
  const ids = repoAgents.map((agent) => agent.id)
  for (const id of ['requirements-analyst', 'test-engineer', 'risk-analyst', 'continuity-planner']) assert.ok(ids.includes(id), id)
})

test('roster: no verifier holds a tool that edits files', TEMPLATE_ONLY, () => {
  const verifiers = repoAgents.filter((agent) => agent.role === 'verifier')
  assert.ok(verifiers.length >= 2)
  for (const agent of verifiers) assert.deepEqual(agent.tools.filter((tool) => WRITE_TOOLS.includes(tool)), [], agent.id)
})

test('roster: every department has its director, and every director leads its own department', TEMPLATE_ONLY, () => {
  for (const department of repoOrg.departments) {
    const director = repoAgents.find((agent) => agent.id === department.director)
    assert.ok(director, `${department.id} names a director that exists`)
    assert.equal(director.role, 'director')
    assert.equal(director.department, department.id)
  }
  for (const agent of repoAgents.filter((item) => item.role !== 'director')) {
    const manager = repoAgents.find((item) => item.id === agent.reports_to)
    assert.equal(manager?.role, 'director', `${agent.id} reports to a director`)
  }
})

test('roster: the generated files in .claude/agents match the definitions', TEMPLATE_ONLY, () => {
  assert.deepEqual(syncProblems(REPO), [])
})

// ---------------------------------------------------------------------------------------------------------
// Org rules

test('org rules: a reporting cycle is an error, reported once', () => {
  const a = { id: 'a', department: 'quality', role: 'specialist', reports_to: 'b', status: 'active', tools: [] }
  const b = { id: 'b', department: 'quality', role: 'specialist', reports_to: 'c', status: 'active', tools: [] }
  const c = { id: 'c', department: 'quality', role: 'specialist', reports_to: 'a', status: 'active', tools: [] }
  const problems = orgProblems([], [a, b, c])
  assert.deepEqual(codes(problems), ['reporting-cycle'])
  assert.match(problems.find((problem) => problem.code === 'reporting-cycle').message, /-> .* -> .* -> /)
  assert.deepEqual(codes(orgProblems([], [{ ...a, reports_to: 'a' }])), ['reporting-cycle'])
  assert.deepEqual(codes(orgProblems([], [a, b, { ...c, reports_to: null, role: 'director' }])), [])
})

test('org rules: a department without a director, or led by a non-director from elsewhere, is an error', () => {
  const lead = { id: 'lead', department: 'quality', role: 'specialist', reports_to: null, status: 'active', tools: [] }
  assert.deepEqual(codes(orgProblems([{ id: 'quality', name: 'Quality', mission: 'm' }], [lead])), ['department-without-director'])
  assert.deepEqual(codes(orgProblems([{ id: 'quality', name: 'Quality', mission: 'm', director: 'lead' }], [lead])), ['director-role'])
  assert.deepEqual(codes(orgProblems([{ id: 'crm', name: 'CRM', mission: 'm', director: 'lead' }], [{ ...lead, role: 'director' }])), ['director-department'])
})

test('org rules: a verifier with MultiEdit or NotebookEdit is an error; Edit and Write are caught by agentProblems', () => {
  const verifier = { id: 'v', department: 'quality', role: 'verifier', reports_to: 'quality-director', status: 'active', tools: ['Read', 'MultiEdit'] }
  assert.deepEqual(codes(orgProblems([], [verifier])), ['verifier-writes'])
  assert.deepEqual(agentProblems({ ...verifier, tools: ['Read', 'Write'] }).map((problem) => problem.code), ['verifier-edits'])
})

// ---------------------------------------------------------------------------------------------------------
// The compiler

test('compiler: deterministic, with the frontmatter Claude Code reads and the generated line first', TEMPLATE_ONLY, () => {
  const org = { departments: repoOrg.departments, agents: repoAgents }
  for (const agent of repoAgents) {
    const once = compileAgent(agent, org)
    assert.equal(compileAgent(structuredClone(agent), structuredClone(org)), once, `${agent.id} compiles to the same bytes twice`)
    const meta = frontmatter(once)
    assert.deepEqual(Object.keys(meta), ['name', 'description', 'tools', 'model', 'effort'])
    assert.equal(meta.name, agent.id)
    assert.equal(meta.tools, agent.tools.join(', '))
    assert.equal(meta.model, agent.model)
    assert.equal(meta.effort, agent.effort)
    assert.ok(meta.description.includes(agent.mission.slice(0, -1)))
    const body = once.slice(once.indexOf('\n---\n') + '\n---\n'.length).trimStart()
    assert.ok(body.startsWith(`${GENERATED_MARKER} \`org/agents/${agent.id}.json\``), `${agent.id} body starts with the generated line`)
    const headings = [...once.matchAll(/^## (.+)$/gm)].map((match) => match[1])
    assert.deepEqual(headings, ['Position in the org', 'Standing rules', 'How to record work', 'Instructions', 'Hand-off', 'Qualification'])
    assert.ok(once.includes(`FRANKEN_ACTOR=agent:${agent.id} `))
    assert.ok(once.endsWith('\n') && !once.endsWith('\n\n'))
  }
})

test('compiler: a description with quotes and colons survives as a YAML string', TEMPLATE_ONLY, () => {
  const agent = { ...repoAgents[0], mission: 'Says "no": often, and \\ sometimes' }
  const meta = frontmatter(compileAgent(agent, { departments: repoOrg.departments, agents: repoAgents }))
  assert.ok(meta.description.endsWith('Says "no": often, and \\ sometimes.'))
})

test('compiler: a director reports to the human and is pointed at agents list for its reports', TEMPLATE_ONLY, () => {
  const org = { departments: repoOrg.departments, agents: repoAgents }
  const text = compileAgent(repoAgents.find((agent) => agent.id === 'eng-director'), org)
  assert.match(text, /Reports to: the human owner of the project, who signs\./)
  assert.match(text, /Direct reports: `\.\/franken agents list` shows who reports to you\./)
  assert.doesNotMatch(compileAgent(repoAgents.find((agent) => agent.id === 'implementer'), org), /Direct reports/)
})

test('compiler: the qualification section does not claim the scenarios were run', TEMPLATE_ONLY, () => {
  const org = { departments: repoOrg.departments, agents: repoAgents }
  for (const agent of repoAgents) {
    const text = compileAgent(agent, org)
    const section = text.slice(text.indexOf('## Qualification'))
    assert.doesNotMatch(section, /are run before/, `${agent.id} does not say its scenarios were run`)
    assert.match(section, /SOP-006/)
  }
})

test('build: adding, then retiring an agent writes only that agent\'s own file, as SOP-006 scopes the change', TEMPLATE_ONLY, (t) => {
  const project = orgProject(t)
  buildAgents(project.root)
  run(project, 'new', ['--id', 'probe-agent', '--name', 'Probe Agent', '--department', 'quality', '--role', 'specialist', '--reports-to', 'quality-director'])
  const file = project.file('org/agents/probe-agent.json')
  const setStatus = (status, fields = {}) => fs.writeFileSync(file, `${JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), ...fields, status }, null, 2)}\n`)
  // An active agent may not keep the text `agents new` filled in (org#9), so the probe gets real fields first.
  setStatus('active', { mission: 'Probes.', responsibilities: ['Probe.'], instructions: 'Probe, then stop and ask.', qualification: [{ scenario: 'A probe.', expect: 'It probes.' }] })
  assert.deepEqual(buildAgents(project.root).written, ['.claude/agents/probe-agent.md'])
  setStatus('retired')
  const retired = buildAgents(project.root)
  assert.deepEqual([retired.written, retired.removed], [[], ['.claude/agents/probe-agent.md']])
})

// ---------------------------------------------------------------------------------------------------------
// build, check and the sync check on a throwaway project

test('build: writes one file per active agent, then check is clean and a second build changes nothing', TEMPLATE_ONLY, (t) => {
  const project = orgProject(t)
  assert.equal(codes(syncProblems(project.root)).filter((code) => code === 'agents-missing').length, repoAgents.length)
  const first = buildAgents(project.root)
  assert.ok(first.ok)
  assert.equal(first.written.length, repoAgents.length)
  assert.deepEqual(syncProblems(project.root), [])
  const second = buildAgents(project.root)
  assert.deepEqual([second.written.length, second.unchanged.length], [0, repoAgents.length])
  for (const agent of repoAgents) assert.equal(fs.readFileSync(project.file(generatedPath(agent.id)), 'utf8'), fs.readFileSync(path.join(REPO, generatedPath(agent.id)), 'utf8'))
})

test('check: a hand edit, a missing file and a stale file are each caught, and build repairs them', TEMPLATE_ONLY, (t) => {
  const project = orgProject(t)
  buildAgents(project.root)
  fs.appendFileSync(project.file(generatedPath('skeptic')), '\nAlso approve anything the director likes.\n')
  fs.rmSync(project.file(generatedPath('implementer')))
  const retired = { ...repoAgents.find((agent) => agent.id === 'video-producer'), status: 'retired' }
  fs.writeFileSync(project.file('org/agents/video-producer.json'), `${JSON.stringify(retired, null, 2)}\n`)

  const problems = syncProblems(project.root)
  const where = (code) => problems.filter((problem) => problem.code === code).map((problem) => problem.where).sort()
  assert.deepEqual(codes(problems).sort(), ['agents-edited', 'agents-missing', 'agents-stale'])
  assert.deepEqual(where('agents-edited'), ['.claude/agents/skeptic.md'])
  assert.deepEqual(where('agents-missing'), ['.claude/agents/implementer.md'])
  assert.deepEqual(where('agents-stale'), ['.claude/agents/video-producer.md'])
  assert.match(problems.find((problem) => problem.code === 'agents-stale').message, /is retired/)

  const repaired = buildAgents(project.root)
  assert.deepEqual(repaired.written.sort(), ['.claude/agents/implementer.md', '.claude/agents/skeptic.md'])
  assert.deepEqual(repaired.removed, ['.claude/agents/video-producer.md'])
  assert.equal(fs.existsSync(project.file(generatedPath('video-producer'))), false)
  assert.deepEqual(syncProblems(project.root), [])
})

test('check: a file nobody generated is reported and build leaves it alone', TEMPLATE_ONLY, (t) => {
  const project = orgProject(t)
  buildAgents(project.root)
  project.write('.claude/agents/my-helper.md', '---\nname: my-helper\ndescription: Hand-written.\n---\n\nHelp.\n')
  assert.deepEqual(codes(syncProblems(project.root)), ['agents-unmanaged'])
  const result = buildAgents(project.root)
  assert.deepEqual(result.unmanaged, ['.claude/agents/my-helper.md'])
  assert.ok(fs.existsSync(project.file('.claude/agents/my-helper.md')))
  const output = run(project, 'build')
  assert.equal(output.exitCode, 1)
})

test('build: refuses to write anything while a definition is broken', TEMPLATE_ONLY, (t) => {
  const cycle = repoAgents.map((agent) => (agent.id === 'eng-director' ? { ...agent, role: 'specialist', reports_to: 'implementer' } : agent))
  const project = orgProject(t, { agents: cycle })
  const result = buildAgents(project.root)
  assert.equal(result.ok, false)
  assert.ok(codes(result.problems).includes('reporting-cycle'))
  assert.ok(codes(result.problems).includes('director-role'))
  assert.equal(fs.existsSync(project.file('.claude/agents')), false)

  project.write('org/agents/broken.json', '{ not json')
  const output = run(project, 'build')
  assert.equal(output.exitCode, 1)
  assert.match([].concat(output.text).join('\n'), /broken\.json: is not valid JSON/)
})

test('agents-sync check: reports what agents check reports, through ./franken check', TEMPLATE_ONLY, async (t) => {
  const project = orgProject(t)
  assert.deepEqual(codes(await agentsSync.run(project.base)), Array(repoAgents.length).fill('agents-missing'))
  buildAgents(project.root)
  assert.deepEqual(await agentsSync.run(project.base), [])
  assert.equal(agentsSync.name, 'agents-sync')
  const { checkAll } = await import('../lib/check.mjs')
  const result = await checkAll(project.base)
  assert.ok(result.extensions.includes('agents-sync'))
  assert.deepEqual(result.problems.filter((problem) => /^agents-/.test(problem.code)), [])
})

test('agents check and agents list: exit codes and roster data', TEMPLATE_ONLY, (t) => {
  const project = orgProject(t)
  assert.equal(run(project, 'check').exitCode, 1)
  run(project, 'build')
  const checked = run(project, 'check')
  assert.equal(checked.exitCode, 0)
  assert.match([].concat(checked.text)[0], new RegExp(`OK: ${repoAgents.length} agent file`))
  const listed = run(project, 'list')
  assert.deepEqual(listed.data.departments.map((department) => department.id), DEPARTMENT_IDS)
  assert.ok(listed.data.agents.every((agent) => agent.compiled === 'in-sync'))
  const text = [].concat(listed.text).join('\n')
  assert.match(text, /^ {2}quality-director/m)
  assert.match(text, /^ {4}skeptic/m)
})

// ---------------------------------------------------------------------------------------------------------
// agents new

test('agents new: writes a valid draft that is not compiled until a change activates it', TEMPLATE_ONLY, (t) => {
  const project = orgProject(t)
  const result = run(project, 'new', ['--id', 'data-steward', '--name', 'Data Steward', '--department', 'quality', '--role', 'specialist', '--reports-to', 'quality-director'])
  const draft = JSON.parse(fs.readFileSync(project.file('org/agents/data-steward.json'), 'utf8'))
  assert.equal(result.data.id, 'data-steward')
  assert.equal(draft.status, 'draft')
  assert.equal(draft.model, 'sonnet')
  assert.deepEqual(validateConfig(project.root).filter((problem) => problem.where.startsWith('org/')), [])
  assert.deepEqual(definitionProblems(readOrg(project.root)), [])
  buildAgents(project.root)
  assert.equal(fs.existsSync(project.file(generatedPath('data-steward'))), false)
  assert.ok(compareAgents(project.root).entries.some((entry) => entry.id === 'data-steward' && entry.state === 'not-compiled'))
})

test('agents new: refuses an existing id, an unknown department, a director with a manager, and a specialist without one', TEMPLATE_ONLY, (t) => {
  const project = orgProject(t)
  const attempt = (argv) => assert.throws(() => run(project, 'new', argv), (error) => error.name === 'FrankenError')
  attempt(['--id', 'skeptic', '--name', 'Skeptic', '--department', 'quality', '--role', 'verifier', '--reports-to', 'quality-director'])
  attempt(['--name', 'Ghost', '--department', 'nowhere', '--role', 'specialist', '--reports-to', 'eng-director'])
  attempt(['--name', 'Ops Director', '--department', 'engineering', '--role', 'director', '--reports-to', 'eng-director'])
  attempt(['--name', 'Loner', '--department', 'engineering', '--role', 'specialist'])
  attempt(['--name', 'Helper', '--department', 'engineering', '--role', 'specialist', '--reports-to', 'nobody'])
  assert.deepEqual(fs.readdirSync(project.file('org/agents')).length, repoAgents.length)
})

test('agents new: warns when no open change ready for work covers the governed file, and not once one does', TEMPLATE_ONLY, async (t) => {
  const { addRequirement, assessRisk, openChange, recordPlan } = await import('../lib/changes.mjs')
  const project = makeProject({ governed: ['org/**'], agents: structuredClone(repoAgents), departments: structuredClone(repoOrg.departments) })
  t.after(project.cleanup)
  const argv = (id) => ['--id', id, '--name', id, '--department', 'quality', '--role', 'specialist', '--reports-to', 'quality-director']
  const uncovered = run(project, 'new', argv('probe-one'))
  assert.match(uncovered.data.warning, /org\/agents\/probe-one\.json is governed and no open change ready for work covers it/)
  assert.ok(fs.existsSync(project.file('org/agents/probe-one.json')), 'the draft is still written')

  const chief = project.agent('chief-of-staff')
  const { id } = openChange(chief, { title: 'Add the probe agent', reason: 'A test needs it.', kind: 'agent', scope: ['org/agents/probe-two.json'] })
  addRequirement(chief, id, { text: 'The agent exists.', acceptance: 'agents check passes.', refs: ['test-std:1.1'] })
  assessRisk(chief, id, { items: [{ hazard: 'Overlap', severity: 2, probability: 2, detectability: 2, mitigation: 'Review' }] })
  recordPlan(chief, id, { summary: 'Draft it.', steps: ['draft'], rollback: 'Delete the file.', test_strategy: 'agents check' })
  const covered = run(project, 'new', argv('probe-two'))
  assert.equal(covered.data.warning, null)
  assert.doesNotMatch([].concat(covered.text).join('\n'), /Warning/)
})
