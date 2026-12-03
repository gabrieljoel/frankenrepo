// Prints the state of the test scenario to state.sample.json, next to this file.
//   RUN: node tools/franken/test/fixtures/make-sample.mjs
// The sample shows every key `./franken state` produces, filled with realistic (invented) data.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildState } from '../../lib/state.mjs'
import { buildScenario } from '../scenario.mjs'

const { project } = buildScenario()
try {
  const state = buildState({ ...project.agent('reader'), now: () => new Date('2026-03-16T12:00:00.000Z') })
  const out = path.join(path.dirname(fileURLToPath(import.meta.url)), 'state.sample.json')
  fs.writeFileSync(out, `${JSON.stringify(state, null, 2)}\n`)
  console.log(`${out}: ${state.changes.length} changes, ${state.org.agents.length} agents, ${state.allocation.weeks.length} weeks`)
} finally {
  project.cleanup()
}
