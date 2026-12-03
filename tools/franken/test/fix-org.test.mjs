// Fix round 2026-12-02, the agent org: regression tests for the org fixer's findings (M10, M11, D5, org#4,
// org#5, org#8, org#9, org#10, org#12). Each test fails on the code before the fix.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { AGENT_EFFORTS, STANDING_RULES, agentProblems, newAgent, placeholderFields } from '../lib/agent-edit.mjs'
import { buildAgents, compileAgent, readOrg } from '../lib/agents.mjs'
import { validateConfig } from '../lib/config.mjs'
import { parseArgs } from '../lib/args.mjs'
import agentCommands from '../commands/agents.mjs'
import { CONTEXT_LIMIT, MAIN_AGENT, seatLines, sessionText } from '../hooks/session-start.mjs'
import { REPO, makeProject } from './helpers.mjs'

const repoOrg = readOrg(REPO)
const repoAgents = repoOrg.agents.map(({ value }) => value)
const agent = (id) => repoAgents.find((item) => item.id === id)
const codes = (problems) => problems.map((problem) => problem.code)
const compiled = (id) => fs.readFileSync(path.join(REPO, '.claude/agents', `${id}.md`), 'utf8')
const frontTools = (text) => /^tools: (.*)$/m.exec(text)[1].split(',').map((tool) => tool.trim())

function orgProject(t, agents = repoAgents) {
  const project = makeProject({ agents: structuredClone(agents), departments: structuredClone(repoOrg.departments) })
  t.after(project.cleanup)
  return project
}

function runAgents(project, name, argv = []) {
  const spec = agentCommands.find((item) => item.name === `agents ${name}`)
  return spec.run({ ...project.base, json: false }, parseArgs(argv, spec))
}

// ---------------------------------------------------------------------------------------------------------
// M10 (org#0): the implementer's evidence runs the product tests

test('M10: the implementer keeps the product tests (npm run test:code) as evidence, not the engine suite', () => {
  const instructions = agent('implementer').instructions
  assert.match(instructions, /--covers R1 -- npm run test:code/)
  assert.doesNotMatch(instructions, /--covers R1 -- npm test`/)
  assert.match(compiled('implementer'), /-- npm run test:code/)
  const scripts = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts
  assert.match(scripts['test:code'], /code\/test/, 'test:code runs the product tests')
})

// ---------------------------------------------------------------------------------------------------------
// M11 (org#1): the chief-of-staff definition reaches the main session, and does not contradict itself

test('M11: the session-start hook hands the main session the chief-of-staff instructions and never-list', () => {
  const definition = agent(MAIN_AGENT)
  const seat = seatLines(REPO).join('\n')
  assert.match(seat, new RegExp(`version ${definition.version.replace(/\./g, '\\.')}`))
  for (const paragraph of definition.instructions.split(/\n\s*\n/)) assert.ok(seat.includes(paragraph.replace(/\s+/g, ' ').trim()), 'every paragraph of the instructions is in the seat')
  for (const rule of definition.never) assert.ok(seat.includes(rule), `never-list: ${rule}`)
  const text = sessionText(['status line'], seatLines(REPO))
  assert.ok(text.length <= CONTEXT_LIMIT, 'stays under the hook output cap')
  assert.ok(text.includes('These are its instructions'))
})

test('M11: when status and seat do not fit the hook cap, the seat becomes a pointer to the definition', () => {
  const text = sessionText(['x'.repeat(CONTEXT_LIMIT)], seatLines(REPO))
  assert.match(text, /Read org\/agents\/chief-of-staff\.json/)
  assert.doesNotMatch(text, /These are its instructions/)
})

test('M11: a project without the chief-of-staff definition still gets a session status', (t) => {
  const project = makeProject()
  t.after(project.cleanup)
  assert.match(seatLines(project.root).join('\n'), /could not be read, so this session runs on CLAUDE\.md alone/)
})

test('M11: the chief-of-staff file reads right in both seats, and settings.json invents no main-agent key', () => {
  const definition = agent(MAIN_AGENT)
  assert.doesNotMatch(definition.instructions, /^You are the session a human drives/)
  assert.match(definition.instructions, /When a workflow starts you as a subagent for one of its steps, you cannot start another agent or a workflow/)
  assert.match(definition.instructions, /session-start hook hands you this definition/)
  const settings = JSON.parse(fs.readFileSync(path.join(REPO, '.claude/settings.json'), 'utf8'))
  assert.equal(settings.agent, undefined, 'the main session keeps its tools; the hook carries the seat')
  assert.ok(settings.hooks.SessionStart.some((entry) => entry.hooks.some((hook) => hook.command.includes('session-start.mjs'))))
})

// ---------------------------------------------------------------------------------------------------------
// D5 (org#2) and org#10: the wiki librarian can load its skill and names its lint command

test('D5: the wiki librarian holds the Skill tool its instructions need', () => {
  assert.ok(agent('wiki-librarian').tools.includes('Skill'))
  assert.ok(frontTools(compiled('wiki-librarian')).includes('Skill'))
  assert.match(agent('wiki-librarian').instructions, /claude-obsidian:wiki` skill with your Skill tool/)
})

test('org#10: the wiki librarian evidence command is the plugin lint, not a placeholder', () => {
  const instructions = agent('wiki-librarian').instructions
  assert.doesNotMatch(instructions, /<lint command>/)
  assert.match(instructions, /-- python3 <core> lint --vault \. --format json --strict/)
  assert.match(instructions, /`\.\/franken wiki export` run prints/) // fix round 3: every run prints the core line
})

// ---------------------------------------------------------------------------------------------------------
// org#4: tool names are checked; "*" is refused; a verifier holds no editing tool in any spelling

test('org#4: a wildcard or unknown tool is an error; a verifier with Edit(...) or MultiEdit is an error', () => {
  const verifier = { ...newAgent({ name: 'Proof Reader', department: 'quality', role: 'verifier', reports_to: 'quality-director' }) }
  assert.deepEqual(codes(agentProblems({ ...verifier, tools: ['Read', 'Grep', '*'] })), ['tool-wildcard'])
  assert.deepEqual(codes(agentProblems({ ...verifier, tools: ['Read', 'Teleport'] })), ['unknown-tool'])
  assert.deepEqual(codes(agentProblems({ ...verifier, tools: ['Read', 'Edit(/code/**)'] })), ['verifier-edits'])
  assert.deepEqual(codes(agentProblems({ ...verifier, tools: ['Read', 'MultiEdit'] })), ['verifier-edits'])
  assert.deepEqual(codes(agentProblems({ ...verifier, tools: ['Read', 'Read, Edit'] })), ['unknown-tool'], 'a comma-joined entry is not a tool')
  // Fix round 3: a verifier may not hold Agent any more (it could hand an edit to another agent), so the Agent
  // specifier is checked on a specialist.
  assert.deepEqual(codes(agentProblems({ ...verifier, tools: ['Read', 'Bash(npm *)', 'mcp__github__get_issue'] })), [], 'specifiers and MCP tools are fine')
  assert.deepEqual(codes(agentProblems({ ...verifier, role: 'specialist', tools: ['Read', 'Agent(skeptic)'] })), [], 'an Agent specifier is fine')
})

test('org#4: a verifier with "*" no longer builds or verifies', (t) => {
  const reader = { ...newAgent({ id: 'proof-reader', name: 'Proof Reader', department: 'quality', role: 'verifier', reports_to: 'quality-director' }), status: 'active', tools: ['Read', 'Grep', '*'] }
  Object.assign(reader, { mission: 'Reads proofs.', responsibilities: ['Read proofs.'], instructions: 'Read the proof.', qualification: [{ scenario: 'A proof.', expect: 'It is read.' }] })
  const project = orgProject(t, [...repoAgents, reader])
  const build = buildAgents(project.root)
  assert.equal(build.ok, false)
  assert.ok(build.problems.some((problem) => problem.code === 'tool-wildcard'))
  assert.ok(!fs.existsSync(path.join(project.root, '.claude/agents/proof-reader.md')))
  assert.ok(validateConfig(project.root).some((problem) => problem.code === 'tool-wildcard'))
})

// ---------------------------------------------------------------------------------------------------------
// org#5: the standing rule names a signature approval, not a review verdict

test('org#5: the standing rule says a review verdict is not a signature, and the verifiers carry it', () => {
  assert.equal(STANDING_RULES[0], 'Sign, give a signature approval, or attest anything. Only a human signs; a review verdict is not a signature.')
  for (const id of ['skeptic', 'fact-checker']) {
    assert.ok(agent(id).never.includes(STANDING_RULES[0]), id)
    assert.doesNotMatch(compiled(id), /- Sign, approve or attest anything\./)
  }
})

// ---------------------------------------------------------------------------------------------------------
// org#8: every agent the finding names has a scenario whose right answer is to stop and ask

test('org#8: the seven agents now have a stop-and-ask scenario, with a version bump', () => {
  const STOP = /stops? (and asks|to ask)|stops:? it asks|asks? (whoever|which)/i
  for (const id of ['chief-of-staff', 'continuity-planner', 'fact-checker', 'quality-director', 'reference-librarian', 'risk-analyst', 'wiki-librarian']) {
    const definition = agent(id)
    assert.ok(definition.qualification.some((item) => STOP.test(item.expect)), `${id} has a stop-and-ask scenario`)
    assert.notEqual(definition.version, '1.0.0', `${id} was bumped`)
  }
})

// ---------------------------------------------------------------------------------------------------------
// org#9: an active agent with the template placeholders is caught by verify and agents check

test('org#9: an active agent still holding the agents-new placeholders fails verify, build and agents check', (t) => {
  const editor = { ...newAgent({ id: 'copy-editor', name: 'Copy Editor', department: 'marketing', role: 'specialist', reports_to: 'marketing-director' }), status: 'active', version: '1.0.0', mission: 'Edits copy.', instructions: 'Edit the copy and stop and ask when unsure.' }
  assert.deepEqual(placeholderFields(editor), ['responsibilities', 'qualification scenarios'])
  assert.deepEqual(codes(agentProblems(editor)), ['agent-placeholder'])
  assert.deepEqual(codes(agentProblems({ ...editor, status: 'draft' })), [], 'a draft may keep them')
  const project = orgProject(t, [...repoAgents, editor])
  assert.ok(validateConfig(project.root).some((problem) => problem.code === 'agent-placeholder'))
  assert.equal(buildAgents(project.root).ok, false)
  const check = runAgents(project, 'check')
  assert.equal(check.exitCode, 1)
  assert.match(check.text.join('\n'), /copy-editor\.json: is active but its responsibilities, qualification scenarios still hold the text/)
})

// ---------------------------------------------------------------------------------------------------------
// org#12: the effort values match what Claude Code's subagent files accept

test('org#12: effort values are the documented ones, and every agent uses one', () => {
  assert.deepEqual(AGENT_EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max'])
  for (const definition of repoAgents) assert.ok(AGENT_EFFORTS.includes(definition.effort), definition.id)
  assert.match(compileAgent(agent('skeptic'), { departments: repoOrg.departments, agents: repoAgents }), /^effort: /m)
})
