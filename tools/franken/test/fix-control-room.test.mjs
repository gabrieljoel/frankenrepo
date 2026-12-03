// Fix round 2026-12-02, control room: regressions for the findings of the control-room lens.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { newAgent } from '../lib/agent-edit.mjs'
import { addRequirement, assessRisk, openChange, recordPlan } from '../lib/changes.mjs'
import { saveAgent, saveWorkflow, startServer, TOKEN_HEADER, visible } from '../lib/serve.mjs'
import { newStep } from '../lib/workflow-edit.mjs'
import { REPO, makeProject, seedStatement } from './helpers.mjs'

const UI = path.join(REPO, 'tools/franken/ui')
const APP = fs.readFileSync(path.join(UI, 'app.js'), 'utf8')
const CSS = fs.readFileSync(path.join(UI, 'app.css'), 'utf8')

const DEPARTMENTS = [{ id: 'engineering', name: 'Engineering', mission: 'Build it.', director: 'eng-director' }]
const AGENTS = [
  { ...newAgent({ id: 'eng-director', name: 'Engineering Director', department: 'engineering', role: 'director' }), status: 'active', version: '1.0.0' },
  { ...newAgent({ id: 'implementer', name: 'Implementer', department: 'engineering', role: 'specialist', reports_to: 'eng-director' }), status: 'active', version: '1.0.0' },
]

function validWorkflow(name = 'release-notes') {
  const task = { ...newStep('task'), agent: 'implementer', instructions: 'Write the notes from the closed changes.' }
  return { schema: 'frankenrepo.workflow.v1', name, title: 'Release notes', description: 'Write release notes for a version.', steps: [task, newStep('human', [task.id])] }
}

const project = (tier) => makeProject({ tier, agents: AGENTS, departments: DEPARTMENTS, governed: ['code/**', 'workflows/**', 'org/**'] })

// A change that covers `scope` and is ready for work at T2: a requirement traced to a statement, a risk, a plan.
function readyChange(p, scope) {
  const dev = p.agent('implementer', { agent_version: '1.0.0' })
  const { statement } = seedStatement(p)
  const { id } = openChange(dev, { title: 'Add release notes', reason: 'The owner asked for release notes.', scope, sources: [statement] })
  addRequirement(dev, id, { text: 'Release notes are written for each version.', acceptance: 'The workflow builds.', sources: [statement] })
  assessRisk(dev, id, { items: [{ hazard: 'Notes are wrong', severity: 2, probability: 2, detectability: 2, mitigation: 'A review reads them' }] })
  recordPlan(dev, id, { summary: 'Add the workflow.', steps: ['write it', 'build it'], rollback: 'Delete it.', test_strategy: 'Run workflows check.' })
  return id
}

// control-room#1 / guardrails#7
test('a save of a governed file with no change ready for work is refused where the edit guard warns or blocks', async () => {
  for (const tier of ['T1', 'T2', 'T3']) {
    const p = project(tier)
    try {
      const workflow = await saveWorkflow(p.root, 'release-notes', validWorkflow(), { env: p.base.env })
      assert.equal(workflow.status, 409, `${tier}: ${workflow.body.message}`)
      assert.equal(workflow.body.refused, 'edit-guard')
      assert.match(workflow.body.message, /ready for work/)
      assert.match(workflow.body.message, /\.\/franken open --title/)
      assert.ok(!fs.existsSync(p.file('workflows/release-notes.json')), `${tier}: the refused workflow was written`)
      const draft = newAgent({ name: 'Release Writer', department: 'engineering', role: 'specialist', reports_to: 'eng-director' })
      const agent = await saveAgent(p.root, draft.id, draft, { env: p.base.env })
      assert.equal(agent.status, 409, `${tier}: ${agent.body.message}`)
      assert.ok(!fs.existsSync(p.file(`org/agents/${draft.id}.json`)), `${tier}: the refused agent was written`)
    } finally {
      p.cleanup()
    }
  }
})

test('a save goes through under a change that is ready for work and covers the file, and where the guard is off', async () => {
  const p = project('T2')
  try {
    readyChange(p, ['workflows/**'])
    const saved = await saveWorkflow(p.root, 'release-notes', validWorkflow(), { env: p.base.env })
    assert.equal(saved.status, 200, saved.body.message)
    assert.ok(fs.existsSync(p.file('workflows/release-notes.json')))
    const draft = newAgent({ name: 'Release Writer', department: 'engineering', role: 'specialist', reports_to: 'eng-director' })
    assert.equal((await saveAgent(p.root, draft.id, draft, { env: p.base.env })).status, 409, 'the change covers workflows/**, not org/**')
  } finally {
    p.cleanup()
  }
  const off = project('T0')
  try {
    assert.equal((await saveWorkflow(off.root, 'release-notes', validWorkflow(), { env: off.base.env })).status, 200)
  } finally {
    off.cleanup()
  }
})

// control-room#9
test('the server log shows a refused name with its control and bidi characters escaped, on one line', async () => {
  assert.equal(visible('a\nb‮c\u001b[2K'), 'a<U+000A>b<U+202E>c<U+001B>[2K')
  const p = project('T0')
  const lines = []
  const running = await startServer(p.base, { port: 0, log: (line) => lines.push(line) })
  try {
    const response = await fetch(`${running.url}api/workflows/a%0A%E2%80%AEb`, { method: 'PUT', headers: { 'content-type': 'application/json', [TOKEN_HEADER]: running.token }, body: '{}' })
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.ok(!/[\n‮]/.test(body.message), body.message)
    assert.equal(lines.length, 1)
    assert.ok(!/[\n\r‮]/.test(lines[0]), lines[0])
    assert.match(lines[0], /Refused to save "a<U\+000A><U\+202E>b"/)
  } finally {
    await running.close()
    p.cleanup()
  }
})

// control-room#0 (M16): the page runs only in a browser, so these read the source. The browser run is in the report.
test('Skip to content focuses the main region without changing the address, and an unknown hash keeps the view', () => {
  assert.match(APP, /querySelector\('a\.skip'\)\?\.addEventListener\('click', \(event\) => \{\s*event\.preventDefault\(\)\s*document\.getElementById\('main'\)\?\.focus\(\)/)
  assert.match(APP, /if \(!known && current && location\.hash\) return current/)
})

// control-room#2
test('a save with the server stopped gives a message instead of an uncaught error', () => {
  assert.match(APP, /try \{\s*response = await fetch\(/)
  assert.match(APP, /The control room server is not running\. Start \.\/franken ui and save again\./)
})

// control-room#3
test('the problems of a refused save are shown in the Problems panel and on the step cards until the next edit', () => {
  assert.match(APP, /const problems = shownProblems\(def\)/)
  assert.match(APP, /function setDraft\(name, def\) \{\s*drafts\.set\(name, def\)\s*workflowResult = null/)
})

// control-room#7
test('selectors built from a step id escape it, and a bad selector cannot end render early', () => {
  assert.ok(!/\[data-step="\$\{(step\.id|stepId|inserted\.id|flashId)\}"\]/.test(APP), 'a step id goes into a selector unescaped')
  assert.match(APP, /CSS\.escape/)
})

// control-room#6
test('long unbreakable text in a finding, a quote or inline code wraps at phone width', () => {
  for (const rule of [/\.finding \{[^}]*overflow-wrap: anywhere/, /blockquote \{[^}]*overflow-wrap: anywhere/, /main code \{[^}]*overflow-wrap: anywhere/]) assert.match(CSS, rule)
})

// control-room#10
test('the workflow panel says a compiled script must be rebuilt after a save', () => {
  assert.ok(!APP.includes("'A compiled script exists in .claude/workflows/.'"))
  assert.match(APP, /after saving, rebuild it with \.\/franken workflows build/)
})
