// Test helpers: a throwaway project in a temp folder, with a steady clock and stand-in people and agents.
// Other test files import from here; `makeProject` is the supported way to get a project to test against.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { addEvidenceRun, addRequirement, assessRisk, openChange, recordPlan, recordReview, recordWork } from '../lib/changes.mjs'
import { addStatement, openHumanRecord } from '../lib/human.mjs'

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
export const CLI = path.join(REPO, 'tools/franken/cli.mjs')

// The variables that change who the engine records, its clock, its evidence and its project. A test sets the
// ones it means to; whatever the shell that runs `npm test` happens to hold must not reach the engine.
export const FRANKEN_VARIABLES = ['FRANKEN_ACTOR', 'FRANKEN_MODEL', 'FRANKEN_NOW', 'FRANKEN_EVIDENCE', 'FRANKEN_ROOT']

// A copy of the environment without the FRANKEN_* variables, for the engine in-process and every child process.
export function hermeticEnv(env = process.env) {
  const clean = { ...env }
  for (const name of FRANKEN_VARIABLES) delete clean[name]
  return clean
}

// The template is the project of type governance-template whose name is the template's own name. A project made
// with `./franken init --type governance-template` has that type too, but its own name. A project changes its
// README, wiki, org and workflows with the shipped commands, so a test of the template's own copy of those runs
// only in the template: pass templateOnly('<why>') as the test's options.
const OWN_PROJECT = JSON.parse(fs.readFileSync(path.join(REPO, 'qms/project.json'), 'utf8'))
export const IS_TEMPLATE = OWN_PROJECT.type === 'governance-template' && OWN_PROJECT.name === OWN_PROJECT.template?.name
export const templateOnly = (why) => ({ skip: !IS_TEMPLATE && why })

const CLOCK_START = Date.parse('2026-01-05T09:00:00.000Z')
const CLOCK_STEP_MS = 60_000

export const SIGNERS = [
  { id: 'ana', name: 'Ana Rivera', email: 'ana@example.test', roles: ['owner'], status: 'active' },
  { id: 'luis', name: 'Luis Ortiz', email: 'luis@example.test', roles: ['quality'], status: 'active' },
  { id: 'eva', name: 'Eva Soto', email: 'eva@example.test', roles: ['owner', 'quality'], status: 'active' },
]

// One project type per tier whose default tier is exactly that tier, so the config stays valid.
const TYPE_FOR_TIER = { T0: 'home-automation', T1: 'brand-and-content', T2: 'governance-template', T3: 'gxp-system' }

const TEST_REFERENCE = {
  schema: 'frankenrepo.reference.v1',
  id: 'test-std',
  title: 'Test standard',
  short: 'TEST',
  publisher: 'Test body',
  edition: '1',
  kind: 'standard',
  status: 'current',
  clauses: [
    { id: 'test-std:1.1', locator: '1.1', title: 'Control of changes', summary: 'Changes are controlled.', verification: { status: 'unverified' } },
    { id: 'test-std:1.2', locator: '1.2', title: 'Records', summary: 'Records are kept.', verification: { status: 'human-verified', by: 'human:ana', at: '2026-01-01' } },
  ],
}

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function makeProject({ tier = 'T2', demo = false, signers = SIGNERS, governed = ['code/**'], stage = 'build', agents = [], departments = [] } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-test-')))
  fs.mkdirSync(path.join(root, 'code'), { recursive: true })
  fs.mkdirSync(path.join(root, 'qms'), { recursive: true })
  fs.copyFileSync(path.join(REPO, 'qms/taxonomy.json'), path.join(root, 'qms/taxonomy.json'))
  writeJson(path.join(root, 'qms/project.json'), { schema: 'frankenrepo.project.v1', name: 'test-project', title: 'Test project', type: TYPE_FOR_TIER[tier], tier, classification: {}, stage, governed, demo, template: { name: 'frankenrepo', version: '0.0.0' } })
  writeJson(path.join(root, 'qms/signers.json'), { schema: 'frankenrepo.signers.v1', signers })
  writeJson(path.join(root, 'qms/references/test-std.json'), TEST_REFERENCE)
  if (departments.length) writeJson(path.join(root, 'org/departments.json'), { schema: 'frankenrepo.departments.v1', departments })
  for (const agent of agents) writeJson(path.join(root, 'org/agents', `${agent.id}.json`), agent)

  let clock = CLOCK_START
  const base = { root, cwd: root, env: hermeticEnv(), tty: false, clock: 'real', now: () => new Date((clock += CLOCK_STEP_MS)), ask: async () => '' }
  const project = {
    root,
    signers,
    base,
    file: (...parts) => path.join(root, ...parts),
    write: (relative, content) => {
      fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true })
      fs.writeFileSync(path.join(root, relative), content)
    },
    agent: (id, extra = {}) => ({ ...base, actor: { kind: 'agent', id, ...extra } }),
    // A human at a terminal who types their own name when asked to sign.
    human: (id, { types } = {}) => {
      const signer = signers.find((item) => item.id === id)
      return { ...base, tty: true, ask: async () => types ?? signer?.name ?? '', actor: { kind: 'human', id, name: signer?.name ?? id } }
    },
    advance: (ms) => {
      clock += ms
    },
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  }
  return project
}

export function seedStatement(project, text = 'Every change needs a reason and a verification.') {
  const scribe = project.agent('scribe')
  const { id: record } = openHumanRecord(scribe, { title: 'Kickoff call', kind: 'meeting-transcript', participants: ['Ana Rivera'], note: 'Transcribed from a recording.' })
  const { id: statement } = addStatement(scribe, record, { text, speaker: 'Ana Rivera', at: '00:10' })
  return { record, statement }
}

export const PASSING = 'node -e "process.exit(0)"'
export const FAILING = 'node -e "console.error(\'boom\'); process.exit(3)"'

// Take a change from opened to "work recorded" at tier T1 or T2, the way an implementer agent would.
export function defineAndBuild(project, { statement, tier = 'T2', author = 'implementer', file = 'code/hello.txt', title = 'Add a greeting' } = {}) {
  const dev = project.agent(author, { agent_version: '1.0.0' })
  const { id } = openChange(dev, { title, reason: 'The owner asked for a greeting on the home page.', scope: ['code/**'], sources: statement ? [statement] : [] })
  addRequirement(dev, id, { text: 'The page greets the visitor by saying hello.', acceptance: 'A run shows the greeting file exists.', sources: statement ? [statement] : [], refs: statement ? [] : ['test-std:1.1'] })
  if (tier !== 'T1') {
    assessRisk(dev, id, { items: [{ hazard: 'The greeting is wrong', severity: 2, probability: 2, detectability: 2, mitigation: 'A run checks it' }] })
    recordPlan(dev, id, { summary: 'Write the greeting file.', steps: ['write the file', 'run the check'], rollback: 'Delete the file.', test_strategy: 'Run the check command.' })
  }
  project.write(file, 'hello\n')
  recordWork(dev, id, { summary: 'Wrote the greeting.', files: [file] })
  return { id, dev }
}

// From "work recorded" to "ready for a signature": executed evidence for R1 and an independent approval.
export function proveAndReview(project, id, { dev, reviewer = 'skeptic' } = {}) {
  addEvidenceRun(dev ?? project.agent('implementer'), id, { command: PASSING, covers: ['R1'], title: 'Greeting check' })
  recordReview(project.agent(reviewer), id, { verdict: 'approve', reasoning: 'Read the file and re-ran the check.' })
}

export function git(root, ...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

export function initGit(root) {
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.name', 'Test Person')
  git(root, 'config', 'user.email', 'nobody@example.test')
  git(root, 'config', 'commit.gpgsign', 'false')
  fs.writeFileSync(path.join(root, '.gitignore'), '.franken/\n')
}

export function commitAll(root, message) {
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', message)
}

// Run the real CLI in a subprocess against a test project. No terminal is attached, as for an agent. Only the
// FRANKEN_* variables given here reach it: with `actor: null` it runs with no actor at all.
export function cli(project, args, { actor = 'agent:implementer', env = {} } = {}) {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd: project.root, encoding: 'utf8', env: { ...hermeticEnv(), FRANKEN_ROOT: project.root, ...(actor ? { FRANKEN_ACTOR: actor } : {}), ...env } })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

export const sshKeygenAvailable = () => !spawnSync('ssh-keygen', ['-Y', 'sign'], { encoding: 'utf8' }).error

export function makeSshKey(dir, name) {
  const file = path.join(dir, name)
  const result = spawnSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-C', name, '-f', file], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`ssh-keygen failed: ${result.stderr}`)
  return { privateKey: file, publicKey: fs.readFileSync(`${file}.pub`, 'utf8').trim() }
}

// Commit one file onto a branch without touching the working tree or the current branch (git plumbing), as if
// another branch had been merged there. Used to give the base a record with the same id as one on this branch.
export function commitOnBranch(root, branch, file, content, message = `${file} on ${branch}`) {
  const run = (args, { input, env = {} } = {}) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', input, env: { ...process.env, ...env } })
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
    return result.stdout.trim()
  }
  const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-index-')), 'index')
  try {
    const blob = run(['hash-object', '-w', '--stdin'], { input: content })
    run(['read-tree', branch], { env: { GIT_INDEX_FILE: index } })
    run(['update-index', '--add', '--cacheinfo', `100644,${blob},${file}`], { env: { GIT_INDEX_FILE: index } })
    const tree = run(['write-tree'], { env: { GIT_INDEX_FILE: index } })
    const commit = run(['commit-tree', tree, '-p', branch, '-m', message])
    run(['update-ref', `refs/heads/${branch}`, commit])
  } finally {
    fs.rmSync(path.dirname(index), { recursive: true, force: true })
  }
}

// A record on the base under the same id as a change on this branch, opened by a different first event: the
// collision ./franken renumber resolves (CONTRACT C5).
export const OTHER_FIRST_EVENT = (id) => `${JSON.stringify({ stream: id, seq: 1, type: 'cr.opened', data: { title: 'Another change with the same id' } })}\n`
