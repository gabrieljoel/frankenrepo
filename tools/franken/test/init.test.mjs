// init: a new project made from the template is complete, clean, at the right tier, and passes its own checks.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, describe, test } from 'node:test'
import initCommand from '../commands/init.mjs'
import { CODEOWNERS_PLACEHOLDER, chooseTier, classify, findPluginCore, initProject, nextSteps, renderReadme } from '../lib/init.mjs'
import { loadTaxonomy } from '../lib/config.mjs'
import { REPO, hermeticEnv } from './helpers.mjs'

const NOW = new Date('2026-12-02T10:00:00.000Z')
const TODAY = '2026-12-02'
const NESTED_RUN = 'FRANKEN_NESTED_NPM_TEST' // set inside a new project's own npm test, so it does not start another
// The nested suite (about 500 tests after fix round 2) takes about 45 s on a quiet laptop, but it runs inside the outer
// suite, at the same time. The checkers of fix round 1 measured 195 s alone on a busy machine and saw it pass the
// old 300 s limit four times with several suites running at once (load average up to 180). 15 minutes is about
// 20 times the quiet time. The CI job that runs this suite (.github/workflows/tests.yml, job "node") allows 30
// minutes, which leaves room for these 15 and the rest of the suite; raise both together.
const MS_PER_MINUTE = 60_000
const NESTED_TEST_TIMEOUT_MS = 15 * MS_PER_MINUTE
const temps = []
const tempDir = (prefix = 'franken-init-') => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  temps.push(dir)
  return dir
}
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true })
})

// Git that ignores the machine's own config (signing keys, hooks, identity) and uses a test identity. No FRANKEN_*
// variable of the shell that runs the tests reaches the new project's engine or its own npm test.
function gitEnv() {
  const home = tempDir('franken-gitconfig-')
  const config = path.join(home, '.gitconfig')
  fs.writeFileSync(config, '[user]\n\tname = Rosa Llanos\n\temail = rosa@example.test\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n')
  return { ...hermeticEnv(), GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', CLAUDE_OBSIDIAN_CORE: '' }
}

const make = (options = {}) => {
  const target = path.join(tempDir(), options.dir ?? 'project')
  const env = options.env ?? gitEnv()
  return { result: initProject({ target, name: 'lights', type: 'home-automation', vault: 'scaffold', env, now: NOW, ...options, dir: undefined }), env }
}

// Run the new project's own engine, not the template's.
function own(root, args, env) {
  const result = spawnSync(process.execPath, [path.join(root, 'tools/franken/cli.mjs'), ...args], { cwd: root, encoding: 'utf8', env: { ...env, FRANKEN_ROOT: root, FRANKEN_ACTOR: 'agent:chief-of-staff' } })
  let json = null
  try {
    json = JSON.parse(result.stdout)
  } catch {
    json = null
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

const read = (root, file) => fs.readFileSync(path.join(root, file), 'utf8')
const exists = (root, file) => fs.existsSync(path.join(root, file))

describe('a new project', () => {
  const { result, env } = make({ commit: true, title: 'Lights at home' })
  const root = result.root

  test('has the engine, the QMS content, the org, the workflows and the sample code', () => {
    for (const file of ['franken', 'CLAUDE.md', 'package.json', 'README.md', '.gitignore', '.gitattributes', 'tools/franken/cli.mjs', 'tools/franken/lib/init.mjs', 'qms/taxonomy.json', 'code/README.md', 'code/src/greeting.mjs']) {
      assert.ok(exists(root, file), `${file} is missing`)
    }
    for (const dir of ['org', 'workflows', 'qms/procedures', 'qms/references', '.claude', '.github']) {
      if (exists(REPO, dir)) assert.ok(exists(root, dir), `${dir} is missing`)
    }
    assert.ok(fs.statSync(path.join(root, 'franken')).mode & 0o100, './franken must stay executable')
  })

  test('has no records, no local state and none of the template history', () => {
    for (const dir of ['qms/change-control', 'qms/human-record', 'qms/telemetry']) assert.deepEqual(fs.readdirSync(path.join(root, dir)), ['.gitkeep'], `${dir} must be empty`)
    for (const gone of ['.franken', '.vault-meta', 'node_modules', 'qms/dashboard', '.claude/settings.local.json']) assert.ok(!exists(root, gone), `${gone} must not be copied`)
    assert.deepEqual(JSON.parse(read(root, 'qms/signers.json')).signers, [])
  })

  test('writes a fresh project.json from the type, at the tier the type requires', () => {
    const project = JSON.parse(read(root, 'qms/project.json'))
    const template = JSON.parse(read(REPO, 'qms/project.json'))
    assert.equal(project.name, 'lights')
    assert.equal(project.title, 'Lights at home')
    assert.equal(project.type, 'home-automation')
    assert.equal(project.tier, 'T0')
    assert.equal(project.stage, 'build')
    assert.equal(project.demo, false)
    assert.deepEqual(project.classification, loadTaxonomy(REPO).project_types['home-automation'].defaults)
    assert.deepEqual(project.governed, template.governed)
    assert.equal(project.template.name, 'frankenrepo')
    assert.match(project.template.version, /^\d+\.\d+\.\d+$/)
  })

  test('renames the package and fills the README', () => {
    const pkg = JSON.parse(read(root, 'package.json'))
    assert.equal(pkg.name, 'lights')
    assert.equal(pkg.description, 'Lights at home')
    assert.deepEqual(pkg.scripts, JSON.parse(read(REPO, 'package.json')).scripts)
    const readme = read(root, 'README.md')
    assert.match(readme, /^# Lights at home/)
    assert.match(readme, /T0/)
    assert.doesNotMatch(readme, /\{\{/)
  })

  test('gets a fresh vault with dotfile names and today as its date', () => {
    for (const file of ['.obsidian/app.json', '.claude-obsidian.json', '.raw/.manifest.json', 'inbox/.gitkeep', 'wiki/index.md', 'wiki/overview.md']) assert.ok(exists(root, file), `${file} is missing`)
    assert.ok(!exists(root, 'dot-obsidian'))
    assert.match(read(root, 'wiki/index.md'), new RegExp(`created: ${TODAY}`))
    assert.ok(!exists(root, 'wiki/concepts'), 'the template wiki pages are not copied')
  })

  test('commits the baseline', () => {
    assert.equal(result.git.committed, true)
    const log = spawnSync('git', ['log', '--oneline'], { cwd: root, encoding: 'utf8', env })
    assert.match(log.stdout, /Baseline from frankenrepo/)
    const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', env })
    assert.equal(status.stdout.trim(), '', 'nothing left uncommitted')
  })

  test('passes its own verify', () => {
    const verify = own(root, ['verify', '--json'], env)
    assert.equal(verify.status, 0, `${verify.stdout}${verify.stderr}`)
  })

  test('passes its own check after the baseline commit', () => {
    const check = own(root, ['check', '--json'], env)
    assert.equal(check.status, 0, `${check.stdout}${check.stderr}`)
  })

  // The new project's whole suite, run once. The nested run sets NESTED_RUN, so its own copy of this test skips
  // and does not start a third run. NODE_TEST_CONTEXT is dropped so the nested runner reports to its own stdout.
  // The exit status is the verdict: the reporter's text differs between Node lines (Node 20 prints TAP when
  // its output is piped), so the failing lines are only quoted, in either format, to say what failed.
  test('passes its own npm test', { skip: process.env[NESTED_RUN] ? 'already inside a new project\'s npm test' : false, timeout: NESTED_TEST_TIMEOUT_MS }, () => {
    const { NODE_TEST_CONTEXT: _parent, ...clean } = env
    const run = spawnSync('npm', ['test'], { cwd: root, encoding: 'utf8', env: { ...clean, [NESTED_RUN]: '1' }, timeout: NESTED_TEST_TIMEOUT_MS })
    // A run stopped by the timeout says so; otherwise the lines of the failing tests are quoted (✖ in the spec
    // reporter, "not ok" in TAP), never a passing line that merely holds the word "fail".
    if (run.error?.code === 'ETIMEDOUT' || run.signal) assert.fail(`the new project's npm test did not finish within ${NESTED_TEST_TIMEOUT_MS / MS_PER_MINUTE} minutes (${run.error?.code ?? run.signal}). The machine may be overloaded: run it alone with node --test tools/franken/test/init.test.mjs.`)
    assert.equal(run.status, 0, `${String(run.stdout).split('\n').filter((line) => /^\s*(✖|not ok\b)|^ℹ fail/.test(line)).join('\n')}\n${run.stderr ?? run.error?.message ?? ''}`)
  })

  test('lists the next steps, starting with the folder and a signer', () => {
    const steps = nextSteps(result, { cwd: path.dirname(root) })
    assert.equal(steps[0], 'cd project')
    assert.ok(steps.some((step) => step.startsWith('./franken signer add --from-git')))
    assert.ok(steps.includes('./franken status'))
    // clean-clone 2 (ci-policy): after the CODEOWNERS step comes applying the ruleset.
    assert.ok(steps.includes('Once the project is on GitHub, apply the ruleset: tools/github/apply-ruleset.sh --apply'))
  })
})

describe('tiers', () => {
  const taxonomy = loadTaxonomy(REPO)
  const tierFor = (type, answers = [], asked) => chooseTier(taxonomy, type, classify(taxonomy, type, answers), asked).tier

  test('each type starts at its own tier', () => {
    assert.equal(tierFor('home-automation'), 'T0')
    assert.equal(tierFor('brand-and-content'), 'T1')
    assert.equal(tierFor('client-product'), 'T2')
    assert.equal(tierFor('gxp-system'), 'T3')
  })

  test('an answer can only raise the tier', () => {
    assert.equal(tierFor('home-automation', ['regime=gxp']), 'T3')
    assert.equal(tierFor('home-automation', ['data=personal']), 'T2')
    assert.equal(tierFor('client-product', ['impact=inconvenience']), 'T2')
  })

  test('--tier may ask for more rigor, never less', () => {
    assert.equal(tierFor('home-automation', [], 'T2'), 'T2')
    assert.throws(() => tierFor('gxp-system', [], 'T1'), { code: 'tier-too-low' })
    assert.throws(() => tierFor('home-automation', [], 'T9'), { code: 'unknown-tier' })
  })

  test('unknown types and answers are refused with the valid options', () => {
    assert.throws(() => classify(taxonomy, 'spaceship'), /Types: .*home-automation/)
    assert.throws(() => classify(taxonomy, 'home-automation', ['color=blue']), /Dimensions:/)
    assert.throws(() => classify(taxonomy, 'home-automation', ['regime=mars']), /Options:/)
    assert.throws(() => classify(taxonomy, 'home-automation', ['regime']), /dimension=value/)
  })

  test('a GxP project is made at T3 and passes its own verify', () => {
    const env = gitEnv()
    const { result } = make({ name: 'batch-review', type: 'gxp-system', git: false, env })
    assert.equal(result.tier, 'T3')
    assert.equal(JSON.parse(read(result.root, 'qms/project.json')).tier, 'T3')
    assert.ok(nextSteps(result).some((step) => step.includes('--role quality')))
    assert.ok(nextSteps(result).includes('./franken signer add --from-git --role owner --ssh-key <path to .pub>'), 'at T3 the owner is registered with a key')
    assert.ok(!nextSteps(result).some((step) => step.includes('qms/signers.json')), 'no step says to edit qms/signers.json by hand')
    const verify = own(result.root, ['verify', '--json'], env)
    assert.equal(verify.status, 0, `${verify.stdout}${verify.stderr}`)
  })

  // A public key file is all init reads, so the test writes one instead of needing ssh-keygen.
  const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZha2VLZXlGb3JUZXN0c09ubHkAAAAAAAAAAAAAAAAA rosa@example.test'
  const keyFile = (content = `${PUBLIC_KEY}\n`) => {
    const file = path.join(tempDir('franken-key-'), 'id_ed25519.pub')
    fs.writeFileSync(file, content)
    return file
  }

  test('at T3 --owner-from-git without --ssh-key is refused before anything is written', () => {
    const target = path.join(tempDir(), 'gx')
    assert.throws(() => initProject({ target, name: 'gx', type: 'gxp-system', ownerFromGit: true, git: false, vault: 'scaffold', env: gitEnv(), now: NOW }), /needs one from the start.*--ssh-key/)
    assert.ok(!fs.existsSync(target))
  })

  test('at T3 --ssh-key gives the owner a key, read relative to where init runs', () => {
    const file = keyFile()
    const env = gitEnv()
    const parent = tempDir()
    const out = initCommand.run({ env: { ...env, FRANKEN_ACTOR: '' }, tty: true, cwd: path.dirname(file), now: () => NOW }, { opts: { name: 'gx', type: 'gxp-system', owner_from_git: true, ssh_key: path.basename(file), git: false, vault: 'scaffold' }, positionals: [path.join(parent, 'gx')] })
    const signers = JSON.parse(read(out.data.root, 'qms/signers.json')).signers
    assert.deepEqual(signers.map(({ id, roles, ssh_public_key }) => ({ id, roles, ssh_public_key })), [{ id: 'rosa-llanos', roles: ['owner'], ssh_public_key: PUBLIC_KEY }])
    assert.ok(out.text.some((line) => line.includes('rosa-llanos (owner, with SSH key)')))
    assert.ok(!out.data.next.some((step) => step.includes('qms/signers.json') || step.includes('--role owner')))
    const verify = own(out.data.root, ['verify', '--json'], env)
    assert.equal(verify.status, 0, `${verify.stdout}${verify.stderr}`)
  })

  test('--owner-from-git decides who signs, so it needs a terminal and refuses a process that says it is an agent', () => {
    const file = keyFile()
    const env = { ...gitEnv(), FRANKEN_ACTOR: '' }
    const opts = { name: 'gx', type: 'gxp-system', owner_from_git: true, ssh_key: file, git: false, vault: 'scaffold' }
    const target = path.join(tempDir(), 'gx')
    assert.throws(() => initCommand.run({ env, tty: false, cwd: tempDir(), now: () => NOW }, { opts, positionals: [target] }), /Only a human at an interactive terminal registers the owner/)
    assert.throws(() => initCommand.run({ env: { ...env, FRANKEN_ACTOR: 'agent:chief-of-staff' }, tty: true, cwd: tempDir(), now: () => NOW }, { opts, positionals: [target] }), /acts as agent:chief-of-staff/)
    assert.throws(() => initCommand.run({ env, tty: true, cwd: tempDir(), now: () => NOW }, { opts: { ...opts, actor: 'agent:implementer' }, positionals: [target] }), /acts as agent:implementer/)
    assert.ok(!fs.existsSync(target), 'nothing is written')
  })

  test('--ssh-key needs --owner-from-git, an existing file and a public key', () => {
    const base = { name: 'gx', type: 'gxp-system', git: false, vault: 'scaffold', env: gitEnv(), now: NOW }
    assert.throws(() => initProject({ ...base, target: path.join(tempDir(), 'a'), sshKey: keyFile() }), /use it with --owner-from-git/)
    assert.throws(() => initProject({ ...base, target: path.join(tempDir(), 'b'), ownerFromGit: true, sshKey: '/nonexistent/id.pub' }), { code: 'missing-file' })
    assert.throws(() => initProject({ ...base, target: path.join(tempDir(), 'c'), ownerFromGit: true, sshKey: keyFile('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n') }), /private key/)
    assert.throws(() => initProject({ ...base, target: path.join(tempDir(), 'd'), ownerFromGit: true, sshKey: keyFile('not a key at all\n') }), /is not an SSH public key/)
  })

  test('answers go into the classification', () => {
    const { result } = make({ name: 'portal', type: 'internal-tool', answers: ['data=personal', 'regime=contract', 'regime=iso-9001'], git: false })
    const project = JSON.parse(read(result.root, 'qms/project.json'))
    assert.equal(project.tier, 'T2')
    assert.equal(project.classification.data, 'personal')
    assert.deepEqual(project.classification.regime, ['contract', 'iso-9001'])
  })
})

describe('refusals', () => {
  test('a non-empty folder is refused and left as it was', () => {
    const target = tempDir()
    fs.writeFileSync(path.join(target, 'notes.txt'), 'mine\n')
    assert.throws(() => initProject({ target, name: 'x', type: 'home-automation', vault: 'scaffold', git: false }), { code: 'not-empty' })
    assert.deepEqual(fs.readdirSync(target), ['notes.txt'])
  })

  test('a folder inside the template, or the template itself, is refused', () => {
    assert.throws(() => initProject({ target: path.join(REPO, 'tmp-project'), name: 'x', type: 'home-automation', vault: 'scaffold', git: false }), { code: 'inside-template' })
    assert.throws(() => initProject({ target: path.dirname(REPO), name: 'x', type: 'home-automation', vault: 'scaffold', git: false }), { code: 'inside-template' })
    assert.ok(!fs.existsSync(path.join(REPO, 'tmp-project')))
  })

  test('a bad name, type, handle or tier is refused before anything is written', () => {
    const target = path.join(tempDir(), 'never')
    const base = { target, name: 'ok', type: 'home-automation', vault: 'scaffold', git: false }
    assert.throws(() => initProject({ ...base, name: 'Bad Name' }), /must be lowercase/)
    assert.throws(() => initProject({ ...base, type: 'spaceship' }), /Unknown project type/)
    assert.throws(() => initProject({ ...base, github: 'not a handle!' }), /not a GitHub handle/)
    assert.throws(() => initProject({ ...base, type: 'gxp-system', tier: 'T0' }), { code: 'tier-too-low' })
    assert.throws(() => initProject({ ...base, commit: true }), /--commit needs git/)
    assert.throws(() => initProject({ ...base, vault: 'somewhere' }), /--vault takes/)
    assert.ok(!fs.existsSync(target))
  })

  test('the command wants exactly one folder', () => {
    const ctx = { cwd: os.tmpdir(), env: process.env, now: () => NOW }
    assert.throws(() => initCommand.run(ctx, { opts: { name: 'x', type: 'home-automation' }, positionals: [] }), /exactly one folder/)
  })
})

describe('owner, GitHub handle and what is never copied', () => {
  // A small template of our own, so the test controls what is in it.
  function fakeTemplate() {
    const template = tempDir('franken-template-')
    const put = (file, content) => {
      fs.mkdirSync(path.dirname(path.join(template, file)), { recursive: true })
      fs.writeFileSync(path.join(template, file), content)
    }
    for (const file of ['qms/taxonomy.json', 'qms/project.json', 'package.json', 'franken']) put(file, read(REPO, file))
    put('.github/CODEOWNERS', `* ${CODEOWNERS_PLACEHOLDER}\n/qms/ ${CODEOWNERS_PLACEHOLDER}\n`)
    put('qms/change-control/CR-0001.jsonl', '{}\n')
    put('qms/human-record/HR-0001.jsonl', '{}\n')
    put('qms/telemetry/usage-2026-01.jsonl', '{}\n')
    put('qms/dashboard/index.html', '<html></html>\n')
    put('.claude/settings.local.json', '{}\n')
    put('.claude/settings.json', '{}\n')
    put('code/node_modules/dep/index.js', '\n')
    put('code/.DS_Store', '\n')
    put('code/src/app.js', 'export {}\n')
    put('tools/franken/.franken/raw.jsonl', '\n')
    put('wiki/concepts/secret.md', 'template-only page\n')
    return template
  }

  test('--owner-from-git registers the git identity as the owner, with the GitHub handle', () => {
    const template = fakeTemplate()
    const { result } = make({ template, ownerFromGit: true, github: '@rosa-ll', git: false })
    const signers = JSON.parse(read(result.root, 'qms/signers.json')).signers
    assert.deepEqual(signers.map(({ id, name, email, roles, github }) => ({ id, name, email, roles, github })), [{ id: 'rosa-llanos', name: 'Rosa Llanos', email: 'rosa@example.test', roles: ['owner'], github: 'rosa-ll' }])
    assert.deepEqual(JSON.parse(read(result.root, 'qms/project.json')).owners, ['rosa-llanos'])
    assert.equal(read(result.root, '.github/CODEOWNERS'), '* @rosa-ll\n/qms/ @rosa-ll\n')
    assert.deepEqual(result.placeholders, [])
    assert.ok(!nextSteps(result).some((step) => step.includes('signer add --from-git') || step.includes(CODEOWNERS_PLACEHOLDER)))
  })

  test('without --github the next steps say which file still holds the placeholder', () => {
    const { result } = make({ template: fakeTemplate(), git: false })
    assert.deepEqual(result.placeholders, ['.github/CODEOWNERS'])
    assert.ok(nextSteps(result).some((step) => step.includes(CODEOWNERS_PLACEHOLDER) && step.includes('.github/CODEOWNERS')))
  })

  test('--owner-from-git without a git identity is refused', () => {
    const empty = path.join(tempDir('franken-nogit-'), 'empty.gitconfig')
    fs.writeFileSync(empty, '')
    const env = { ...process.env, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1' }
    assert.throws(() => make({ env, ownerFromGit: true, git: false }), /needs git config user.name/)
  })

  test('records, local state, dependencies and the template wiki are never copied', () => {
    const { result } = make({ template: fakeTemplate(), git: false })
    const root = result.root
    for (const gone of ['qms/change-control/CR-0001.jsonl', 'qms/human-record/HR-0001.jsonl', 'qms/telemetry/usage-2026-01.jsonl', 'qms/dashboard', '.claude/settings.local.json', 'code/node_modules', 'code/.DS_Store', 'tools/franken/.franken', 'wiki/concepts']) {
      assert.ok(!exists(root, gone), `${gone} must not be copied`)
    }
    assert.ok(exists(root, 'code/src/app.js'))
    assert.ok(exists(root, '.claude/settings.json'))
    assert.ok(result.missing.includes('CLAUDE.md'), 'paths the template lacks are reported')
  })
})

describe('the plugin vault', () => {
  const core = findPluginCore({ ...process.env, CLAUDE_OBSIDIAN_CORE: '' })
  const python = !spawnSync('python3', ['--version']).error
  test('is made by the claude-obsidian plugin when it is installed', { skip: !core || !python ? 'claude-obsidian plugin or python3 not installed' : false }, () => {
    const { result } = make({ vault: 'plugin', git: false, env: { ...process.env, CLAUDE_OBSIDIAN_CORE: core } })
    assert.equal(result.vault, 'plugin')
    for (const file of ['.obsidian/app.json', '.claude-obsidian.json', 'wiki/index.md']) assert.ok(exists(result.root, file), `${file} is missing`)
    // The plugin writes its own .gitignore first; the template's, which contains it, wins.
    assert.equal(read(result.root, '.gitignore'), read(REPO, '.gitignore'))
  })

  test('a missing plugin is an error only when the plugin was asked for', () => {
    const env = { ...gitEnv(), CLAUDE_OBSIDIAN_CORE: path.join(os.tmpdir(), 'no-such-core.py') }
    assert.throws(() => make({ vault: 'plugin', git: false, env }), /not installed/)
    assert.equal(make({ vault: 'auto', git: false, env }).result.vault, 'scaffold')
  })
})

describe('the README template', () => {
  test('fills every placeholder and refuses one it does not know', () => {
    assert.equal(renderReadme({ title: 'X' }, '# {{title}}'), '# X')
    assert.throws(() => renderReadme({}, '# {{nope}}'), /does not fill/)
  })

  test('names the first steps: register a signer, commit the baseline, and the product code tests', () => {
    const template = read(REPO, 'tools/franken/scaffold/README.project.md')
    const start = template.slice(template.indexOf('## Start'), template.indexOf('## Layout'))
    assert.ok(start.includes('./franken signer add --from-git --role owner'), 'Start registers a signer')
    assert.ok(start.includes('--ssh-key'), 'Start says T3 needs a key')
    assert.match(start, /git add -A && git commit/, 'Start commits the baseline')
    assert.ok(start.indexOf('signer add') < start.indexOf('git commit'), 'the signer comes before the baseline')
    const scripts = JSON.parse(read(REPO, 'package.json')).scripts
    assert.ok(scripts['test:code'], 'package.json has a test:code script')
    assert.ok(template.includes('npm run test:code'), 'Checks names the product code tests')
  })
})
