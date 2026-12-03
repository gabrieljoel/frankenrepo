// Setup commands: who may sign, what kind of project this is, the reference library, and usage telemetry.
import fs from 'node:fs'
import path from 'node:path'
import { gitConfig } from '../lib/actor.mjs'
import { SCHEMA_IDS, loadProject, loadReferences, loadSigners, loadTaxonomy, requiredTier, tierOf, tierRank } from '../lib/config.mjs'
import { FILES, at } from '../lib/paths.mjs'
import { keyFingerprint, publicKeyProblem, requireHumanAtTerminal } from '../lib/sign.mjs'
import { addUsage, rollupUsage } from '../lib/telemetry.mjs'
import { textProblem } from '../lib/text.mjs'
import { asArray, fail, slug, writeJson } from '../lib/util.mjs'

const SETUP = 'Setup'

const signerAdd = {
  name: 'signer add',
  group: SETUP,
  summary: 'Register a human who may sign, with the roles they hold',
  usage: './franken signer add --name "<full name>" --email <git email> --role owner [--role quality] [--ssh-key ~/.ssh/id_ed25519.pub]',
  detail: 'Deciding who may sign is a human act: this needs a human at an interactive terminal, and a process that\nsays it is an agent (FRANKEN_ACTOR or --actor) is refused. With --from-git the name and email come from your\ngit config. The email is how the engine recognizes you at the terminal. An SSH public key lets you sign with\n--method ssh, which tier T3 requires.',
  options: {
    name: { type: 'string', help: 'full name, as it will be typed to sign' },
    email: { type: 'string', help: 'the git email that identifies this person' },
    role: { type: 'list', split: true, help: 'a role they hold (owner, quality, ...); repeat for more' },
    id: { type: 'string', help: 'short id (default: from the name)' },
    'from-git': { type: 'boolean', help: 'take name and email from git config' },
    'ssh-key': { type: 'string', help: 'path to their SSH public key' },
    github: { type: 'string', help: 'GitHub handle, for CODEOWNERS' },
  },
  run(ctx, { opts }) {
    requireHumanAtTerminal(ctx, { act: 'registers a signer' })
    const name = opts.name ?? (opts.from_git ? gitConfig(ctx.root, 'user.name') : '')
    const email = opts.email ?? (opts.from_git ? gitConfig(ctx.root, 'user.email') : '')
    if (!name) fail('usage', `A signer needs a name. Usage: ${signerAdd.usage}`)
    // The name is printed in every signing prompt and typed to sign, so it holds no control or bidi character (C2).
    // The email is how the engine recognizes the signer and is printed beside the name, so it gets the same check.
    const nameProblem = textProblem('signer name', name) ?? (email ? textProblem('signer email', email) : null)
    if (nameProblem) fail('usage', nameProblem)
    const roles = asArray(opts.role ?? opts.roles)
    if (!roles.length) fail('usage', 'A signer needs at least one role, for example --role owner.')
    const id = opts.id ?? slug(name)
    const signers = loadSigners(ctx.root)
    if (signers.some((signer) => signer.id === id)) fail('exists', `Signer "${id}" already exists. Give them an SSH key with ./franken signer key --id ${id} --ssh-key <path to .pub>, or edit ${FILES.signers} to change roles.`)
    // The email is how the engine recognizes a signer at the terminal, so it names one person only.
    const sameEmail = email && signers.find((signer) => String(signer.email ?? '').toLowerCase() === email.toLowerCase())
    if (sameEmail) fail('exists', `${email} is already registered to signer "${sameEmail.id}". Give that signer more roles by editing ${FILES.signers}.`)
    const key = opts.ssh_key ? readPublicKey(ctx, opts.ssh_key) : null
    const signer = { id, name, ...(email ? { email } : {}), roles, status: 'active', ...(key ? { ssh_public_key: key } : {}), ...(opts.github ? { github: opts.github } : {}), added: ctx.now().toISOString().slice(0, 10) }
    writeJson(at(ctx.root, FILES.signers), { schema: SCHEMA_IDS.signers, signers: [...signers, signer] })
    const keyless = !key && sshTier(ctx.root) ? ` Tier ${loadProject(ctx.root).tier} signs with SSH keys: give them one with ./franken signer key --id ${id} --ssh-key <path to .pub>.` : ''
    const keyLine = key ? ` SSH key ${keyFingerprint(key)}: check that this is the fingerprint ssh-keygen -l -f <your .pub> prints.` : ''
    return { text: `Added signer ${id} (${name}) as ${roles.join(', ')}.${keyLine} ${FILES.signers} is a governed file: this edit needs a change record like any other.${keyless}`, data: { ok: true, id, ...(key ? { fingerprint: keyFingerprint(key) } : {}) } }
  },
}

// An SSH public key from a file. Anything that is not one public key line is refused, so only a public key is stored.
function readPublicKey(ctx, given) {
  const file = path.resolve(ctx.cwd, given.replace(/^~(?=\/)/, ctx.env?.HOME ?? process.env.HOME ?? '~'))
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) fail('missing-file', `No such key file: ${given}. Give the path to the SSH public key, for example ~/.ssh/id_ed25519.pub`)
  const key = fs.readFileSync(file, 'utf8').trim()
  const problem = publicKeyProblem(key)
  if (problem) fail('usage', `${given}: ${problem}.`)
  return key
}

const sshTier = (root) => {
  try {
    return tierOf(loadTaxonomy(root), loadProject(root).tier).enforcement?.signature_method === 'ssh'
  } catch {
    return false
  }
}

const signerKey = {
  name: 'signer key',
  group: SETUP,
  summary: 'Give an existing signer an SSH public key, so they can sign with --method ssh',
  usage: './franken signer key --id <id> --ssh-key <path to .pub>',
  detail: 'Needs a human at an interactive terminal; a process that says it is an agent is refused.\nReplaces the key the signer had, if any. Signatures already made with the old key no longer verify against\nthe new one, so replace a key only when the old one is lost or retired. Tier T3 approvals need a key.',
  options: {
    id: { type: 'string', required: true, help: 'the signer, as ./franken signer list shows them' },
    'ssh-key': { type: 'string', required: true, help: 'path to their SSH public key (the .pub file)' },
  },
  run(ctx, { opts }) {
    requireHumanAtTerminal(ctx, { act: 'gives a signer a key' })
    const signers = loadSigners(ctx.root)
    const signer = signers.find((item) => item.id === opts.id)
    if (!signer) fail('not-a-signer', `"${opts.id}" is not in ${FILES.signers}. Signers: ${signers.map((item) => item.id).join(', ') || 'none yet'}. Add one with ./franken signer add.`)
    const key = readPublicKey(ctx, opts.ssh_key)
    const replaced = Boolean(signer.ssh_public_key)
    writeJson(at(ctx.root, FILES.signers), { schema: SCHEMA_IDS.signers, signers: signers.map((item) => (item.id === signer.id ? { ...item, ssh_public_key: key } : item)) })
    const fingerprint = keyFingerprint(key)
    return { text: `${replaced ? 'Replaced the SSH key of' : 'Gave an SSH key to'} ${signer.id} (${signer.name}): ${fingerprint}. Check that this is the fingerprint ssh-keygen -l -f <their .pub> prints. ${FILES.signers} is a governed file: this edit needs a change record like any other.`, data: { ok: true, id: signer.id, replaced, fingerprint } }
  },
}

const signerList = {
  name: 'signer list',
  group: SETUP,
  summary: 'Who may sign, and in which roles',
  usage: './franken signer list',
  options: {},
  run(ctx) {
    const signers = loadSigners(ctx.root)
    if (!signers.length) return { text: 'No signers yet. Add yourself: ./franken signer add --from-git --role owner', data: [] }
    return { text: signers.map((signer) => `${signer.id.padEnd(24)} ${signer.status.padEnd(8)} ${signer.roles.join(', ').padEnd(20)} ${signer.name}${signer.ssh_public_key ? `  (ssh key ${keyFingerprint(signer.ssh_public_key)})` : ''}`), data: signers.map(({ id, name, roles, status, ssh_public_key: key }) => ({ id, name, roles, status, ...(key ? { fingerprint: keyFingerprint(key) } : {}) })) }
  },
}

const classify = {
  name: 'classify',
  group: SETUP,
  summary: 'Work out the tier a project needs from its type and classification',
  usage: './franken classify [--type <type>] [--answer regime=gxp]... [--write]',
  detail: 'Shows the project types, the classification questions, and the tier the answers add up to.\nWith --write the result goes into qms/project.json (a governed file).',
  options: {
    type: { type: 'string', help: 'project type from qms/taxonomy.json' },
    answer: { type: 'list', split: true, help: 'dimension=value; repeat for more' },
    tier: { type: 'string', help: 'ask for a higher tier than the classification needs' },
    write: { type: 'boolean', help: 'save to qms/project.json' },
  },
  run(ctx, { opts }) {
    const taxonomy = loadTaxonomy(ctx.root)
    const project = loadProject(ctx.root)
    const type = opts.type ?? project.type
    if (!taxonomy.project_types[type]) fail('usage', `Unknown project type "${type}". Types: ${Object.keys(taxonomy.project_types).join(', ')}.`)
    const classification = { ...(opts.type ? {} : project.classification), ...(opts.type ? taxonomy.project_types[type].defaults : {}) }
    // A dimension may be answered more than once (two regimes apply): the answers become a list.
    const answered = new Set()
    for (const answer of asArray(opts.answer)) {
      const [dimension, value] = answer.split('=')
      const values = taxonomy.dimensions[dimension]?.values
      if (!values) fail('usage', `Unknown dimension "${dimension}". Dimensions: ${Object.keys(taxonomy.dimensions).join(', ')}.`)
      if (!values[value]) fail('usage', `Unknown ${dimension} "${value}". Options: ${Object.keys(values).join(', ')}.`)
      classification[dimension] = answered.has(dimension) ? [...new Set([].concat(classification[dimension], value))] : value
      answered.add(dimension)
    }
    const needed = requiredTier(taxonomy, type, classification)
    if (opts.tier) tierOf(taxonomy, opts.tier)
    if (opts.tier && tierRank(opts.tier) < tierRank(needed.tier)) fail('tier-too-low', `Tier ${opts.tier} is below ${needed.tier}, which this classification requires.`)
    const tier = opts.tier ?? needed.tier
    const def = tierOf(taxonomy, tier)
    const lowered = tierRank(tier) < tierRank(project.tier)
    const lines = [
      `Type: ${type} (${taxonomy.project_types[type].label})`,
      ...Object.entries(taxonomy.dimensions).map(([dimension, dimensionDef]) => `  ${dimensionDef.label}: ${classification[dimension] === undefined ? '(not answered)' : [].concat(classification[dimension]).join(', ')}`),
      '',
      `Tier ${tier}, ${def.name}: ${def.summary}`,
      ...needed.reasons.map((reason) => `  ${reason.tier}  from ${reason.source}`),
    ]
    if (opts.write) {
      writeJson(at(ctx.root, FILES.project), { ...project, type, classification, tier })
      lines.push('', `Saved to ${FILES.project}. It is a governed file: this edit needs a change record like any other.`)
      // Lowering the tier is allowed, but it should never go unnoticed (SOP-008 step 4).
      if (lowered) lines.push(`Warning: this lowers the project's tier from ${project.tier} to ${tier}. On a pull request, check --base keeps judging by the base branch's tier until this is merged, and a change keeps the tier it was opened at. If you meant to keep ${project.tier}, run again with --tier ${project.tier}.`)
    } else {
      lines.push('', 'Questions and their answers:', ...Object.entries(taxonomy.dimensions).flatMap(([dimension, dimensionDef]) => [`  ${dimension}: ${dimensionDef.question}`, ...Object.entries(dimensionDef.values).map(([value, valueDef]) => `      ${value.padEnd(22)} ${valueDef.min_tier}  ${valueDef.label}`)]))
    }
    return { text: lines, data: { type, classification, tier, reasons: needed.reasons, ...(lowered ? { lowers_from: project.tier } : {}) } }
  },
}

const refsList = {
  name: 'refs list',
  group: SETUP,
  summary: 'The reference library: standards, clauses, and whether a human has checked them',
  usage: './franken refs list [--unverified] [--standard <id>]',
  options: { unverified: { type: 'boolean', help: 'only clauses no human has verified' }, standard: { type: 'string', help: 'only this standard' } },
  run(ctx, { opts }) {
    const references = loadReferences(ctx.root).filter((reference) => !opts.standard || reference.id === opts.standard)
    if (!references.length) return { text: 'The reference library is empty (qms/references/).', data: [] }
    const lines = []
    const rows = []
    for (const reference of references) {
      const clauses = reference.clauses.filter((clause) => !opts.unverified || clause.verification.status !== 'human-verified')
      if (!clauses.length) continue
      lines.push(`${reference.short}  ${reference.title} (${reference.edition}), ${reference.status}`)
      for (const clause of clauses) {
        lines.push(`  ${clause.id.padEnd(34)} ${clause.verification.status.padEnd(15)} ${clause.title}`)
        rows.push({ id: clause.id, title: clause.title, verification: clause.verification.status })
      }
    }
    return { text: lines.length ? lines : ['Every clause has been verified by a human.'], data: rows }
  },
}

const telemetryAdd = {
  name: 'telemetry add',
  group: SETUP,
  summary: 'Record agent effort by hand (the usage hook does this on its own)',
  usage: './franken telemetry add --agent <id> [--tokens-in N] [--tokens-out N] [--cr CR-0001] [--date 2026-12-02]',
  options: {
    agent: { type: 'string', required: true, help: 'the agent that did the work' },
    'tokens-in': { type: 'number', help: 'input tokens' },
    'tokens-out': { type: 'number', help: 'output tokens' },
    'tool-calls': { type: 'number', help: 'tool calls' },
    'duration-ms': { type: 'number', help: 'wall-clock time' },
    cr: { type: 'string', help: 'the change the work was for' },
    date: { type: 'string', help: 'day of the work (default today)' },
  },
  run(ctx, { opts }) {
    const date = opts.date ?? ctx.now().toISOString().slice(0, 10)
    addUsage(ctx.root, [{ date, agent: opts.agent, cr: opts.cr, tokens_in: opts.tokens_in, tokens_out: opts.tokens_out, tool_calls: opts.tool_calls, duration_ms: opts.duration_ms, runs: 1, source: 'manual' }])
    return { text: `Usage recorded for ${opts.agent} on ${date}.`, data: { ok: true } }
  },
}

const telemetryRollup = {
  name: 'telemetry rollup',
  group: SETUP,
  summary: 'Fold local usage rows into the committed daily lines',
  usage: './franken telemetry rollup',
  options: {},
  run(ctx) {
    const result = rollupUsage(ctx.root)
    return { text: `Rolled up ${result.rows} raw row(s) into ${result.lines} daily line(s) under qms/telemetry/.`, data: { ok: true, ...result } }
  },
}

export default [signerAdd, signerKey, signerList, classify, refsList, telemetryAdd, telemetryRollup]
