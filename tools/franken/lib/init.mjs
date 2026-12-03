// Init: make a new project from this template. The new project gets the engine, the QMS content, the org,
// the workflows, the Claude Code and GitHub setup and the sample code, plus a fresh project.json, empty record
// folders and a fresh wiki vault. It never gets the template's own records, history or local state.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { SCHEMA_IDS, loadTaxonomy, requiredTier, tierOf, tierRank } from './config.mjs'
import { ID } from './events.mjs'
import { signerGap } from './gates.mjs'
import { DIRS, FILES, RECORD_DIRS, at } from './paths.mjs'
import { publicKeyProblem } from './sign.mjs'
import { textProblem } from './text.mjs'
import { asArray, fail, readJson, slug, toPosix, writeJson } from './util.mjs'
import { ENGINE } from './version.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// The template is the repo this engine lives in: tools/franken/lib -> repo root.
export const TEMPLATE_ROOT = path.resolve(HERE, '../../..')
export const SCAFFOLD_DIR = path.resolve(HERE, '../scaffold')
const README_TEMPLATE = path.join(SCAFFOLD_DIR, 'README.project.md')
const VAULT_SCAFFOLD = path.join(SCAFFOLD_DIR, 'vault')

// What a new project inherits, by path from the template root. Anything not listed is not copied, so the
// template's records, its wiki pages, its signers and its local state can never leak into a new project.
export const BASELINE = {
  files: ['franken', 'CLAUDE.md', '.gitattributes', '.gitignore', 'qms/README.md', FILES.taxonomy, FILES.controls],
  dirs: ['tools', DIRS.org, DIRS.workflows, '.claude', '.github', 'code', DIRS.procedures, DIRS.references],
}
// Never copied, even from inside a baseline folder: version control, dependencies, local and machine state.
const NEVER_NAMES = new Set(['.git', '.franken', '.vault-meta', 'node_modules', '.DS_Store', 'Thumbs.db', '.trash'])
const NEVER_PATHS = new Set([DIRS.changes, DIRS.human, DIRS.telemetry, DIRS.dashboard, '.claude/settings.local.json', '.claude/worktrees'])
export { RECORD_DIRS }
const KEEP_FILE = '.gitkeep'
export const CODEOWNERS_PLACEHOLDER = '@OWNER_HANDLE'
const GITHUB_HANDLE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/ // GitHub's rule: letters, digits and single hyphens, at most 39
const FIRST_STAGE = 'build'
const OWNER_ROLE = 'owner'
const DATE_LENGTH = 10 // YYYY-MM-DD
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g
const PLACEHOLDER = /\{\{([a-z_]+)\}\}/g
const VAULT_MODES = ['auto', 'plugin', 'scaffold']
// The tier whose approvals are signed with SSH keys (qms/taxonomy.json: enforcement.signature_method).
const SSH_METHOD = 'ssh'
const NUMBER_WORDS = ['no', 'one', 'two', 'three', 'four', 'five']
const inWords = (count) => NUMBER_WORDS[count] ?? String(count)
// The branch a new repository starts on. .github/workflows/tests.yml runs on push to main, qms.yml judges pull
// requests into it, and SOP-001 and SOP-002 name origin/main as the base for check --base. `git init -b` exists from git 2.28; older git gets symbolic-ref.
export const DEFAULT_BRANCH = 'main'
// CLAUDE.md is copied from the template; its heading and its README.md row describe the template, so init
// rewrites both for the new project. The row says what the README rendered from README.project.md holds.
const CLAUDE_FILE = 'CLAUDE.md'
const CLAUDE_HEADING = /^# .*$/m
const CLAUDE_README_ROW = /^\| `README\.md` \|[^\n]*\|$/m
const PROJECT_README_ROW = '| `README.md` | What this project is (its type and tier), the first steps, the layout and the checks |'

// The claude-obsidian plugin's core, when it is installed: CLAUDE_OBSIDIAN_CORE, then the newest cached version.
const PLUGIN_CACHE = ['.claude', 'plugins', 'cache', 'agricidaniel-claude-obsidian', 'claude-obsidian']
const PLUGIN_SCRIPT = ['scripts', 'claude-obsidian.py']
const PLUGIN_OPERATION = 'init-frankenrepo'
const PLUGIN_TIMEOUT_MS = 60_000

const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options })
  return { ok: result.status === 0, out: String(result.stdout ?? '').trim(), err: String(result.stderr ?? result.error?.message ?? '').trim(), missing: result.error?.code === 'ENOENT' }
}

const isInside = (child, parent) => {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function existingAncestor(target) {
  let existing = path.resolve(target)
  while (!fs.existsSync(existing)) existing = path.dirname(existing)
  return existing
}

// Resolve symlinks on the part of the path that exists, so /tmp and /private/tmp compare equal on macOS.
function realish(target) {
  const existing = existingAncestor(target)
  return path.join(fs.realpathSync(existing), path.relative(existing, path.resolve(target)))
}

// ---------------------------------------------------------------------------------------------------------
// Classification: the type's defaults plus the answers, then the tier they add up to

// "regime=gxp" answers one classification question. A dimension answered twice holds both values,
// the same way `./franken classify` reads its answers.
export function classify(taxonomy, type, answers = []) {
  const typeDef = taxonomy.project_types?.[type]
  if (!typeDef) fail('usage', `Unknown project type "${type}". Types: ${Object.keys(taxonomy.project_types ?? {}).join(', ')}.`)
  const classification = { ...(typeDef.defaults ?? {}) }
  const answered = new Set()
  for (const answer of asArray(answers)) {
    const index = String(answer).indexOf('=')
    if (index < 1) fail('usage', `--answer takes dimension=value, got "${answer}". Dimensions: ${Object.keys(taxonomy.dimensions ?? {}).join(', ')}.`)
    const dimension = answer.slice(0, index).trim()
    const value = answer.slice(index + 1).trim()
    const values = taxonomy.dimensions?.[dimension]?.values
    if (!values) fail('usage', `Unknown dimension "${dimension}". Dimensions: ${Object.keys(taxonomy.dimensions ?? {}).join(', ')}.`)
    if (!values[value]) fail('usage', `Unknown ${dimension} "${value}". Options: ${Object.keys(values).join(', ')}.`)
    classification[dimension] = answered.has(dimension) ? [...new Set([].concat(classification[dimension], value))] : value
    answered.add(dimension)
  }
  return classification
}

// The tier the classification requires, or a higher one if asked. Never a lower one.
export function chooseTier(taxonomy, type, classification, asked) {
  const needed = requiredTier(taxonomy, type, classification)
  if (!asked) return { tier: needed.tier, needed: needed.tier, reasons: needed.reasons }
  tierOf(taxonomy, asked)
  if (tierRank(asked) < tierRank(needed.tier)) {
    const why = needed.reasons.filter((reason) => reason.tier === needed.tier).map((reason) => reason.source).join(', ')
    fail('tier-too-low', `Tier ${asked} is below ${needed.tier}, which this project's classification requires (${why}). Leave out --tier, or ask for ${needed.tier} or higher.`)
  }
  return { tier: asked, needed: needed.tier, reasons: needed.reasons }
}

// ---------------------------------------------------------------------------------------------------------
// Copying

// Copy one file or folder from the template, keeping the executable bit, so the franken script still runs.
function copyEntry(source, target, relative, copied) {
  const name = path.basename(relative)
  if (NEVER_NAMES.has(name) || NEVER_PATHS.has(relative)) return
  const stat = fs.lstatSync(source)
  if (stat.isSymbolicLink()) return // a link could point outside the template; a baseline has none
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true })
    for (const child of fs.readdirSync(source).sort()) copyEntry(path.join(source, child), path.join(target, child), `${relative}/${child}`, copied)
    return
  }
  if (!stat.isFile()) return
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.copyFileSync(source, target)
  fs.chmodSync(target, stat.mode & 0o777)
  copied.push(relative)
}

// Copy the baseline paths that exist in the template. Returns the files copied and the baseline paths it lacks.
export function copyBaseline(template, target, { files = BASELINE.files, dirs = BASELINE.dirs } = {}) {
  const copied = []
  const missing = []
  for (const relative of [...files, ...dirs]) {
    const source = path.join(template, relative)
    if (!fs.existsSync(source)) {
      missing.push(relative)
      continue
    }
    copyEntry(source, path.join(target, relative), relative, copied)
  }
  return { copied, missing }
}

// ---------------------------------------------------------------------------------------------------------
// The wiki vault

export function findPluginCore(env = process.env) {
  if (env.CLAUDE_OBSIDIAN_CORE) return fs.existsSync(env.CLAUDE_OBSIDIAN_CORE) ? env.CLAUDE_OBSIDIAN_CORE : null
  const cache = path.join(env.HOME ?? os.homedir(), ...PLUGIN_CACHE)
  if (!fs.existsSync(cache)) return null
  const byVersion = (a, b) => b.localeCompare(a, undefined, { numeric: true })
  for (const version of fs.readdirSync(cache).sort(byVersion)) {
    const core = path.join(cache, version, ...PLUGIN_SCRIPT)
    if (fs.existsSync(core)) return core
  }
  return null
}

// The plugin's own init: a dry run that yields the plan's hash, then the same pinned command with --apply.
function pluginVault(core, target, now, env) {
  const pinned = ['init', target, '--operation-id', PLUGIN_OPERATION, '--generated-at', `${now.toISOString().slice(0, 19)}Z`]
  const options = { cwd: os.tmpdir(), timeout: PLUGIN_TIMEOUT_MS, env }
  const plan = run('python3', ['-I', core, ...pinned], options)
  if (!plan.ok) return { ok: false, detail: plan.missing ? 'python3 is not installed' : plan.err || plan.out }
  let hash
  try {
    hash = JSON.parse(plan.out).approved_plan_sha256
  } catch {
    hash = null
  }
  if (!hash) return { ok: false, detail: 'the plugin did not return a plan hash' }
  const applied = run('python3', ['-I', core, ...pinned, '--approved-plan-sha256', hash, '--apply'], options)
  if (!applied.ok) return { ok: false, detail: applied.err || applied.out }
  return { ok: true }
}

// The copy kept in scaffold/vault: "dot-x" becomes ".x", and every date becomes the day the project is made.
export function scaffoldVault(target, today, source = VAULT_SCAFFOLD) {
  const written = []
  const walk = (from, to, relative) => {
    for (const name of fs.readdirSync(from).sort()) {
      if (NEVER_NAMES.has(name)) continue
      const real = name.startsWith('dot-') ? `.${name.slice(4)}` : name
      const source = path.join(from, name)
      const destination = path.join(to, real)
      const rel = relative ? `${relative}/${real}` : real
      if (fs.statSync(source).isDirectory()) {
        fs.mkdirSync(destination, { recursive: true })
        walk(source, destination, rel)
      } else {
        fs.writeFileSync(destination, fs.readFileSync(source, 'utf8').replace(ISO_DATE, today))
        written.push(rel)
      }
    }
  }
  walk(source, target, '')
  return written
}

function makeVault(target, { mode, env, now }) {
  if (!VAULT_MODES.includes(mode)) fail('usage', `--vault takes ${VAULT_MODES.join(', ')}, got "${mode}".`)
  const today = now.toISOString().slice(0, DATE_LENGTH)
  if (mode !== 'scaffold') {
    const core = findPluginCore(env)
    if (core) {
      const result = pluginVault(core, target, now, env)
      if (result.ok) return { source: 'plugin', core, note: null }
      if (mode === 'plugin') fail('vault', `The claude-obsidian plugin could not create the vault: ${result.detail}`)
      scaffoldVault(target, today)
      return { source: 'scaffold', core, note: `The claude-obsidian plugin failed (${result.detail}); used the copy in tools/franken/scaffold/vault/ instead.` }
    }
    if (mode === 'plugin') fail('vault', 'The claude-obsidian plugin is not installed (set CLAUDE_OBSIDIAN_CORE to its scripts/claude-obsidian.py). Leave out --vault to use the built-in copy.')
  }
  scaffoldVault(target, today)
  return { source: 'scaffold', core: null, note: null }
}

// ---------------------------------------------------------------------------------------------------------
// The files a new project gets fresh

export function renderReadme(values, template = fs.readFileSync(README_TEMPLATE, 'utf8')) {
  return template.replace(PLACEHOLDER, (match, key) => {
    if (!(key in values)) fail('scaffold', `${path.relative(TEMPLATE_ROOT, README_TEMPLATE)} uses {{${key}}}, which init does not fill.`)
    return String(values[key])
  })
}

function renamePackage(template, target, { name, title }) {
  const source = path.join(template, 'package.json')
  const pkg = fs.existsSync(source) ? readJson(source) : { private: true, type: 'module' }
  // The new project starts its own version line; scripts and engine requirements carry over unchanged.
  const renamed = { ...pkg, name, version: '0.1.0', description: title }
  writeJson(path.join(target, 'package.json'), renamed)
}

// The template's CLAUDE.md, with the heading and the README.md row of its ownership table made the new project's.
// Returns a note when the copy no longer has the heading or the row, so nothing is rewritten by guesswork.
function adaptClaude(root, title) {
  const file = path.join(root, CLAUDE_FILE)
  if (!fs.existsSync(file)) return null
  const text = fs.readFileSync(file, 'utf8')
  if (!CLAUDE_HEADING.test(text) || !CLAUDE_README_ROW.test(text)) return `${CLAUDE_FILE} has no heading or no README.md row in its table, so it was copied unchanged. Fix its heading and that row by hand.`
  fs.writeFileSync(file, text.replace(CLAUDE_HEADING, `# ${title}`).replace(CLAUDE_README_ROW, PROJECT_README_ROW))
  return null
}

// The files under `dir` that hold `from`. With `to`, each occurrence is replaced first.
function replaceInTree(dir, from, to = null) {
  const found = []
  if (!fs.existsSync(dir)) return found
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...replaceInTree(file, from, to))
    else if (entry.isFile()) {
      const content = fs.readFileSync(file, 'utf8')
      if (content.includes(from)) {
        if (to !== null) fs.writeFileSync(file, content.split(from).join(to))
        found.push(file)
      }
    }
  }
  return found
}

// The owner's SSH public key, read the same way `./franken signer add --ssh-key` reads one.
function readPublicKey(file, cwd, env) {
  const resolved = path.resolve(cwd, String(file).replace(/^~(?=\/)/, env.HOME ?? os.homedir()))
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) fail('missing-file', `No such key file: ${file}. Give the path to your SSH public key, for example ~/.ssh/id_ed25519.pub`)
  const key = fs.readFileSync(resolved, 'utf8').trim()
  const problem = publicKeyProblem(key)
  if (problem) fail('usage', `${file}: ${problem}.`)
  return key
}

function ownerFromGit(cwd, env) {
  const name = run('git', ['config', 'user.name'], { cwd, env }).out
  const email = run('git', ['config', 'user.email'], { cwd, env }).out
  if (!name || !email) fail('usage', '--owner-from-git needs git config user.name and user.email. Set them (git config --global user.name "<full name>"), or leave out --owner-from-git and add a signer later.')
  // The same text check as ./franken signer add (CONTRACT C2): the name is printed in every signing prompt and
  // typed to sign, so a control or bidi character in it would make every signature of the owner fail.
  const problem = textProblem('git user.name', name) ?? textProblem('git user.email', email)
  if (problem) fail('usage', `${problem} Fix it with git config --global user.name "<full name>" (or user.email), then run init again.`)
  return { name, email }
}

// ---------------------------------------------------------------------------------------------------------
// Who must be on file before the baseline commit

// What the tier's approval gates need from the signers, as one sentence. Read from qms/taxonomy.json.
export function signersNeeded(tierDef) {
  const gate = tierDef.gates?.approval
  if (!gate?.required) return 'At this tier no approval signature is required, so a signer is not needed yet.'
  const ssh = tierDef.enforcement?.signature_method === SSH_METHOD
  const key = ssh ? ', each with an SSH key' : ''
  if (gate.distinct && gate.roles.length > 1) return `At this tier ${gate.roles.length} different people approve a change, one as ${gate.roles.join(' and one as ')}${key}.`
  const people = gate.roles.length > 1 ? `signers as ${gate.roles.join(' and as ')}` : `a signer as ${gate.roles[0]}`
  return `At this tier ${people} approve${gate.roles.length > 1 ? '' : 's'} a change${ssh ? ', with an SSH key' : ''}.`
}

// What ./franken check does before the baseline commit, as the README says it. lib/check.mjs reports the missing
// baseline as a warning where the tier's edit guard is off (T0) and as an error everywhere else.
const EDIT_GUARD_OFF = 'off'
export function checkBeforeBaseline(tierDef) {
  return tierDef.enforcement?.edit_guard === EDIT_GUARD_OFF
    ? 'only warns, because at this tier an uncovered file is a warning'
    : 'fails, because every governed file looks changed and no change covers it'
}

// signerGap (can the signers meet the tier's approval gates?) lives in lib/gates.mjs, shared with check --base.
export { signerGap }

// ---------------------------------------------------------------------------------------------------------
// Checks before anything is written

export function checkTarget(target, template = TEMPLATE_ROOT) {
  const resolved = realish(target)
  const templateRoot = fs.realpathSync(template)
  if (isInside(resolved, templateRoot)) fail('inside-template', `${resolved} is inside the template (${templateRoot}). Make the project somewhere else, for example next to it: ../<name>`)
  if (isInside(templateRoot, resolved)) fail('inside-template', `${resolved} holds the template itself. Pick a new, empty folder.`)
  if (fs.existsSync(resolved)) {
    if (!fs.statSync(resolved).isDirectory()) fail('not-empty', `${resolved} is a file. Pick a new or empty folder.`)
    const entries = fs.readdirSync(resolved)
    if (entries.length) fail('not-empty', `${resolved} is not empty (${entries.slice(0, 3).join(', ')}${entries.length > 3 ? ', ...' : ''}). A project is made in a new or empty folder, so nothing in it is overwritten.`)
  }
  return resolved
}

// ---------------------------------------------------------------------------------------------------------
// Init

// A new repository on DEFAULT_BRANCH, whatever init.defaultBranch says. Git before 2.28 has no -b, so then the
// unborn HEAD is pointed at the branch instead, which is the same thing before the first commit.
function initRepository(root, env) {
  const direct = run('git', ['init', '-q', '-b', DEFAULT_BRANCH], { cwd: root, env })
  if (direct.ok || direct.missing) return direct
  const plain = run('git', ['init', '-q'], { cwd: root, env })
  if (!plain.ok) return plain
  return run('git', ['symbolic-ref', 'HEAD', `refs/heads/${DEFAULT_BRANCH}`], { cwd: root, env })
}

export function initProject({ target, name, title, type, description, answers = [], tier: askedTier, ownerFromGit: wantOwner = false, sshKey, github, git = true, commit = false, vault = 'auto', template = TEMPLATE_ROOT, env = process.env, cwd = process.cwd(), now = new Date() }) {
  // Everything that can be refused is refused before the first write.
  if (!target) fail('usage', 'Name the folder for the new project: ./franken init <dir> --name <name> --type <type>')
  if (!name || !new RegExp(ID.slug).test(name)) fail('usage', `--name "${name ?? ''}" must be lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit (try "${slug(name ?? path.basename(target)) || 'my-project'}").`)
  if (!type) fail('usage', '--type is required. See the project types with ./franken classify')
  if (github !== undefined && !GITHUB_HANDLE.test(String(github).replace(/^@/, ''))) fail('usage', `--github "${github}" is not a GitHub handle.`)
  if (commit && !git) fail('usage', '--commit needs git: leave out --no-git.')
  if (sshKey && !wantOwner) fail('usage', '--ssh-key is the owner\'s public key: use it with --owner-from-git. To register someone else, run ./franken signer add in the new project.')
  const root = checkTarget(target, template)
  const taxonomy = loadTaxonomy(template)
  const classification = classify(taxonomy, type, answers)
  const chosen = chooseTier(taxonomy, type, classification, askedTier)
  // Once the baseline is committed, signers.json is a governed file, and at this tier changing it needs an
  // approval signed with the owner's SSH key. An owner with no key could never sign that change, even with
  // ./franken signer key. So the key comes in with the owner.
  if (wantOwner && !sshKey && tierOf(taxonomy, chosen.tier).enforcement?.signature_method === SSH_METHOD) {
    fail('usage', `Tier ${chosen.tier} approvals are signed with SSH keys, so the owner needs one from the start. Add --ssh-key <path to your .pub>, or leave out --owner-from-git and register yourself in the new project before the baseline commit: ./franken signer add --from-git --role owner --ssh-key <path to .pub>`)
  }
  const owner = wantOwner ? { ...ownerFromGit(existingAncestor(root), env), ...(sshKey ? { key: readPublicKey(sshKey, cwd, env) } : {}) } : null
  const handle = github === undefined ? null : String(github).replace(/^@/, '')
  const today = now.toISOString().slice(0, DATE_LENGTH)
  const signer = owner && { id: slug(owner.name), name: owner.name, email: owner.email, roles: [OWNER_ROLE], status: 'active', ...(owner.key ? { ssh_public_key: owner.key } : {}), ...(handle ? { github: handle } : {}), added: today }
  // After the baseline commit qms/signers.json is governed, and check --base judges a pull request by the
  // signers on the base branch. A baseline committed without the signers the tier needs leaves no signature
  // that counts, so the change that adds them can never pass. Refuse that commit before anything is written.
  const tierDef = tierOf(taxonomy, chosen.tier)
  const gap = commit ? signerGap(tierDef, signer ? [signer] : []) : null
  if (gap) {
    const onlyOwner = (tierDef.gates.approval?.roles ?? []).every((role) => role === OWNER_ROLE) && !(tierDef.gates.requirements_approval?.roles ?? []).some((role) => role !== OWNER_ROLE)
    const ssh = tierDef.enforcement?.signature_method === SSH_METHOD
    const key = ssh ? ' --ssh-key <path to .pub>' : ''
    const fix = onlyOwner && !signer
      ? `Run init again with --owner-from-git${key} to register yourself as the owner, or leave out --commit, register the signers in the new project (./franken signer add --from-git --role owner${key}), then commit the baseline.`
      : `Leave out --commit, register the signers in the new project (./franken signer add --from-git --role owner${key}, and for each other role ./franken signer add --name "<full name>" --email <git email> --role <role>${key}), then commit the baseline.`
    fail('signers-cannot-approve', `Not committing the baseline: at tier ${chosen.tier} ${gap}, and the signers on file (${signer ? `${signer.id} as ${OWNER_ROLE}` : 'none'}) cannot give that. After the baseline commit, qms/signers.json changes only through an approved change, so the signers the tier needs go into the baseline commit. ${fix}`)
  }
  const governed = readJson(at(template, FILES.project)).governed ?? []

  const createdDir = !fs.existsSync(root)
  fs.mkdirSync(root, { recursive: true })
  const notes = []
  let copied
  let vaultResult
  try {
    // The vault first: the plugin creates files only where none exist yet. The template's own .gitignore
    // then replaces the plugin's, which it already contains.
    vaultResult = makeVault(root, { mode: vault, env, now })
    if (vaultResult.note) notes.push(vaultResult.note)
    copied = copyBaseline(template, root)
    if (copied.missing.length) notes.push(`Not in the template, so not in the new project: ${copied.missing.join(', ')}.`)
    renamePackage(template, root, { name, title: title ?? name })
    const claudeNote = adaptClaude(root, title ?? name)
    if (claudeNote) notes.push(claudeNote)
    for (const dir of RECORD_DIRS) {
      fs.mkdirSync(at(root, dir), { recursive: true })
      fs.writeFileSync(at(root, dir, KEEP_FILE), '')
    }
    writeJson(at(root, FILES.signers), { schema: SCHEMA_IDS.signers, signers: signer ? [signer] : [] })
    const project = {
      schema: SCHEMA_IDS.project,
      name,
      title: title ?? name,
      ...(description ? { description } : {}),
      type,
      tier: chosen.tier,
      classification,
      stage: FIRST_STAGE,
      owners: signer ? [signer.id] : [],
      governed,
      demo: false,
      template: { name: ENGINE.name, version: ENGINE.version },
    }
    writeJson(at(root, FILES.project), project)
    fs.writeFileSync(
      at(root, 'README.md'),
      renderReadme({ name, title: project.title, type, type_label: taxonomy.project_types[type].label, tier: chosen.tier, tier_name: tierDef.name, tier_summary: tierDef.summary, signers_needed: signersNeeded(tierDef), check_before_baseline: checkBeforeBaseline(tierDef), template: ENGINE.name, template_version: ENGINE.version, date: today }),
    )
    if (handle) {
      const replaced = replaceInTree(at(root, '.github'), CODEOWNERS_PLACEHOLDER, `@${handle}`)
      if (!replaced.length) notes.push(`No ${CODEOWNERS_PLACEHOLDER} found under .github/, so --github changed nothing.`)
    }
  } catch (error) {
    // Leave the folder as it was found: removed if init made it, empty if it was already there.
    if (createdDir) fs.rmSync(root, { recursive: true, force: true })
    else for (const entry of fs.readdirSync(root)) fs.rmSync(path.join(root, entry), { recursive: true, force: true })
    throw error
  }

  const gitResult = { initialized: false, committed: false, branch: null, error: null }
  if (git) {
    const initialized = initRepository(root, env)
    if (!initialized.ok) gitResult.error = initialized.missing ? 'git is not installed' : `git init failed: ${initialized.err}`
    else {
      gitResult.initialized = true
      gitResult.branch = DEFAULT_BRANCH
    }
    if (gitResult.initialized && commit) {
      const added = run('git', ['add', '-A'], { cwd: root, env })
      const message = `Baseline from ${ENGINE.name} ${ENGINE.version}`
      const committed = added.ok ? run('git', ['commit', '-q', '-m', message], { cwd: root, env }) : added
      if (committed.ok) gitResult.committed = true
      else gitResult.error = `git commit failed: ${committed.err || committed.out}. The project is complete; commit it yourself.`
    }
    if (gitResult.error) notes.push(gitResult.error)
  }

  return {
    root,
    name,
    title: title ?? name,
    type,
    classification,
    tier: chosen.tier,
    needed: chosen.needed,
    reasons: chosen.reasons,
    owner: owner ? slug(owner.name) : null,
    owner_has_key: Boolean(owner?.key),
    github: handle,
    // Files that still name the CODEOWNERS placeholder, so the next steps can say where to put a handle.
    placeholders: replaceInTree(at(root, '.github'), CODEOWNERS_PLACEHOLDER).map((file) => toPosix(path.relative(root, file))),
    vault: vaultResult.source,
    files: copied.copied.length,
    missing: copied.missing,
    git: gitResult,
    notes,
  }
}

// What to do once the project exists. Each line is a command or one short instruction.
export function nextSteps(result, { cwd = process.cwd() } = {}) {
  const relative = toPosix(path.relative(cwd, result.root))
  const shown = !relative ? '.' : relative.startsWith('..') ? result.root : relative
  const steps = [`cd ${shown.includes(' ') ? `"${shown}"` : shown}`]
  // What the tier asks of the signers comes from the new project's qms/taxonomy.json, not from the tier's id.
  const tierDef = tierOf(loadTaxonomy(result.root), result.tier)
  const ssh = tierDef.enforcement?.signature_method === SSH_METHOD
  const key = ssh ? ' --ssh-key <path to .pub>' : ''
  const approval = tierDef.gates?.approval
  const others = approval?.required ? (approval.roles ?? []).filter((role) => role !== OWNER_ROLE) : []
  if (!result.owner) steps.push(`./franken signer add --from-git --role ${OWNER_ROLE}${key}`)
  if (others.length) {
    const people = approval.distinct ? `${inWords(approval.roles.length)} different people (${approval.roles.join(' and ')})` : `signers as ${approval.roles.join(' and ')}`
    steps.push(`Tier ${result.tier} approvals are signed${ssh ? ' with SSH keys' : ''} by ${people}. Register ${others.length === 1 ? 'the second one' : 'the others'}${ssh ? ' with their key' : ''}:`)
    for (const role of others) steps.push(`./franken signer add --name "<full name>" --email <git email> --role ${role}${key}`)
  }
  if (result.placeholders.length) steps.push(`Put your GitHub handle in place of ${CODEOWNERS_PLACEHOLDER} in ${result.placeholders.join(', ')}.`)
  steps.push('Once the project is on GitHub, apply the ruleset: tools/github/apply-ruleset.sh --apply')
  if (result.git.initialized && !result.git.committed) steps.push(`git add -A && git commit -m "Baseline from ${ENGINE.name} ${ENGINE.version}"`)
  steps.push('./franken status')
  steps.push('./franken open --title "<what>" --reason "<why>" --scope <path>')
  return steps
}
