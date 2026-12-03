// `./franken init`: make a new project from this template. The rules for what is copied live in lib/init.mjs.
import { initProject, nextSteps } from '../lib/init.mjs'
import { requireHumanAtTerminal } from '../lib/sign.mjs'
import { fail } from '../lib/util.mjs'

const init = {
  name: 'init',
  group: 'Setup',
  summary: 'Make a new project from this template',
  usage: './franken init <dir> --name <name> --type <type> [--title "<t>"] [--answer k=v]... [--tier T2] [--owner-from-git [--ssh-key <path to .pub>]] [--github <handle>] [--commit]',
  detail: [
    'Makes <dir> (new or empty, and outside this template) into a project: the engine, the QMS content, the org,',
    'the workflows, the Claude Code and GitHub setup and the sample code, with a fresh qms/project.json, empty record',
    'folders and a fresh wiki vault. The tier is the one the type and the answers require, or a higher --tier.',
    'Types and the classification questions: ./franken classify',
    'At tier T3 the owner signs with an SSH key, so --owner-from-git there needs --ssh-key.',
    'git init starts the repository on main. --commit refuses to commit the baseline when the signers on file cannot',
    'meet the approval gate of the tier: register them first, because after the baseline they change only by approval.',
    'The vault comes from the claude-obsidian plugin when it is installed, else from tools/franken/scaffold/vault/.',
  ].join('\n'),
  needsRoot: false,
  options: {
    name: { type: 'string', required: true, help: 'project id: lowercase letters, digits, dashes' },
    type: { type: 'string', required: true, help: 'project type from qms/taxonomy.json' },
    title: { type: 'string', help: 'a readable title (default: the name)' },
    description: { type: 'string', help: 'one sentence about the project' },
    answer: { type: 'list', split: true, help: 'a classification answer, dimension=value; repeat for more' },
    tier: { type: 'string', help: 'a higher tier than the classification requires' },
    'owner-from-git': { type: 'boolean', help: 'register you (git user.name and user.email) as the owner who signs' },
    'ssh-key': { type: 'string', help: 'your SSH public key (the .pub file), stored with the owner; required with --owner-from-git at T3' },
    github: { type: 'string', help: 'your GitHub handle, written into .github/CODEOWNERS' },
    git: { type: 'boolean', help: 'run git init (default; --no-git to skip)' },
    commit: { type: 'boolean', help: 'commit the baseline after git init (refused when the signers cannot meet the tier\'s approval gate)' },
    vault: { type: 'string', help: 'where the wiki vault comes from: auto (default), plugin or scaffold' },
  },
  run(ctx, { opts, positionals }) {
    if (positionals.length !== 1) fail('usage', `Name exactly one folder for the new project. Usage: ${init.usage}`)
    // Registering the owner decides who may sign, which is a human act like signing itself.
    if (opts.owner_from_git) requireHumanAtTerminal(ctx, { act: 'registers the owner who signs (--owner-from-git)', declared: opts.actor })
    const result = initProject({
      target: positionals[0],
      name: opts.name,
      title: opts.title,
      type: opts.type,
      description: opts.description,
      answers: opts.answer ?? [],
      tier: opts.tier,
      ownerFromGit: Boolean(opts.owner_from_git),
      sshKey: opts.ssh_key,
      github: opts.github,
      git: opts.git !== false,
      commit: Boolean(opts.commit),
      vault: opts.vault ?? 'auto',
      env: ctx.env,
      cwd: ctx.cwd,
      now: ctx.now(),
    })
    const steps = nextSteps(result, { cwd: ctx.cwd })
    const lines = [
      `Made ${result.name} at ${result.root}`,
      `  type ${result.type}, tier ${result.tier}${result.tier !== result.needed ? ` (asked for; the classification needs ${result.needed})` : ''}, ${result.files} files from the template`,
      `  wiki vault from ${result.vault === 'plugin' ? 'the claude-obsidian plugin' : 'tools/franken/scaffold/vault/'}`,
      `  signers: ${result.owner ? `${result.owner} (owner${result.owner_has_key ? ', with SSH key' : ''})` : 'none yet'}`,
      `  git: ${result.git.committed ? `initialized on ${result.git.branch}, baseline committed` : result.git.initialized ? `initialized on ${result.git.branch}, nothing committed` : 'not initialized'}`,
      ...result.notes.map((note) => `  note: ${note}`),
      '',
      'Next:',
      ...steps.map((step) => `  ${step}`),
    ]
    return { text: lines, data: { ok: true, ...result, next: steps } }
  },
}

export default init
