// Fix round 2 (2026-12-02), fix2-surface: regressions for the control-room items of briefs/fix2.md Part B.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { newAgent } from '../lib/agent-edit.mjs'
import { addRequirement, assessRisk, openChange, recordPlan } from '../lib/changes.mjs'
import { saveWorkflow } from '../lib/serve.mjs'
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
const project = (tier) => makeProject({ tier, agents: AGENTS, departments: DEPARTMENTS, governed: ['code/**', 'workflows/**', 'org/**'] })

function validWorkflow(name = 'release-notes') {
  const task = { ...newStep('task'), agent: 'implementer', instructions: 'Write the notes from the closed changes.' }
  return { schema: 'frankenrepo.workflow.v1', name, title: 'Release notes', description: 'Write release notes for a version.', steps: [task, newStep('human', [task.id])] }
}

function readyChange(p, scope) {
  const dev = p.agent('implementer', { agent_version: '1.0.0' })
  const { statement } = seedStatement(p)
  const { id } = openChange(dev, { title: 'Add release notes', reason: 'The owner asked for release notes.', scope, sources: [statement] })
  addRequirement(dev, id, { text: 'Release notes are written for each version.', acceptance: 'The workflow builds.', sources: [statement] })
  assessRisk(dev, id, { items: [{ hazard: 'Notes are wrong', severity: 2, probability: 2, detectability: 2, mitigation: 'A review reads them' }] })
  recordPlan(dev, id, { summary: 'Add the workflow.', steps: ['write it', 'build it'], rollback: 'Delete it.', test_strategy: 'Run workflows check.' })
  return id
}

// control-room info #2: at a guarded tier a save succeeds only under a ready change, so the message must not
// tell the user to open one. Where edit_guard is off, the advice to open a change stays.
test('fix2-surface: after a save at a guarded tier the message says to record the work, not to open a change', async () => {
  const p = project('T2')
  try {
    readyChange(p, ['workflows/**'])
    const saved = await saveWorkflow(p.root, 'release-notes', validWorkflow(), { env: p.base.env })
    assert.equal(saved.status, 200, saved.body.message)
    assert.doesNotMatch(saved.body.message, /\.\/franken open/)
    assert.match(saved.body.message, /saved under the open change that covers it/)
    assert.match(saved.body.message, /\.\/franken work /)
  } finally {
    p.cleanup()
  }
  const off = project('T0')
  try {
    const saved = await saveWorkflow(off.root, 'release-notes', validWorkflow(), { env: off.base.env })
    assert.equal(saved.status, 200, saved.body.message)
    assert.match(saved.body.message, /\.\/franken open --title/)
  } finally {
    off.cleanup()
  }
})

// control-room info #3: the box for a change waiting on a human shows next_note (the two-person rule) too.
// The page needs a browser to run; the browser check at 375 px is in the fix2-surface report.
test('fix2-surface: the "Waiting for a human signature" box shows next_note', () => {
  const line = APP.split('\n').find((text) => text.includes('Waiting for a human signature. '))
  assert.ok(line, 'the human box is built on one line of app.js')
  assert.match(line, /change\.next_note \? h\('p'/)
})

// control-room#6: every free-text field wraps at phone width, not only findings, quotes and code. The rule sits
// on main and is inherited; tables keep break-word so their columns are not squeezed.
test('fix2-surface: free text anywhere in main wraps at phone width', () => {
  assert.match(CSS, /(^|\n)main, main code \{[^}]*overflow-wrap: anywhere/)
  assert.match(CSS, /main table \{[^}]*overflow-wrap: break-word/)
})
