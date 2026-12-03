// Fix round 2026-12-02, clean clone: a suite that passes on every Node line and whatever the shell holds, a new
// project whose own tests survive its own org and workflows, init on main with the signers the tier needs in
// the baseline, a CLAUDE.md that names the new project, a demo that passes check, and a scaffold README that
// says where CI takes its policy from.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, describe, test } from 'node:test'
import { checkAll } from '../lib/check.mjs'
import { loadTaxonomy, tierOf } from '../lib/config.mjs'
import { demoContext, generateDemo } from '../lib/demo.mjs'
import { DEFAULT_BRANCH, initProject, signerGap } from '../lib/init.mjs'
import { readStream } from '../lib/ledger.mjs'
import { FRANKEN_VARIABLES, REPO, cli, hermeticEnv, makeProject, templateOnly } from './helpers.mjs'

const NOW = new Date('2026-12-02T10:00:00.000Z')
const PUBLIC_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZha2VLZXlGb3JUZXN0c09ubHkAAAAAAAAAAAAAAAAA rosa@example.test'
const temps = []
const tempDir = (prefix = 'franken-fix-clean-') => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  temps.push(dir)
  return dir
}
after(() => {
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true })
})

// Git with a test identity and a default branch other than main, so init has to choose main itself.
function gitEnv(defaultBranch = 'master') {
  const config = path.join(tempDir('franken-fix-gitconfig-'), '.gitconfig')
  fs.writeFileSync(config, `[user]\n\tname = Rosa Llanos\n\temail = rosa@example.test\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = ${defaultBranch}\n`)
  return { ...hermeticEnv(), GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', CLAUDE_OBSIDIAN_CORE: '' }
}

const keyFile = () => {
  const file = path.join(tempDir('franken-fix-key-'), 'id_ed25519.pub')
  fs.writeFileSync(file, `${PUBLIC_KEY}\n`)
  return file
}

const make = (options) => initProject({ target: path.join(tempDir(), options.name ?? 'proj'), name: 'proj', vault: 'scaffold', env: gitEnv(), now: NOW, ...options })

describe('the suite is hermetic and reporter-proof (B3, open minor: not hermetic)', () => {
  test('cli() and makeProject pass on no FRANKEN_* variable of the shell that runs the tests', (t) => {
    const saved = Object.fromEntries(FRANKEN_VARIABLES.map((name) => [name, process.env[name]]))
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    })
    const project = makeProject({ tier: 'T0' })
    t.after(project.cleanup)
    Object.assign(process.env, { FRANKEN_ACTOR: 'agent:leaked', FRANKEN_MODEL: 'leaked-model', FRANKEN_NOW: '2001-01-01T00:00:00.000Z', FRANKEN_ROOT: os.tmpdir() })
    const inProcess = makeProject({ tier: 'T0' })
    t.after(inProcess.cleanup)
    for (const name of FRANKEN_VARIABLES) {
      assert.ok(!(name in hermeticEnv()), `${name} is dropped`)
      assert.ok(!(name in inProcess.base.env), `${name} does not reach the engine run in-process`)
    }
    const run = cli(project, ['open', '--title', 'Nobody said who', '--reason', 'No actor was given.'], { actor: null })
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}`)
    const [opened] = readStream(project.root, 'CR-0001')
    assert.equal(opened.actor.id, 'unattributed', 'FRANKEN_ACTOR of the shell did not reach the CLI')
    assert.notEqual(opened.clock, 'simulated', 'FRANKEN_NOW of the shell did not reach the CLI')
  })

  test('npm test names its reporter, so its output is the same on Node 20 and Node 26', () => {
    const script = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).scripts.test
    assert.match(script, /--test-reporter=spec\b/)
  })

  test('the nested npm test of a new project is judged by its exit status, not by the reporter\'s words', () => {
    const source = fs.readFileSync(path.join(REPO, 'tools/franken/test/init.test.mjs'), 'utf8')
    const nested = source.slice(source.indexOf("test('passes its own npm test'"), source.indexOf("test('lists the next steps"))
    assert.match(nested, /assert\.equal\(run\.status, 0/)
    assert.doesNotMatch(nested, /assert\.match\(run\.stdout/)
  })
})

describe('a new project changes its own org and workflows and still passes its own tests (M8)', () => {
  test('agents new, workflows new, a removed agent and both builds, then the agents and workflows tests pass there', templateOnly('this makes a project from the template and runs its tests'), () => {
    const result = make({ name: 'home', type: 'governance-template', git: false })
    const env = { ...hermeticEnv(), FRANKEN_ROOT: result.root, FRANKEN_ACTOR: 'agent:chief-of-staff' }
    delete env.NODE_TEST_CONTEXT
    const own = (...args) => {
      const run = spawnSync(process.execPath, [path.join(result.root, 'tools/franken/cli.mjs'), ...args], { cwd: result.root, env, encoding: 'utf8' })
      assert.equal(run.status, 0, `${args.join(' ')}: ${run.stdout}${run.stderr}`)
    }
    own('agents', 'new', '--id', 'lights-tech', '--name', 'Lights Tech', '--department', 'engineering', '--role', 'specialist', '--reports-to', 'eng-director')
    own('workflows', 'new', '--name', 'porch-check', '--title', 'Check the porch')
    fs.rmSync(path.join(result.root, 'org/agents/video-producer.json'))
    own('agents', 'build')
    own('workflows', 'build')
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'tools/franken/test/agents.test.mjs', 'tools/franken/test/workflows.test.mjs'], { cwd: result.root, env: hermeticEnv(env), encoding: 'utf8' })
    assert.equal(run.status, 0, run.stdout.split('\n').filter((line) => /✖|not ok/.test(line)).join('\n'))
    assert.match(run.stdout, /ℹ skipped [1-9]/, 'the tests of the template\'s own org and workflows skip themselves')
  })
})

describe('init starts on main (references#8, qms-docs#10, clean-clone#5)', () => {
  test('the new repository is on main even where git defaults to another branch', () => {
    const env = gitEnv('master')
    const result = make({ type: 'home-automation', commit: true, env })
    assert.equal(DEFAULT_BRANCH, 'main')
    assert.equal(result.git.branch, 'main')
    const head = spawnSync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: result.root, env, encoding: 'utf8' })
    assert.equal(head.stdout.trim(), 'main')
    const branches = spawnSync('git', ['branch', '--list'], { cwd: result.root, env, encoding: 'utf8' })
    assert.equal(branches.stdout.trim(), '* main', 'no master branch')
  })
})

describe('init --commit puts the signers the tier needs into the baseline (C7, clean-clone#3, requirements#5)', () => {
  const taxonomy = loadTaxonomy(REPO)
  const tier = (id) => tierOf(taxonomy, id)
  const owner = { id: 'rosa', roles: ['owner'], status: 'active', ssh_public_key: PUBLIC_KEY }
  const quality = { id: 'luis', roles: ['quality'], status: 'active', ssh_public_key: PUBLIC_KEY }

  test('signerGap reads the tier\'s approval gates the way the gates count signatures', () => {
    assert.equal(signerGap(tier('T0'), []), null, 'T0 needs no approval')
    assert.match(signerGap(tier('T1'), []), /a signer as owner/)
    assert.equal(signerGap(tier('T2'), [{ ...owner, ssh_public_key: undefined }]), null, 'typed signatures need no key')
    assert.match(signerGap(tier('T2'), [{ ...owner, status: 'inactive' }]), /a signer as owner/)
    assert.equal(signerGap(tier('T3'), [owner, quality]), null)
    assert.match(signerGap(tier('T3'), [owner]), /2 different people, as owner and as quality/)
    assert.match(signerGap(tier('T3'), [{ ...owner, roles: ['owner', 'quality'] }]), /2 different people/, 'one person cannot fill both roles')
    assert.match(signerGap(tier('T3'), [owner, { ...quality, ssh_public_key: undefined }]), /SSH key/)
  })

  test('at T1 and T2 a baseline with no signer is refused before anything is written, naming --owner-from-git', () => {
    for (const type of ['brand-and-content', 'client-product']) {
      const target = path.join(tempDir(), 'p')
      assert.throws(() => initProject({ target, name: 'p', type, commit: true, vault: 'scaffold', env: gitEnv(), now: NOW }), (error) => error.code === 'signers-cannot-approve' && /--owner-from-git/.test(error.message) && /baseline commit/.test(error.message))
      assert.ok(!fs.existsSync(target), `${type}: nothing is written`)
    }
  })

  test('at T2 the owner from git meets the gate, so the baseline is committed', () => {
    const result = make({ type: 'client-product', ownerFromGit: true, commit: true })
    assert.equal(result.git.committed, true)
  })

  test('at T3 the owner alone is refused, and the message says to register the quality signer before the commit', () => {
    const target = path.join(tempDir(), 'gx')
    assert.throws(() => initProject({ target, name: 'gx', type: 'gxp-system', ownerFromGit: true, sshKey: keyFile(), commit: true, vault: 'scaffold', env: gitEnv(), now: NOW }), (error) => error.code === 'signers-cannot-approve' && /as quality/.test(error.message) && /Leave out --commit/.test(error.message))
    assert.ok(!fs.existsSync(target))
  })

  test('without --commit nothing is refused: the signers are registered before the baseline', () => {
    const result = make({ type: 'gxp-system', git: true })
    assert.equal(result.git.initialized, true)
    assert.equal(result.git.committed, false)
  })
})

describe('the files a new project gets name the new project (clean-clone#8, #7, ci-policy#7, qms-docs#9, #14)', () => {
  test('CLAUDE.md has the project\'s title and its README row, and is otherwise the template\'s', () => {
    const result = make({ type: 'home-automation', title: 'Porch lights', git: false })
    const copied = fs.readFileSync(path.join(result.root, 'CLAUDE.md'), 'utf8').split('\n')
    const template = fs.readFileSync(path.join(REPO, 'CLAUDE.md'), 'utf8').split('\n')
    assert.equal(copied[0], '# Porch lights')
    const row = copied.find((line) => line.startsWith('| `README.md` |'))
    assert.match(row, /What this project is/)
    assert.doesNotMatch(copied.join('\n'), /making a new project from it/)
    // In a project made with init, the template's own CLAUDE.md already has its project's row, so compare as a set.
    assert.equal(copied.length, template.length)
    const differing = copied.filter((line, index) => line !== template[index])
    assert.ok(differing.every((line) => line === copied[0] || line === row), `only the heading and the README row change: ${differing.join(' | ')}`)
  })

  test('the README says what check does before the baseline, which signers the tier needs, and that CI takes its policy from the base', () => {
    const readmeOf = (result) => fs.readFileSync(path.join(result.root, 'README.md'), 'utf8').replace(/\s+/g, ' ')
    const checkOf = (result) => JSON.parse(spawnSync(process.execPath, [path.join(result.root, 'tools/franken/cli.mjs'), 'check', '--json'], { cwd: result.root, env: { ...hermeticEnv(), FRANKEN_ROOT: result.root }, encoding: 'utf8' }).stdout)
    // T0: the missing baseline is a warning and check passes, as the README says.
    const home = make({ name: 'home', type: 'home-automation', git: true })
    assert.match(readmeOf(home), /Until the baseline exists, `\.\/franken check` only warns/)
    assert.doesNotMatch(readmeOf(home), /fails until the commit exists/)
    assert.equal(checkOf(home).ok, true)
    // T3: it is an error and check fails, as the README says.
    const gxp = make({ name: 'gxp', type: 'gxp-system', git: true })
    const readme = readmeOf(gxp)
    assert.match(readme, /Until the baseline exists, `\.\/franken check` fails/)
    const checked = checkOf(gxp)
    assert.equal(checked.ok, false)
    assert.deepEqual(checked.problems.filter((problem) => problem.level === 'error').map((problem) => problem.code), ['no-baseline'], 'the README names only commands and options that exist (docs-commands)')
    assert.match(readme, /2 different people approve a change, one as owner and one as quality, each with an SSH key/)
    assert.match(readme, /Every signer the tier needs goes into the baseline commit/)
    assert.match(readme, /The repository admin commits the missing signers to `qms\/signers\.json`.*?directly on the default branch, once, past the ruleset/)
    assert.match(readme, /The gate takes its policy from the base branch/)
    assert.match(readme, /runs the engine from the base branch/)
  })
})

describe('the demo passes check (clean-clone#6)', () => {
  test('its agents and workflows are compiled, its hooks are in place, and check finds no error', async () => {
    const demo = generateDemo({ out: path.join(tempDir(), 'demo'), env: hermeticEnv() })
    assert.deepEqual(demo.problems, [])
    assert.ok(demo.built.agents > 0 && demo.built.workflows > 0)
    const result = await checkAll(demoContext(demo.root, demo.now, hermeticEnv()))
    assert.deepEqual(result.problems.filter((problem) => problem.level === 'error'), [])
  })
})
