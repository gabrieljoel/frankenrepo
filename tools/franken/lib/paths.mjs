// Where everything lives. Every path the engine touches is named here once.
import fs from 'node:fs'
import path from 'node:path'
import { fail } from './util.mjs'

export const DIRS = {
  qms: 'qms',
  changes: 'qms/change-control',
  evidence: 'qms/change-control/evidence',
  human: 'qms/human-record',
  telemetry: 'qms/telemetry',
  references: 'qms/references',
  procedures: 'qms/procedures',
  dashboard: 'qms/dashboard',
  org: 'org',
  agents: 'org/agents',
  workflows: 'workflows',
  claudeAgents: '.claude/agents',
  claudeWorkflows: '.claude/workflows',
  local: '.franken',
  localTelemetry: '.franken/telemetry',
  locks: '.franken/locks',
}

// The folders only the engine writes (the records, CLAUDE.md rule 4), and the folders built from JSON (rule 5).
// One list for the guard hook (hooks/guard.mjs), the --out check (lib/out.mjs) and init (lib/init.mjs).
export const RECORD_DIRS = [DIRS.changes, DIRS.human, DIRS.telemetry]
export const GENERATED_DIRS = [DIRS.claudeAgents, DIRS.claudeWorkflows]

export const FILES = {
  project: 'qms/project.json',
  taxonomy: 'qms/taxonomy.json',
  signers: 'qms/signers.json',
  controls: 'qms/controls.json',
  departments: 'org/departments.json',
}

// The repo root is the nearest folder, at or above the start, that holds qms/project.json.
export function findRoot(start = process.cwd(), env = process.env) {
  if (env.FRANKEN_ROOT) {
    const forced = path.resolve(env.FRANKEN_ROOT)
    if (!fs.existsSync(path.join(forced, FILES.project))) fail('no-root', `FRANKEN_ROOT=${forced} has no ${FILES.project}`)
    return forced
  }
  let dir = path.resolve(start)
  for (;;) {
    if (fs.existsSync(path.join(dir, FILES.project))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) fail('no-root', `No ${FILES.project} found at or above ${start}. Run this inside a frankenrepo project.`)
    dir = parent
  }
}

export const at = (root, ...parts) => path.join(root, ...parts)
