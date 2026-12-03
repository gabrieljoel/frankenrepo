// The CI gate runs the base branch's engine from one folder against the pull request's tree in another
// (FRANKEN_ROOT), the way .github/workflows/qms.yml does. These tests stand in for that run: the engine in this
// repo is "the base engine", and a throwaway project with its own copy of the engine is "the pull request".
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { checkAll } from '../lib/check.mjs'
import { ENGINE_DIR, projectEngine } from '../lib/engine-home.mjs'
import { CLI, REPO, commitAll, git, initGit, makeProject } from './helpers.mjs'

const ENGINE = 'tools/franken'
// The engine without its tests: what a project needs to run ./franken, and quick to copy.
const copyEngine = (root) => fs.cpSync(path.join(REPO, ENGINE), path.join(root, ENGINE), { recursive: true, filter: (source) => !source.startsWith(path.join(REPO, ENGINE, 'test')) })

// A project whose base branch "main" carries its own copy of the engine, with code/** and tools/** governed.
function projectWithEngine(t) {
  const project = makeProject({ tier: 'T2', governed: ['code/**', 'tools/**'] })
  t.after(project.cleanup)
  copyEngine(project.root)
  project.write('code/app.txt', 'v1\n')
  initGit(project.root)
  commitAll(project.root, 'base')
  return project
}

// The gate's run: this repo's engine, started outside the tree it judges, with FRANKEN_ROOT naming that tree.
function gate(root, engine = CLI) {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-gate-')))
  const env = { ...process.env, FRANKEN_ROOT: root }
  for (const name of ['FRANKEN_ACTOR', 'FRANKEN_MODEL', 'FRANKEN_NOW', 'FRANKEN_EVIDENCE']) delete env[name]
  const result = spawnSync(process.execPath, [engine, 'check', '--base', 'main', '--require', 'approved', '--no-working', '--json'], { cwd: outside, encoding: 'utf8', env })
  fs.rmSync(outside, { recursive: true, force: true })
  return { status: result.status, stderr: result.stderr, data: JSON.parse(result.stdout) }
}

const where = (data, code) => data.problems.filter((problem) => problem.code === code).map((problem) => problem.where)

test('the base engine judges a pull request that rewrites the engine, and a check planted on the branch never runs', (t) => {
  const project = projectWithEngine(t)
  const marker = path.join(project.root, '..', `planted-check-ran-${path.basename(project.root)}`)
  t.after(() => fs.rmSync(marker, { force: true }))
  git(project.root, 'checkout', '-q', '-b', 'pr')
  // The branch's engine stops looking at governed files, and it brings a check of its own.
  const checkFile = project.file(ENGINE, 'lib/check.mjs')
  const source = fs.readFileSync(checkFile, 'utf8')
  assert.ok(source.includes('for (const file of governed) {'), 'the line this test rewrites is still in lib/check.mjs')
  fs.writeFileSync(checkFile, source.replace('for (const file of governed) {', 'for (const file of []) {'))
  project.write(`${ENGINE}/checks/zz-planted.mjs`, `import fs from 'node:fs'\nexport default { name: 'planted', run() { fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); return [] } }\n`)
  project.write('code/app.txt', 'v2, with no change record\n')
  commitAll(project.root, 'unapproved edits')

  // What the old CI did: the branch's own engine passes its own edits.
  const own = gate(project.root, project.file(ENGINE, 'cli.mjs'))
  // (Its extra checks may still complain about this bare test project; what matters is that coverage went blind.)
  assert.deepEqual(where(own.data, 'uncovered'), [], 'the branch engine passes its own edits, which is why CI must not run it')
  assert.ok(own.data.extensions.includes('planted'), 'the branch engine runs the check the branch brought')
  fs.rmSync(marker, { force: true })

  // What the gate does now: the base engine finds every uncovered governed file and runs only its own checks.
  const result = gate(project.root)
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(where(result.data, 'uncovered').sort(), ['code/app.txt', `${ENGINE}/checks/zz-planted.mjs`, `${ENGINE}/lib/check.mjs`])
  assert.ok(!fs.existsSync(marker), 'a check from the pull request tree ran in the gate')
  assert.ok(!result.data.extensions.includes('planted'))
})

test('a pull request that adds a command and documents it is not failed by the base engine\'s docs check', (t) => {
  const project = projectWithEngine(t)
  git(project.root, 'checkout', '-q', '-b', 'pr')
  project.write(`${ENGINE}/commands/hello.mjs`, "export default { name: 'hello', group: 'help', summary: 'Say hello.', usage: './franken hello', options: {}, needsRoot: false, run: () => ({ text: 'hello' }) }\n")
  project.write('code/USAGE.md', 'Run `./franken hello` to be greeted.\n')
  commitAll(project.root, 'a new command')

  assert.equal(projectEngine(project.root), 'differs')
  const result = gate(project.root)
  // Still failed, for the right reason: the edits are not covered by an approved change.
  assert.equal(result.status, 1)
  assert.deepEqual(where(result.data, 'uncovered').sort(), ['code/USAGE.md', `${ENGINE}/commands/hello.mjs`])
  // Not failed for naming a command the base engine does not know yet: that check belongs to the branch's engine.
  assert.deepEqual(where(result.data, 'unknown-command'), [])
  assert.ok(!result.data.problems.some((problem) => /hello" is not a command/.test(problem.message)), JSON.stringify(result.data.problems))
  const skipped = result.data.problems.find((problem) => problem.code === 'extensions-skipped')
  assert.equal(skipped?.level, 'warn')
  assert.match(skipped.message, /docs-commands/)
  // The data checks still run from the base engine (fix round 2, clean-ci #2).
  assert.deepEqual(result.data.extensions, ['guardrails', 'references'])
})

test('a pull request that leaves the engine alone still gets every extra check from the base engine', async (t) => {
  const project = makeProject({ tier: 'T2', governed: ['code/**'] })
  t.after(project.cleanup)
  // No engine in the tree, and an engine identical to the running one: both run the extra checks.
  assert.equal(projectEngine(project.root), 'absent')
  const reader = project.agent('ci')
  assert.ok((await checkAll(reader)).extensions.includes('docs-commands'))
  copyEngine(project.root)
  fs.cpSync(path.join(REPO, ENGINE, 'test'), project.file(ENGINE, 'test'), { recursive: true })
  assert.equal(projectEngine(project.root), 'same')
  const result = await checkAll(reader)
  assert.ok(result.extensions.includes('docs-commands'))
  assert.ok(!result.problems.some((problem) => problem.code === 'extensions-skipped'))
  // The template itself: its engine is the running engine.
  assert.equal(projectEngine(REPO), 'same')
  assert.equal(fs.realpathSync(ENGINE_DIR), fs.realpathSync(path.join(REPO, ENGINE)))
})

// ---------------------------------------------------------------------------------------------------------
// The GitHub side, read as text: the engine has no YAML parser and needs none for this. None of it has run on
// GitHub; these tests pin the shape the README and SOP-003 describe.

const read = (relative) => fs.readFileSync(path.join(REPO, relative), 'utf8')
// A project made with ./franken init runs these tests too, with its own README (from the scaffold) in place of
// the template's. The README part is the template's; the scaffold README belongs to init (clean-clone).
const PROJECT = JSON.parse(read('qms/project.json'))
const IS_TEMPLATE = PROJECT.type === 'governance-template' && PROJECT.name === PROJECT.template?.name
const runLines = (workflow) => workflow.split('\n').filter((line) => /^\s+run: /.test(line) || /^\s{10,}\S/.test(line))

test('the qms gate runs from the base branch, reads the pull request as data, and never runs its code', () => {
  const gateFile = read('.github/workflows/qms.yml')
  const triggers = gateFile.slice(gateFile.indexOf('\non:'), gateFile.indexOf('\npermissions:'))
  assert.match(triggers, /^ {2}pull_request_target:/m, 'the workflow file comes from the default branch')
  assert.doesNotMatch(triggers, /^ {2}pull_request:/m, 'a pull_request trigger would take the workflow from the pull request')
  assert.match(gateFile, /^permissions:\n {2}contents: read\n/m)
  assert.match(gateFile, /^ {2}qms:\n(?: {4}.*\n)*? {4}name: qms$/m, 'the job the ruleset requires')
  assert.equal(gateFile.match(/uses: actions\/checkout@v7/g).length, 2)
  assert.equal(gateFile.match(/^ +persist-credentials: false$/gm).length, 2, 'neither checkout leaves the token in git config')
  assert.equal(gateFile.match(/ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}/g).length, 2, 'both checkouts are of the base commit, never of fork code')
  assert.doesNotMatch(gateFile, /allow-unsafe-pr-checkout|secrets\./)
  assert.match(gateFile, /package-manager-cache: false/)
  // Nothing from the pull request is executed: no npm, no franken script, no hooks, no LFS download.
  for (const line of runLines(gateFile)) assert.doesNotMatch(line, /\bnpm\b|\bnpx\b|pr\/franken|\.\/franken /, line)
  assert.match(gateFile, /core\.hooksPath=\/dev\/null/)
  assert.match(gateFile, /GIT_LFS_SKIP_SMUDGE: '1'/)
  assert.match(gateFile, /cli=\$GITHUB_WORKSPACE\/base\/tools\/franken\/cli\.mjs/)
  assert.match(gateFile, /FRANKEN_ROOT: \$\{\{ github\.workspace \}\}\/pr/)
  assert.match(gateFile, /run: node "\$CLI" check --base "\$BASE_SHA" --require approved --no-working/)
  // The one fallback to the pull request's engine is for this repository only, and it warns.
  assert.match(gateFile, /elif \[ "\$SAME_REPO" = "true" \] && \[ -f pr\/tools\/franken\/cli\.mjs \]; then\n\s+message=.*\n\s+echo "::warning /)
})

test('the tests run in their own pull_request workflow, on the oldest and the current Node line', () => {
  const tests = read('.github/workflows/tests.yml')
  const oldest = /(\d+)/.exec(JSON.parse(read('package.json')).engines.node)[1]
  const matrix = /^\s+node: \[([^\]]*)\]/m.exec(tests)
  assert.ok(matrix, 'the tests run on a matrix of Node lines')
  const lines = matrix[1].split(',').map((item) => item.trim())
  assert.ok(lines.includes(oldest) && lines.length >= 2)
  assert.match(tests, /^ {2}pull_request:$/m)
  assert.doesNotMatch(tests, /pull_request_target|secrets\./)
  assert.match(tests, /run: npm test$/m)
  assert.match(tests, /run: npm run test:code$/m)
  assert.match(tests, /run: \.\/franken check$/m, 'the branch\'s own engine runs its extra checks')
  // The required "tests" check fails, not skips, when a job it needs fails.
  assert.match(tests, /^ {2}tests:\n {4}# .*\n {4}name: tests\n {4}needs: \[node, self-check\]\n(?: {4}#.*\n)* {4}if: \$\{\{ !cancelled\(\) \}\}/m)
  assert.doesNotMatch(tests, /name: qms/, 'no job here may carry the gate\'s name')
})

test('the ruleset requires the gate from GitHub Actions and code owner review of the gate files', () => {
  const ruleset = JSON.parse(read('.github/rulesets/main.json'))
  const GITHUB_ACTIONS_APP_ID = 15368 // GET https://api.github.com/apps/github-actions, December 2026
  assert.deepEqual(ruleset.rules.find((rule) => rule.type === 'required_status_checks').parameters.required_status_checks, [
    { context: 'qms', integration_id: GITHUB_ACTIONS_APP_ID },
    { context: 'tests', integration_id: GITHUB_ACTIONS_APP_ID },
  ])
  assert.equal(ruleset.rules.find((rule) => rule.type === 'pull_request').parameters.require_code_owner_review, true)
  assert.deepEqual(ruleset.bypass_actors, [])
  const owners = read('.github/CODEOWNERS').split('\n').filter((line) => line && !line.startsWith('#')).map((line) => line.split(/\s+/)[0])
  for (const pathOwned of ['/.github/', '/tools/', '/franken', '/package.json', '/qms/project.json', '/qms/taxonomy.json', '/qms/signers.json']) assert.ok(owners.includes(pathOwned), pathOwned)
  assert.ok(!owners.includes('*'), 'an owner on every path would stop a one-person project from merging anything')
})

test('apply-ruleset keeps code owner review unless asked to turn it off', () => {
  const script = path.join(REPO, 'tools/github/apply-ruleset.sh')
  const body = (...args) => {
    const run = spawnSync('bash', [script, '--repo', 'owner/name', ...args], { encoding: 'utf8' })
    assert.equal(run.status, 0, run.stderr)
    return JSON.parse(run.stdout.slice(run.stdout.indexOf('with this body:') + 'with this body:'.length)).rules.find((rule) => rule.type === 'pull_request').parameters
  }
  const pick = (parameters) => [parameters.required_approving_review_count, parameters.require_code_owner_review]
  assert.deepEqual(pick(body()), [0, true])
  assert.deepEqual(pick(body('--approvals', '1')), [1, true])
  assert.deepEqual(pick(body('--approvals', '0')), [0, true])
  assert.deepEqual(pick(body('--no-code-owner-review')), [0, false])
})

test('README and SOP-003 say what protects the gate, and how the first signers get in', () => {
  const readme = IS_TEMPLATE ? read('README.md') : null
  const sop = read('qms/procedures/SOP-003-signatures-and-approvals.md')
  for (const text of [readme, sop].filter(Boolean)) {
    assert.match(text, /pull_request_target/)
    assert.match(text, /baseline\s+commit/)
    assert.match(text, /directly on the default branch, once/)
    assert.match(text, /author's\s+approval of their own pull request/)
    // The gate sentence the other docs share now says where the gate comes from.
    assert.match(text, /The gate that cannot be talked around is `\.\/franken check` in CI \(the `qms` check/)
  }
  if (readme) assert.match(readme, /None of this has run on GitHub/)
  // Replacing a key: on the pull request verify (the branch's keys) fails and check --base (the base's keys) passes.
  assert.match(sop, /CI's\s+`\.\/franken verify`\s+step\s+fails/)
  assert.match(sop, /`\.\/franken check --base`\s+step\s+still\s+passes\s+that\s+part/)
  assert.match(sop, /once merged, both fail on every later pull request/)
})
