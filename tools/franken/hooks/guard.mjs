#!/usr/bin/env node
// The guard: a Claude Code PreToolUse hook (wired in .claude/settings.json) that stops an agent before it
// does what CLAUDE.md forbids.
//
// Edit, Write, MultiEdit, NotebookEdit:
//   - a record (qms/change-control, qms/human-record, qms/telemetry) is never edited by hand: denied;
//   - qms/signers.json decides who may sign, which is a human act: denied at every tier. A person changes it
//     with signer add or signer key at a terminal;
//   - a generated file (.claude/agents, .claude/workflows) is built from its JSON: denied;
//   - a governed file (qms/project.json "governed") follows the tier's edit_guard in qms/taxonomy.json:
//     off allows, warn allows with a message, block denies unless an open change whose scope covers the
//     file is ready for work.
// Bash:
//   - the human-only commands are denied: signing (sign, human say, human attest, refs verify) and deciding
//     who may sign (signer add, signer key). The guard reads them through quotes, escapes, wrappers (env,
//     sudo, timeout, xargs ...), nested shells (bash -c, eval, a pipe into a shell, a here-document), a
//     variable as the program, the CLI run from its own folder (node cli.mjs), npm exec or npx, and words
//     fed by echo or printf through xargs. A command name it cannot read is refused, and so is a human-only
//     command after a program spelled with a glob (./frank*n sign) or one that is a link to the CLI, and
//     after a script handed to node that is (node tools/franken/cli.m* sign);
//   - writes through the shell (redirects, tee, cp, mv, sed -i ...) get the same rule as an Edit for each
//     file they reach: a record, qms/signers.json or a generated file is denied, a governed file follows
//     edit_guard. A command that deletes, moves or overwrites a whole folder (rm -r, mv, find -delete, git
//     checkout or clean on a path, rsync, cp -r onto it, tar -x into it, unzip into it) writes every governed
//     file inside it. An operand with a glob or braces (rm -rf *, rm c*, rm -rf {code,org}) counts as the
//     whole folder it expands in;
//   - a command that throws away uncommitted work across the tree (git reset --hard, git stash, git checkout
//     -f, git switch -f or --discard-changes, git clean -f with no path, git checkout or restore of the whole
//     tree) is denied where edit_guard warns or blocks: uncommitted record entries would be lost with it,
//     and no later check can see that. A human runs it;
//   - the rarer git commands that throw away work are judged the same way: git checkout-index -f with -a,
//     git read-tree -u with -m or --reset, git worktree remove --force on the project, git stash drop or clear;
//   - --out on any CLI command (dashboard, state, demo) is read like a redirect: a record,
//     qms/signers.json or a generated file is denied, a governed file follows edit_guard, and demo's output
//     folder counts as a whole folder. A relative --out is read from the project root, as the CLI reads it. No
//     command is read-only when it carries --out. The CLI refuses these targets too (lib/out.mjs);
//   - a CLI call that writes to the records must name its actor; inside a subagent that actor must be
//     agent:<the subagent's name>, an agent of the org. Read-only calls need no actor.
//
// What it cannot catch. The guard reads a command as text; it does not run it. It catches the common
// spellings and cannot catch all of them:
//   - a script file (node build.mjs, ./build.sh, a Makefile) is not read at all;
//   - code handed to an interpreter (node -e, python -c) is scanned only for the names of the records,
//     qms/signers.json and the human-only commands, so a governed or generated file it writes gets through;
//   - a program or a path built at run time (a variable other than $PWD and $HOME, a command substitution,
//     an alias defined in another call) is unknown, as are the file names xargs reads from anything but echo
//     or printf (the CLI fed its command name that way is refused);
//   - commands that write the files a patch names (git apply, git am, patch) are not seen, and an archive
//     extraction is seen as the folder it writes into, not by the paths inside the archive;
//   - a copy or a link of the CLI under another name is caught only when it already exists, or when the words
//     after it name a human-only command; a link made and used in the same command (ln -s franken f && ./f
//     note ...) is not followed;
//   - anything done outside Claude Code, or in a session with hooks turned off, is not seen.
// The gate that cannot be talked around is ./franken check in CI (every changed governed file covered,
// records append-only against the base branch) and the human signature (a terminal, a registered signer);
// see qms/procedures/SOP-003-signatures-and-approvals.md.
// When it cannot judge, it fails closed for writes and open for the rest:
//   - when the project's config (qms/project.json, qms/taxonomy.json) cannot be read, a write that needs it
//     (an edit or a shell write to a file in the project, a command that throws away work) is denied, and the
//     denials already found in the same command stand. Only an edit to those two config files goes through,
//     with a warning, so they can be repaired;
//   - hook input too large to read whole (common.mjs, MAX_STDIN_BYTES) is denied when it is an edit, a write
//     or a shell command, or when the tool's name cannot be read; any other tool goes ahead;
//   - when it cannot finish judging within its own time (common.mjs, SELF_TIMEOUT_MS), the same rule: an edit,
//     a write, a shell command or a tool it cannot name is denied, any other tool goes ahead. A call it has
//     already decided to deny stays denied;
//   - an error of its own while reading an edit denies it; while reading a shell command it denies the
//     command when its text names a record, qms/signers.json or a human-only command, and otherwise lets it
//     through with a note on stderr (common.mjs), so read-only commands keep working.
// It stays fast: it starts no process, and it reads the project's config and records only when a command
// writes a file in the project or throws away work across the tree.
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { WRITE_TOOLS } from '../lib/agent-edit.mjs'
import { ID } from '../lib/events.mjs'
import { listScopeFiles, matchesAny } from '../lib/manifest.mjs'
import { DIRS, FILES, RECORD_DIRS } from '../lib/paths.mjs'
import { visible } from '../lib/text.mjs'
import { toPosix } from '../lib/util.mjs'
import { EXIT_ALLOW, EXIT_DENY, MAX_STDIN_BYTES, SELF_TIMEOUT_MS, projectRoot, realpath, runHook } from './common.mjs'
import { parseShell } from './shell.mjs'

export const MAIN_ACTOR = 'agent:chief-of-staff' // the seat of the session a human drives (CLAUDE.md rule 3)
export { RECORD_DIRS }
export const GENERATED = [
  { dir: DIRS.claudeAgents, source: `${DIRS.agents}/<id>.json`, build: './franken agents build' },
  { dir: DIRS.claudeWorkflows, source: `${DIRS.workflows}/<name>.json`, build: './franken workflows build' },
]
// The tools that change files: one list, owned by lib/agent-edit.mjs, which also refuses them to a verifier.
export const EDIT_TOOLS = WRITE_TOOLS
const ACTOR_REF = new RegExp(ID.actorRef)
const AGENT_ID = new RegExp(ID.slug)
const MAX_NESTING = 4 // shells inside shells deeper than this are not read; a signing pattern in them is still refused
const MAX_LISTED_BLOCKERS = 6
const MAX_LISTED_FILES = 6 // a folder can hold hundreds of governed files; name a few and count the rest

// CLI commands that write nothing to the records, so they need no actor. Everything else writes.
export const NO_ACTOR_NEEDED = new Set([
  'status', 'list', 'show', 'gate', 'next', 'verify', 'check', 'state', 'help', 'version',
  'signer list', 'refs list', 'refs check', 'human list',
  'agents list', 'agents check', 'workflows list', 'workflows check',
  'dashboard', 'ui', 'demo',
])
// Read-only unless this option is given.
const WRITES_WITH = { classify: 'write', 'wiki export': 'apply' }
// First words that only name a group: the second word decides the command.
const GROUP_WORDS = new Set(['human', 'refs', 'req', 'evidence', 'signer', 'telemetry', 'agents', 'workflows', 'wiki'])
const SIGNING = [['sign'], ['human', 'say'], ['human', 'attest'], ['refs', 'verify']]
// Deciding who may sign is a human act too (qms/signers.json): an agent that registers a signer could sign.
const SIGNER_SETUP = [['signer', 'add'], ['signer', 'key']]
const HUMAN_ONLY = [...SIGNING, ...SIGNER_SETUP]

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'time', 'case', 'esac', 'for', 'select', 'function', 'coproc'])
const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'nice', 'time', 'timeout', 'gtimeout', 'stdbuf', 'sudo', 'doas', 'su', 'xargs', 'script', 'unbuffer', 'watch', 'caffeinate', 'chronic', 'ionice', 'flock', 'setsid', 'strace', 'ltrace', 'firejail', 'npx'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'busybox'])
const INTERPRETERS = new Set(['node', 'nodejs', 'bun', 'deno', 'python', 'python2', 'python3', 'perl', 'ruby', 'php', 'osascript', 'pwsh'])
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s

// Shell programs that change files, and which of their words name a file they change.
const DESTRUCTIVE = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'trash'])
// The last word is the target. When it is a folder that exists, each source lands inside it.
const COPIES_INTO = new Set(['cp', 'ln', 'install', 'scp', 'mv'])
// The last word is a folder whose content the command replaces (rsync --delete, ditto merges into it).
const SYNCS_FOLDER = new Set(['rsync', 'ditto'])
const WRITES_ANY_ARG = new Set(['tee', 'truncate', 'touch', 'sponge', 'chflags'])
const IN_PLACE = new Set(['sed', 'gsed', 'perl', 'ruby'])
const GIT_REWRITES = new Set(['checkout', 'checkout-index', 'restore', 'rm', 'mv', 'clean', 'apply', 'am'])
// git's own options before the subcommand that take a value (git -C code checkout .).
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env'])
// Archive tools: an extraction writes into a folder (-C, --directory, -d), else into the current one.
const TARS = new Set(['tar', 'gtar', 'bsdtar'])
const UNZIP_READ_ONLY = /^-[A-Za-z]*[lvtZpc]/ // list, test, zipinfo, or extract to stdout
const FILE_CHANGERS = new Set([...DESTRUCTIVE, ...COPIES_INTO, ...SYNCS_FOLDER, ...WRITES_ANY_ARG, ...IN_PLACE, ...TARS, 'unzip', 'dd', 'git', 'find', 'awk', 'gawk'])
const WRITE_REDIRECTS =new Set(['>', '>>', '>|', '&>', '&>>', '<>', '>&'])
// Programs whose words xargs can be seen to receive: the left side of the pipe prints them as they are.
const PRINTERS = new Set(['echo', 'printf'])
// A word the shell expands into names: a glob (*, ?, [...]) or braces with a comma or a range.
const GLOB = /[*?]|\[[^\]]*\]|\{[^}]*(?:,|\.\.)[^}]*\}/
// Programs that only read or print their words: "grep 'signer add' docs" names no command to run.
const READERS = new Set([...PRINTERS, 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'cat', 'less', 'more', 'head', 'tail', 'wc', 'man', 'which', 'type', 'file', 'stat', 'ls', 'git'])
// The config files the governed-file rule needs. When they cannot be read, an agent may still edit them, to
// repair them; every other write that needs them is refused.
const CONFIG_REPAIRABLE = [FILES.project, FILES.taxonomy]
const RECORD_ID_WORD = /^(cr|hr)-\d{4,}$/

// Patterns over code given to an interpreter (node -e, python -c, a here-document ...).
const SEP = `[\\s,'"\`\\[\\]]+`
const SIGN_IN_TEXT = new RegExp(`(?:^|[^\\w.-])(?:[^\\s'"\`]*/)?(?:franken|cli\\.mjs)${SEP}(sign|human${SEP}(?:say|attest)|refs${SEP}verify|signer${SEP}(?:add|key))(?![\\w-])`, 'i')
const ENGINE_WRITERS = /\b(signChange|attestStatements|simulateSignature|simulateAttestation|appendEvent|createStream|requireHumanSigner)\b/
const RECORD_NAMES = /change-control|human-record|qms[\\/]+telemetry|qms[\\/]+signers\.json/i
const WRITE_API = /writeFile|appendFile|createWriteStream|\bunlink|\brmSync|rmdirSync|\brm\s*\(|renameSync|\brename\s*\(|truncate|copyFile|cpSync|\bopen\s*\([^)]*['"][wax+]|write_text|write_bytes|os\.remove|shutil\.|>>?\s*['"]?[^\s'"]*(change-control|human-record|signers\.json)/

const base = (word) => String(word).split('/').pop()
const lower = (text) => String(text).toLowerCase()
const under = (rel, dir) => lower(rel) === lower(dir) || lower(rel).startsWith(`${lower(dir)}/`)
const isSignersFile = (rel) => lower(rel) === lower(FILES.signers)
// The engine's CLI: a program named franken in any folder, or its cli.mjs. A bare cli.mjs counts when it resolves into a
// franken folder from `cwd` (cd tools/franken && node cli.mjs ...). With `cwd` null (after a cd the guard
// could not follow) any cli.mjs counts: used only where the question is whether a human-only command runs.
function isFrankenProgram(text, cwd) {
  const name = base(text)
  if (name === 'franken') return true
  if (name !== 'cli.mjs') return false
  if (/franken/.test(text)) return true
  if (cwd === undefined) return false
  if (cwd === null) return true
  return /(^|\/)franken\//.test(toPosix(path.resolve(cwd, text)))
}

// ---------------------------------------------------------------------------------------------------------
// Messages. Every command named here must exist: ./franken check fails otherwise.

const RECORD_EDIT = (rel) =>
  `${rel} is a record. Records are written only by the engine (the ./franken CLI) and only grow; nothing under ${RECORD_DIRS.join(', ')} is edited by hand (CLAUDE.md rule 4). To correct a record, add a new entry: a note, a retired requirement or a deviation. For example: ./franken note <change> --text "<the correction>"`
const GENERATED_EDIT = (rel, generated) =>
  `${rel} is generated from ${generated.source} and is never edited by hand (CLAUDE.md rule 5). Edit the JSON, then rebuild: ${generated.build}`
const SIGN_DENIED = (name) =>
  `Agents never sign. "${name}" records a human's own approval or words, so only that human runs it, at their own terminal (CLAUDE.md rule 2). Prepare the record, tell the human it is ready and give them the command to run, then stop.`
const SIGNER_DENIED = (name) =>
  `Deciding who may sign is a human act. "${name}" changes who may sign (${FILES.signers}), so only a human runs it, at their own terminal (CLAUDE.md rule 2). Tell the human what is needed and give them the command to run, then stop.`
const humanOnlyDenied = (lead) => {
  const name = lead.slice(0, lead[0] === 'sign' ? 1 : 2).join(' ')
  return lead[0] === 'signer' ? SIGNER_DENIED(name) : SIGN_DENIED(name)
}
const SIGN_UNREADABLE = (why) =>
  `This command may run a human-only command (sign, human say, human attest, refs verify, signer add, signer key) and the guard cannot read it: ${why}. Agents never sign (CLAUDE.md rule 2). Write the command out in full, without variables or nested shells.`
const RECORD_SHELL = (target) =>
  `This command would change ${target}, a record. Records are written only by the engine (the ./franken CLI) and only grow (CLAUDE.md rule 4). To correct a record, add a new entry instead, for example ./franken note <change> --text "<the correction>"`
const SIGNERS_NOTE = `${FILES.signers} decides who may sign, and deciding who may sign is a human act (CLAUDE.md rule 2). A person changes it at their own terminal with ./franken signer add or ./franken signer key. Tell the human what is needed, then stop.`
const SIGNERS_EDIT = `${FILES.signers} is never edited by an agent, at any tier. ${SIGNERS_NOTE}`
const SIGNERS_SHELL = (target) => `This command would change ${target}. ${SIGNERS_NOTE}`
const HOLDS_SHELL = (target) =>
  `This command would change ${target}, a folder that holds the records (${RECORD_DIRS.join(', ')}) and ${FILES.signers}. Records are written only by the engine (the ./franken CLI) and only grow (CLAUDE.md rule 4), and only a human changes who may sign. Name the files you mean instead.`
const GLOB_NOTE = (text, folder) =>
  `"${text}" is a glob or brace pattern, and the guard reads it as the whole folder it expands in (${folder}). Name the files instead.`
const DISCARD_DENIED = (command, tier, mode) =>
  `"${command}" ${/^git stash (drop|clear)/.test(command) ? 'throws away work that was stashed earlier, uncommitted' : 'throws away uncommitted work across the whole tree'}. Record entries written since the last commit (${RECORD_DIRS.join(', ')}) would be lost with it, and no later check can see that they were ever there. In this project (tier ${tier}, edit_guard: ${mode}) an agent does not run it: a human should run it at their own terminal, after checking that no record is uncommitted. To undo your own change to one file, name that file.`
const GENERATED_SHELL = (rel, generated) =>
  `This command would change ${rel}, which is generated from ${generated.source} and is never edited by hand (CLAUDE.md rule 5). Edit the JSON, then rebuild: ${generated.build}`
const ENGINE_BYPASS = (name) =>
  `This command calls the engine's ${name} directly. Agents never sign (CLAUDE.md rule 2), and records are written only through the ./franken CLI, so its rules and checks apply (CLAUDE.md rule 4).`
const NEEDS_ACTOR = (name, expected) =>
  `./franken ${name} writes to the records, so it must say who is acting (CLAUDE.md rule 3). Run it as: FRANKEN_ACTOR=${expected} FRANKEN_MODEL=<your model id> ./franken ${name} ...`
const ACTOR_DYNAMIC = (name, expected) =>
  `./franken ${name} must name its actor literally, so it can be checked: FRANKEN_ACTOR=${expected}, not a variable.`
const WRONG_SUBAGENT_ACTOR = (name, actor, expected) =>
  `You are running as the subagent "${expected.slice('agent:'.length)}", but ./franken ${name} would be recorded as ${actor}. Record your own work under your own name: FRANKEN_ACTOR=${expected} FRANKEN_MODEL=<your model id> ./franken ${name} ...`
const NOT_AN_ORG_AGENT = (name, agentType, problem) =>
  `./franken ${name} writes to the records, and the subagent "${agentType}" ${problem}, so it cannot record work. Hand this step to the agent of the org that owns it, or report back and let the main session run it.`
const MAIN_ACTOR_NOTE = (name, actor) =>
  `./franken ${name} will be recorded as ${actor}. The session a human drives is ${MAIN_ACTOR}; another name is right only inside that agent's own subagent or workflow step.`
const NAME_DYNAMIC = 'the command name is a variable or a substitution'
const PROGRAM_HIDDEN = 'the program is spelled with a glob or is not named franken, yet the words after it are a human-only command (a copy or a link of the CLI under another name is still the CLI)'
const CONFIG_UNREADABLE = (what, error) =>
  `The guard cannot read this project's config (${error?.message ?? error}), so it cannot tell whether ${what} is allowed, and refuses it. Fix the config first; ./franken verify says what is wrong. An agent may edit ${CONFIG_REPAIRABLE.join(' and ')} to repair them; other writes wait until they read again.`
const CONFIG_REPAIR = (rel, error) =>
  `The guard cannot read this project's config (${error?.message ?? error}). ${rel} is allowed so it can be repaired. Run ./franken verify afterwards.`
const INPUT_TOO_LARGE = (tool, limit) =>
  `This ${tool ?? 'tool'} call is larger than ${limit} MiB, so the guard cannot read it whole, and it refuses a write it cannot read. ${tool === 'Bash' ? 'Put the data in a file and give the command its name instead.' : 'Split it into smaller pieces: write part of the file, then add the rest with edits.'}`
const GUARD_EDIT_ERROR = (error) =>
  `The guard failed while judging this edit (${error?.message ?? error}), and it refuses an edit it cannot judge. Say what happened to the human; ./franken verify may show what is wrong.`
const GUARD_ERROR = (error) =>
  `The guard failed while reading this command (${error?.message ?? error}), and the command names a record, ${FILES.signers} or a human-only command, so it is refused. Write it more simply, or ask the human to run it.`


// ---------------------------------------------------------------------------------------------------------
// Edit, Write, MultiEdit, NotebookEdit

// The path relative to the project root, or null when it is outside the project.
export function projectPath(root, file, cwd = root) {
  if (typeof file !== 'string' || !file) return null
  const real = realpath(path.isAbsolute(file) ? file : path.resolve(cwd, file))
  const rel = path.relative(root, real)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return toPosix(rel)
}

// macOS and Windows file systems ignore case, so QMS/Change-Control is the same folder: compare both ways.
const matchesGoverned = (globs, rel) => matchesAny(globs, rel) || matchesAny(globs.map(lower), lower(rel))

export async function checkEdit(input, root, env) {
  const toolInput = input.tool_input ?? {}
  const rel = projectPath(root, toolInput.file_path ?? toolInput.notebook_path, input.cwd ?? root)
  if (!rel) return { decision: 'allow' }
  if (RECORD_DIRS.some((dir) => under(rel, dir))) return { decision: 'deny', reason: RECORD_EDIT(rel) }
  if (isSignersFile(rel)) return { decision: 'deny', reason: SIGNERS_EDIT }
  const generated = GENERATED.find((item) => under(rel, item.dir))
  if (generated) return { decision: 'deny', reason: GENERATED_EDIT(rel, generated) }
  return governedSafely(root, [rel], env)
}

const listFiles = (files) => {
  const shown = files.slice(0, MAX_LISTED_FILES)
  return files.length > shown.length ? `${shown.join(', ')} and ${files.length - shown.length} more` : shown.join(', ')
}

// The edit_guard rule for files about to change. `folder` names the folder a shell command writes as a whole
// (rm -r code): the files are then the governed files inside it, and the message names the folder.
// Loaded only for a governed file, so the common case stays fast.
async function governedEdit(root, rels, env, { folder = null } = {}) {
  const [{ loadProject, loadTaxonomy, tierOf }, { inspectChange }, { listStreamIds }, { loadStatements }, { blockers, BEFORE_WORK_GATES }] = await Promise.all([
    import('../lib/config.mjs'),
    import('../lib/changes.mjs'),
    import('../lib/ledger.mjs'),
    import('../lib/human.mjs'),
    import('../lib/gates.mjs'),
  ])
  const project = loadProject(root)
  const files = rels.filter((rel) => matchesGoverned(project.governed ?? [], rel))
  if (!files.length) return { decision: 'allow' }
  const taxonomy = loadTaxonomy(root)
  const tier = tierOf(taxonomy, project.tier)
  const mode = tier.enforcement?.edit_guard ?? 'off'
  if (mode === 'off') return { decision: 'allow' }
  const ctx = { root, cwd: root, env, tty: false, now: () => new Date(), clock: 'real' }
  const statements = loadStatements(root)
  const open = []
  for (const id of listStreamIds(root, 'CR')) {
    let inspected
    try {
      inspected = inspectChange(ctx, id, { manifest: false, taxonomy, statements })
    } catch {
      continue // a damaged record is for ./franken verify to report; it covers nothing here
    }
    if (!inspected.agg.closed) open.push(inspected)
  }
  const blocked = [] // files no ready change covers
  const uncovered = [] // files no open change covers at all
  const notReady = new Map() // the open changes that cover a blocked file, by id
  for (const rel of files) {
    const covering = open.filter((item) => matchesGoverned(item.agg.scope, rel))
    if (covering.some((item) => item.report.ready.work)) continue
    blocked.push(rel)
    if (!covering.length) uncovered.push(rel)
    for (const item of covering) notReady.set(item.agg.id, item)
  }
  if (!blocked.length) return { decision: 'allow' }
  const governedBy = folder === null
    ? `${blocked[0]} is governed (${FILES.project}) and this project is tier ${project.tier}`
    : `This command changes the whole folder ${folder}, and this project is tier ${project.tier}`
  const details = []
  if (folder !== null) details.push(`${folder} holds ${blocked.length} governed file(s) (${FILES.project}) that no change ready for work covers: ${listFiles(blocked)}.`)
  if (uncovered.length) {
    const scope = folder === null ? uncovered[0] : `${folder}/**`
    const what = folder === null ? 'it' : uncovered.length === blocked.length ? 'any of them' : listFiles(uncovered)
    details.push(`No open change covers ${what}. Open one first: ./franken open --title "<what>" --reason "<why>" --scope ${scope}\nThen define it as far as tier ${project.tier} demands before editing; ./franken status shows what is missing.`)
  }
  details.push(
    ...[...notReady.values()].map(({ agg, report }) => {
      const missing = blockers(report, BEFORE_WORK_GATES)
      const shown = missing.slice(0, MAX_LISTED_BLOCKERS).map((line) => `  - ${line}`)
      if (missing.length > shown.length) shown.push(`  - and ${missing.length - shown.length} more`)
      return [`${agg.id} "${visible(agg.title)}" covers ${folder === null ? 'it' : 'some of them'} but is not ready for work. It still needs:`, ...shown, `Next step: ./franken status ${agg.id}`].join('\n')
    }),
  )
  const detail = details.join('\n')
  if (mode === 'warn') {
    // ./franken check fails only for a file no open change covers; a change that is not ready still covers it.
    const checkNote = uncovered.length ? ' ./franken check will fail until an open change covers it.' : ''
    return { decision: 'warn', message: `${governedBy}, where an edit without a change ready for work is allowed with a warning.${checkNote}\n${detail}` }
  }
  return { decision: 'deny', reason: `${governedBy}, where a governed file is edited only under a change that is ready for work (qms/taxonomy.json, edit_guard: block).\n${detail}` }
}

// The governed-file rule, failing closed: when the config cannot be read, the write is denied, except an edit
// to the config files themselves (so they can be repaired). `files` is the list of project paths, or a function
// that lists them (the governed files inside a folder), so an error while listing is caught too.
async function governedSafely(root, files, env, options = {}) {
  let rels = []
  try {
    rels = typeof files === 'function' ? files() : files
    return await governedEdit(root, rels, env, options)
  } catch (error) {
    const repairs = !options.folder && rels.length > 0 && rels.every((rel) => CONFIG_REPAIRABLE.some((file) => lower(file) === lower(rel)))
    if (repairs) return { decision: 'warn', message: CONFIG_REPAIR(rels.join(', '), error) }
    return { decision: 'deny', reason: CONFIG_UNREADABLE(options.folder ? `a change to the folder ${options.folder}` : `a write to ${rels[0] ?? 'this file'}`, error) }
  }
}

// The tier and its edit_guard, or { error } when the config cannot be read (checkBash then denies a command
// that throws away work: it fails closed).
async function editGuard(root) {
  try {
    const { loadProject, loadTaxonomy, tierOf } = await import('../lib/config.mjs')
    const project = loadProject(root)
    return { tier: project.tier, mode: tierOf(loadTaxonomy(root), project.tier).enforcement?.edit_guard ?? 'off' }
  } catch (error) {
    return { error }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Bash

const optionValue = (words, name) => {
  for (let i = 0; i < words.length; i += 1) {
    const text = words[i].text
    if (text === '--') break
    if (text === `--${name}`) return { present: true, value: words[i + 1]?.text, dynamic: Boolean(words[i + 1]?.dynamic) }
    if (text.startsWith(`--${name}=`)) return { present: true, value: text.slice(name.length + 3), dynamic: words[i].dynamic }
  }
  return { present: false }
}

// Every value given to --<name> (the CLI keeps the last; the guard reads them all).
const optionValues = (words, name) => {
  const found = []
  for (let i = 0; i < words.length; i += 1) {
    const text = words[i].text
    if (text === '--') break
    if (text === `--${name}`) found.push({ value: words[i + 1]?.text, dynamic: Boolean(words[i + 1]?.dynamic) })
    else if (text.startsWith(`--${name}=`)) found.push({ value: text.slice(name.length + 3), dynamic: words[i].dynamic })
  }
  return found
}

// --data and --data-file give options as JSON (lib/args.mjs), so they can carry an actor or a --write.
function dataOptions(words, cwd) {
  const merged = {}
  const file = optionValue(words, 'data-file')
  if (file.present && file.value && !file.dynamic) {
    try {
      Object.assign(merged, JSON.parse(fs.readFileSync(path.resolve(cwd, file.value), 'utf8')))
    } catch {
      // unreadable here means unreadable for the CLI too; nothing to add
    }
  }
  const inline = optionValue(words, 'data')
  if (inline.present && inline.value) {
    try {
      Object.assign(merged, JSON.parse(inline.value))
    } catch {
      // the CLI will refuse it
    }
  }
  return merged
}

// The CLI command named by these argument words: its words in lower case, or null when unreadable.
function commandWords(args) {
  const lead = []
  for (const word of args) {
    if (word.text === '--' || word.text.startsWith('-')) break
    const position = lead.length
    if (word.dynamic && (position === 0 || (position === 1 && GROUP_WORDS.has(lead[0])))) return null
    if (word.dynamic) break
    for (const token of word.text.trim().split(/\s+/).filter(Boolean)) {
      if (token.startsWith('-')) break
      lead.push(lower(token))
    }
    if (lead.length >= 2) break
  }
  return lead
}

const isHumanOnly = (lead) => HUMAN_ONLY.some((words) => words.every((word, index) => lead[index] === word))

function commandName(lead) {
  const two = lead.slice(0, 2).join(' ')
  if (lead.length >= 2 && (NO_ACTOR_NEEDED.has(two) || two in WRITES_WITH)) return two
  return lead[0] ?? ''
}

// A word that names a protected file or folder: a record, qms/signers.json, or with `ancestors` a folder
// that holds them (rm -r qms). Returns { target, kind } with kind 'record', 'signers' or 'holds', or null.
function protectedTarget(text, state, { ancestors = false } = {}) {
  if (!text) return null
  if (!state.cwd) {
    // After a cd we could not follow, fall back to the names.
    const named = RECORD_NAMES.exec(text)
    if (named) return { target: text, kind: /signers/i.test(named[0]) ? 'signers' : 'record' }
    return ancestors && /(^|\/)qms\/?$/i.test(text) ? { target: text, kind: 'holds' } : null
  }
  const rel = toPosix(path.relative(state.root, path.resolve(state.cwd, expandHome(text))))
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null
  if (RECORD_DIRS.some((dir) => under(rel, dir))) return { target: rel, kind: 'record' }
  if (isSignersFile(rel)) return { target: rel, kind: 'signers' }
  if (ancestors && (rel === '' || RECORD_DIRS.some((dir) => lower(dir).startsWith(`${lower(rel)}/`)))) return { target: rel || '.', kind: 'holds' }
  return null
}

const PROTECTED_SHELL = { record: RECORD_SHELL, signers: SIGNERS_SHELL, holds: HOLDS_SHELL }

// A quoted glob is a plain name to the shell, but git expands its own pathspecs (git checkout -- '*.mjs').
const isGlob = (word, pathspec = false) => GLOB.test(word.text) && (!word.quoted || pathspec)

// The folder a glob or brace word expands in: everything before the path part that holds the pattern.
export function globFolder(text) {
  const prefix = text.slice(0, GLOB.exec(text)?.index ?? text.length)
  const slash = prefix.lastIndexOf('/')
  if (slash < 0) return '.'
  return slash === 0 ? '/' : prefix.slice(0, slash)
}

// git [its own options] <subcommand> <rest>. `dir` is where -C points, when it does.
function gitParse(args) {
  let i = 0
  let dir = null
  while (i < args.length && args[i].text.startsWith('-')) {
    const text = args[i].text
    if (GIT_VALUE_OPTIONS.has(text)) {
      if (text === '-C' && args[i + 1]) dir = dir ? path.join(dir, args[i + 1].text) : args[i + 1].text
      i += 2
    } else i += 1
  }
  return { sub: args[i]?.text, rest: args.slice(i + 1), dir }
}

// git restore --staged (without --worktree) changes the index only, not a file.
const restoresIndexOnly = (rest) => {
  const flags = rest.map((word) => word.text)
  return flags.some((flag) => flag === '--staged' || flag === '-S') && !flags.some((flag) => flag === '--worktree' || flag === '-W')
}

// git clean -n only lists what it would remove.
const cleansNothing = (rest) => rest.some((word) => word.text === '--dry-run' || /^-[a-zA-Z]*n/.test(word.text))

// Does a git path name the whole tree (., :/, a glob at the top, or a folder above the project)?
function namesWholeTree(word, dir, state) {
  if (/^:(\/|\(top)/.test(word.text)) return true
  const text = isGlob(word, true) ? globFolder(word.text) : word.text
  if (!state.cwd) return text === '.' || text === './'
  const rel = path.relative(state.root, path.resolve(state.cwd, dir ?? '', expandHome(text)))
  return rel === '' || rel.startsWith('..')
}

// The git commands that throw away uncommitted work across the tree, named as the denial will name them,
// or null. They are judged by tier in checkBash (Decision 11 in the build brief: warn and block deny them).
function gitDiscard(args, state) {
  const { sub, rest, dir } = gitParse(args)
  const flags = rest.filter((word) => word.text.startsWith('-')).map((word) => word.text)
  const paths = rest.filter((word) => !word.text.startsWith('-'))
  const forced = (...longs) => flags.some((flag) => flag === '--force' || longs.includes(flag) || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(flag))
  const wholeTree = () => paths.some((word) => namesWholeTree(word, dir, state))
  if (sub === 'reset') return flags.includes('--hard') ? 'git reset --hard' : null
  if (sub === 'stash') {
    const first = rest[0]?.text
    const action = !first || first.startsWith('-') ? 'push' : first
    if (action === 'drop' || action === 'clear') return `git stash ${action}`
    return action === 'push' || action === 'save' ? 'git stash' : null
  }
  if (sub === 'checkout') return forced() ? 'git checkout -f' : wholeTree() ? 'git checkout .' : null
  if (sub === 'switch') return !forced('--discard-changes') ? null : flags.includes('--discard-changes') ? 'git switch --discard-changes' : 'git switch -f'
  if (sub === 'restore') return !restoresIndexOnly(rest) && wholeTree() ? 'git restore .' : null
  if (sub === 'clean') return forced() && !cleansNothing(rest) && (!paths.length || wholeTree()) ? 'git clean -f' : null
  // The rarer spellings (OPEN-ITEMS, CC-08). checkout-index -f overwrites files from the index; with -a, all of
  // them. read-tree -u with -m or --reset rewrites the working tree from a tree. worktree remove --force deletes
  // a working tree with its uncommitted files. stash drop and clear throw away work stashed earlier.
  const shorts = flags.filter((flag) => /^-[^-]/.test(flag)).join('')
  if (sub === 'checkout-index') return forced() && (shorts.includes('a') || flags.includes('--all') || wholeTree()) ? 'git checkout-index -f -a' : null
  if (sub === 'read-tree') return shorts.includes('u') && (shorts.includes('m') || flags.includes('--reset')) && !shorts.includes('n') && !flags.includes('--dry-run') ? 'git read-tree -u' : null
  if (sub === 'worktree' && paths[0]?.text === 'remove') return forced() && paths.slice(1).some((word) => holdsProject(word, dir, state)) ? 'git worktree remove --force' : null
  return null
}

// Is this path the project itself or a folder that holds it (git worktree remove)?
function holdsProject(word, dir, state) {
  if (!state.cwd) return word.text === '.' || word.text === './'
  const target = path.resolve(state.cwd, dir ?? '', expandHome(word.text))
  const rel = path.relative(target, state.root)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// tar -x writes into its -C (or --directory) folder, else the current one. Null when it does not extract.
function tarTarget(args) {
  const texts = args.map((word) => word.text)
  const extracts = texts.some((text) => text === '--extract' || text === '--get' || /^-[A-Za-z]*x/.test(text)) || /^[A-Za-z]*x[A-Za-z]*$/.test(texts[0] ?? '')
  if (!extracts) return null
  let dir = '.'
  texts.forEach((text, i) => {
    if ((text === '-C' || text === '--directory') && texts[i + 1]) dir = texts[i + 1]
    else if (text.startsWith('--directory=')) dir = text.slice('--directory='.length)
    else if (/^-C./.test(text)) dir = text.slice(2)
  })
  return dir
}

// unzip writes into its -d folder, else the current one. Null when it only lists, tests or prints.
function unzipTarget(args) {
  const texts = args.map((word) => word.text)
  if (texts.some((text) => !text.startsWith('-d') && UNZIP_READ_ONLY.test(text))) return null
  let dir = '.'
  texts.forEach((text, i) => {
    if (text === '-d' && texts[i + 1]) dir = texts[i + 1]
    else if (/^-d./.test(text)) dir = text.slice(2)
  })
  return dir
}

// The words of one command that name a file it changes, each as { text, ancestors, glob, sources? }.
// `ancestors` marks a command that also changes what is inside a folder it names (rm -r, git checkout,
// find -delete). `glob` marks a word the shell expands. `sources` marks a copy or a move whose target may be
// a folder that the sources land in (cp a b code/).
function shellWrites(program, args, cmd) {
  const found = []
  const name = base(program)
  const pathspec = name === 'git'
  const entry = (word, ancestors) => ({ text: word.text, ancestors, glob: isGlob(word, pathspec) })
  const add = (words, ancestors = false) => found.push(...words.filter((word) => word?.text).map((word) => entry(word, ancestors)))
  for (const redirect of cmd.redirects) {
    if (!WRITE_REDIRECTS.has(redirect.op)) continue
    if (redirect.op === '>&' && /^(\d+|-)$/.test(redirect.target)) continue
    add([{ text: redirect.target }])
  }
  const operands = args.filter((word) => !word.text.startsWith('-'))
  if (DESTRUCTIVE.has(name)) add(operands, true)
  if (COPIES_INTO.has(name) && operands.length) {
    if (name === 'mv') add(operands.slice(0, -1), true) // a move also removes its sources
    found.push({ ...entry(operands.at(-1), true), sources: operands.slice(0, -1) })
  }
  if (SYNCS_FOLDER.has(name) && operands.length) add([operands.at(-1)], true)
  if (WRITES_ANY_ARG.has(name)) add(operands)
  if (name === 'dd') add(args.filter((word) => word.text.startsWith('of=')).map((word) => ({ ...word, text: word.text.slice('of='.length) })))
  if (IN_PLACE.has(name) && args.some((word) => /^-[a-zA-Z]*i/.test(word.text) || word.text.startsWith('--in-place'))) add(operands)
  if ((name === 'awk' || name === 'gawk') && args.some((word, index) => word.text === '-i' && args[index + 1]?.text === 'inplace')) add(operands)
  if (TARS.has(name)) add([{ text: tarTarget(args) }], true)
  if (name === 'unzip') add([{ text: unzipTarget(args) }], true)
  if (name === 'git') {
    const { sub, rest, dir } = gitParse(args)
    if (GIT_REWRITES.has(sub) && !(sub === 'restore' && restoresIndexOnly(rest)) && !(sub === 'clean' && cleansNothing(rest))) {
      const paths = rest.filter((word) => !word.text.startsWith('-')).map((word) => (dir && !path.isAbsolute(word.text) ? { ...word, text: path.join(dir, word.text) } : word))
      if (sub === 'clean' && !paths.length) paths.push({ text: dir ?? '.' })
      add(paths, true)
    }
  }
  if (name === 'find' && args.some((word) => word.text === '-delete' || ['-exec', '-execdir', '-ok', '-okdir'].includes(word.text))) {
    const starts = []
    for (const word of args) {
      if (word.text.startsWith('-') || word.text === '(' || word.text === '!') break
      starts.push(word)
    }
    add(starts, true)
  }
  return found
}

const expandHome = (text) => text.replace(/^~(?=\/|$)/, os.homedir())
const isFolder = (file) => Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isDirectory())

// $PWD and $HOME at the start of a path are known: the guard follows the working folder as the shell does.
function expandKnown(text, state) {
  const home = text.replace(/^\$(\{HOME\}|HOME)(?=\/|$)/, os.homedir())
  return state.cwd ? home.replace(/^\$(\{PWD\}|PWD)(?=\/|$)/, state.cwd) : home
}

// A copy or a move into a folder that exists writes each source inside it (cp a.mjs code/ writes code/a.mjs).
function landingPlaces(candidate, state) {
  const { text, sources } = candidate
  if (!sources?.length || candidate.glob || !state.cwd || !isFolder(path.resolve(state.cwd, expandHome(text)))) return [candidate]
  return sources.map((source) => {
    const landed = `${text.replace(/\/+$/, '')}/${base(source.text.replace(/\/+$/, ''))}`
    return { text: landed, ancestors: true, glob: isGlob(source) }
  })
}

// A record, qms/signers.json or a generated file written through the shell is denied here. Any other file
// in the project is kept in out.writes as { rel, folder, glob }, so checkBash can apply the governed-file
// rule an Edit would get; `folder` is set when the command changes a whole folder that exists, and then
// covers every file inside. A glob or brace word counts as the whole folder it expands in.
function reportWrites(candidates, state, out) {
  for (const candidate of candidates.flatMap((item) => landingPlaces(item, state))) {
    const pattern = candidate.glob ? expandKnown(candidate.text, state) : null
    const text = pattern === null ? expandKnown(candidate.text, state) : globFolder(pattern)
    const ancestors = candidate.ancestors || pattern !== null
    const note = pattern === null ? '' : `\n${GLOB_NOTE(candidate.text, text)}`
    const hit = protectedTarget(text, state, { ancestors })
    if (hit) {
      out.deny.push(PROTECTED_SHELL[hit.kind](hit.target) + note)
      continue
    }
    if (!state.cwd) continue // after a cd we could not follow, only the protected names can be read
    const rel = projectPath(state.root, expandHome(text), state.cwd)
    if (!rel) continue
    // projectPath follows links: a link that leads to a record or to qms/signers.json is that file.
    const linked = protectedTarget(rel, { ...state, cwd: state.root }, { ancestors })
    if (linked) {
      out.deny.push(PROTECTED_SHELL[linked.kind](linked.target) + note)
      continue
    }
    const generated = GENERATED.find((item) => under(rel, item.dir) || (ancestors && lower(item.dir).startsWith(`${lower(rel)}/`)))
    if (generated) out.deny.push(GENERATED_SHELL(rel, generated) + note)
    else out.writes.push({ rel, folder: ancestors && isFolder(path.join(state.root, rel)), note })
  }
}

// The writes of one command. A git command that throws away uncommitted work across the tree is kept apart
// in out.discards with what it would write, because its rule depends on the tier (checkBash).
function commandWrites(program, args, cmd, state, out) {
  const discard = base(program) === 'git' ? gitDiscard(args, state) : null
  if (!discard) {
    reportWrites(shellWrites(program, args, cmd), state, out)
    return
  }
  const writes = { deny: [], warn: [], writes: [] }
  reportWrites(shellWrites(program, args, cmd), state, writes)
  out.discards.push({ command: discard, ...writes })
}

// Code handed to an interpreter: scan its text for the shapes a pattern can catch.
function scanCode(text, out) {
  if (!text) return
  const sign = SIGN_IN_TEXT.exec(text)
  if (sign) out.deny.push(humanOnlyDenied(lower(sign[1]).split(/[\s,'"`[\]]+/)))
  const writer = ENGINE_WRITERS.exec(text)
  if (writer && /franken|lib\/|\.mjs/.test(text)) out.deny.push(ENGINE_BYPASS(writer[1]))
  const names = RECORD_NAMES.exec(text)
  if (names && WRITE_API.test(text)) out.deny.push(/signers/i.test(names[0]) ? SIGNERS_SHELL(names[0]) : RECORD_SHELL(names[0]))
}

// xargs among the words before `end`, and the token its -I, -i, -J or --replace swaps for each input.
function xargsInfo(words, end) {
  const at = words.slice(0, end).findIndex((word) => base(word.text) === 'xargs')
  if (at < 0) return null
  let replace = null
  for (let i = at + 1; i < end; i += 1) {
    const text = words[i].text
    if (text === '-I' || text === '-J') replace = words[i + 1]?.text ?? null
    else if (/^-[IJ]./.test(text)) replace = text.slice(2)
    else if (text === '-i' || text === '--replace') replace = '{}'
    else if (/^-i./.test(text)) replace = text.slice(2)
    else if (text.startsWith('--replace=')) replace = text.slice('--replace='.length)
  }
  return { replace }
}

// The words xargs hands to its program, when the guard can see them: printed by echo or printf on the left
// of the pipe, or given as a here-string or here-document. Null when they come from anything else.
function xargsFeed(cmd, commands) {
  const texts = [...cmd.herestrings, ...cmd.heredocs]
  if (cmd.pipedFrom !== null) {
    const [printer, ...printed] = commands[cmd.pipedFrom].words
    if (!PRINTERS.has(base(printer?.text ?? '')) || printed.some((word) => word.dynamic)) return null
    if (printed[0] && (/^-[neE]+$/.test(printed[0].text) || (base(printer.text) === 'printf' && printed[0].text.includes('%')))) printed.shift()
    texts.push(...printed.map((word) => word.text))
  } else if (!texts.length) return null
  return texts.join(' ').split(/\s+/).filter(Boolean).map((text) => ({ text, dynamic: false, quoted: false }))
}

// The arguments the CLI will get when xargs runs it: its own words plus what xargs feeds it. Null (and a
// denial) when xargs supplies the command name from input the guard cannot read.
function cliArguments(args, words, index, cmd, commands, out) {
  const xargs = xargsInfo(words, index)
  if (!xargs) return args
  const fed = xargsFeed(cmd, commands)
  if (fed === null) {
    const own = commandWords(args)
    const replaced = xargs.replace !== null && args.slice(0, 2).some((word) => word.text.includes(xargs.replace))
    if (replaced || own === null || !own.length || (own.length === 1 && GROUP_WORDS.has(own[0]))) {
      out.deny.push(SIGN_UNREADABLE('xargs supplies the command words from input the guard cannot see'))
      return null
    }
    return args
  }
  if (xargs.replace === null) return [...args, ...fed]
  const at = args.findIndex((word) => word.text.includes(xargs.replace))
  return at < 0 ? args : [...args.slice(0, at), ...fed, ...args.slice(at + 1)]
}

function frankenCall(args, cmd, state, out, inline) {
  const lead = commandWords(args)
  if (lead === null) {
    out.deny.push(SIGN_UNREADABLE(NAME_DYNAMIC))
    return
  }
  if (isHumanOnly(lead)) {
    out.deny.push(humanOnlyDenied(lead))
    return
  }
  // evidence run hands the words after "--" to a shell: read them as a command too.
  const dashdash = args.findIndex((word) => word.text === '--')
  if (lead[0] === 'evidence' && lead[1] === 'run' && dashdash >= 0) {
    analyze(args.slice(dashdash + 1).map((word) => word.text).join(' '), { ...state, cwd: state.root }, out)
  }
  const before = dashdash < 0 ? args : args.slice(0, dashdash)
  if (!lead.length || lead[0] === 'help' || lead[0] === 'version' || before.some((word) => word.text === '--help' || word.text === '-h')) return
  const data = dataOptions(before, state.cwd ?? state.root)
  outWrites(lead, before, data, state, out, inline)
  const name = commandName(lead)
  const switchOption = WRITES_WITH[name]
  const writes = switchOption ? optionValue(before, switchOption).present || data[switchOption] === true : !NO_ACTOR_NEEDED.has(name)
  if (!writes) return

  // Who the CLI will record: --actor (or --data's actor) wins over FRANKEN_ACTOR (lib/actor.mjs).
  const flag = optionValue(before, 'actor')
  let actor = null
  if (flag.present) actor = { value: flag.value, dynamic: flag.dynamic }
  else if (typeof data.actor === 'string') actor = { value: data.actor, dynamic: false }
  else actor = inline.FRANKEN_ACTOR ?? state.env.FRANKEN_ACTOR ?? null

  const agentType = state.agentType
  const subagent = Boolean(agentType)
  const expected = subagent ? `agent:${agentType}` : MAIN_ACTOR
  if (subagent) {
    const problem = orgAgentProblem(state.root, agentType)
    if (problem) {
      out.deny.push(NOT_AN_ORG_AGENT(name, agentType, problem))
      return
    }
  }
  if (!actor || actor.value === undefined || actor.value === '') {
    out.deny.push(NEEDS_ACTOR(name, expected))
    return
  }
  if (actor.dynamic) {
    out.deny.push(ACTOR_DYNAMIC(name, expected))
    return
  }
  if (!ACTOR_REF.test(actor.value)) {
    out.deny.push(`${NEEDS_ACTOR(name, expected)}\n"${actor.value}" is not an actor: use agent:<id> with a lowercase id.`)
    return
  }
  if (subagent && actor.value !== expected) out.deny.push(WRONG_SUBAGENT_ACTOR(name, actor.value, expected))
  // The hook cannot tell the main session from a workflow agent whose hook input carries no agent_type
  // (undocumented), so in the main session another actor is a warning, not a denial.
  else if (!subagent && actor.value !== MAIN_ACTOR) out.warn.push(MAIN_ACTOR_NOTE(name, actor.value))
}

// The project folder at or above `dir`, as the CLI finds its root (lib/paths.mjs findRoot), or null.
function projectAt(dir) {
  for (let current = dir; ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, FILES.project))) return current
    if (path.dirname(current) === current) return null
  }
}

// --out names what the command writes (a file; a whole folder for demo), and these commands need no actor and
// no change, so it is read like a redirect target. A relative --out is read from the root the CLI will use:
// FRANKEN_ROOT, else the project the command runs in.
function outWrites(lead, before, data, state, out, inline) {
  const targets = optionValues(before, 'out').filter((target) => target.value !== undefined && target.value !== '')
  if (typeof data.out === 'string' && data.out) targets.push({ value: data.out, dynamic: false })
  if (!targets.length) return
  const forced = inline.FRANKEN_ROOT ?? state.env.FRANKEN_ROOT ?? null
  let cliRoot
  if (forced && forced.value) cliRoot = forced.dynamic ? null : realpath(path.resolve(state.cwd ?? state.root, expandHome(forced.value)))
  else cliRoot = state.cwd ? projectAt(state.cwd) ?? state.cwd : null
  const folder = lead[0] === 'demo'
  for (const target of targets) {
    const candidate = { text: target.value, ancestors: folder, glob: false }
    reportWrites([candidate], { ...state, cwd: cliRoot }, out)
    // A root in another project (FRANKEN_ROOT=../other): its records and generated files are protected too.
    if (cliRoot && cliRoot !== state.root && fs.existsSync(path.join(cliRoot, FILES.project))) {
      const other = { deny: [], warn: [], writes: [] }
      reportWrites([candidate], { ...state, root: cliRoot, cwd: cliRoot }, other)
      out.deny.push(...other.deny)
    }
  }
}

// A subagent records work only as an active agent of the org. Without an org/agents folder there is no
// roster to check against, and the name alone is required to match.
function orgAgentProblem(root, agentType) {
  if (!AGENT_ID.test(agentType)) return `is not an agent of the org (${DIRS.agents}/)`
  const dir = path.join(root, DIRS.agents)
  if (!fs.existsSync(dir)) return null
  const file = path.join(dir, `${agentType}.json`)
  if (!fs.existsSync(file)) return `is not an agent of the org (no ${DIRS.agents}/${agentType}.json)`
  try {
    const status = JSON.parse(fs.readFileSync(file, 'utf8')).status
    if (status === 'suspended' || status === 'retired') return `is ${status}`
  } catch {
    return null // a broken definition is for ./franken check to report
  }
  return null
}

// Strip keywords, assignments and wrappers in front of the program. Returns the program's index and the
// environment assignments that apply to it.
function unwrap(words) {
  const inline = {}
  let i = 0
  const takeAssignments = () => {
    while (i < words.length) {
      const match = ASSIGNMENT.exec(words[i].text)
      if (!match) break
      inline[match[1]] = { value: match[2], dynamic: words[i].dynamic }
      i += 1
    }
  }
  while (i < words.length && KEYWORDS.has(words[i].text)) i += 1
  takeAssignments()
  while (i < words.length && WRAPPERS.has(base(words[i].text))) {
    // Skip the wrapper's own options and values up to the next word that is a program we know how to read.
    let j = i + 1
    while (j < words.length) {
      const text = words[j].text
      const match = ASSIGNMENT.exec(text)
      if (match && !text.startsWith('-')) inline[match[1]] = { value: match[2], dynamic: words[j].dynamic }
      else if (isFrankenProgram(text) || SHELLS.has(base(text)) || INTERPRETERS.has(base(text)) || WRAPPERS.has(base(text)) || base(text) === 'eval') break
      j += 1
    }
    if (j >= words.length) return { index: i, inline, opaque: true }
    i = j
  }
  return { index: i, inline, opaque: false }
}

function analyzeCommand(cmd, commands, state, out) {
  const words = cmd.words
  for (const inner of cmd.nested) analyze(inner, state, out)
  if (!words.length) {
    reportWrites(shellWrites('', [], cmd), state, out)
    return
  }
  // Anywhere in the line, a franken program followed by a human-only command is refused (find -exec, xargs,
  // npm exec franken -- ...).
  words.forEach((word, index) => {
    if (!isFrankenProgram(word.text, state.cwd)) return
    const rest = words.slice(index + 1)
    const lead = commandWords(rest[0]?.text === '--' ? rest.slice(1) : rest)
    if (lead && isHumanOnly(lead)) out.deny.push(humanOnlyDenied(lead))
  })

  const { index, inline, opaque } = unwrap(words)
  const first = words[index]
  if (!first) {
    // Only assignments: they change an already exported variable (FRANKEN_ACTOR=... on its own line).
    for (const [name, value] of Object.entries(inline)) if (name in state.env) state.env[name] = value
    return
  }
  const program = first.text
  const args = words.slice(index + 1)
  const name = base(program)
  // F=./franken; $F sign ...: the program is a variable, but the words after it are a human-only command.
  if (first.dynamic) {
    const lead = commandWords(args)
    if (lead && isHumanOnly(lead)) out.deny.push(humanOnlyDenied(lead))
  }
  // A link to the CLI that already exists is the CLI (ln -s franken f; then ./f note ...).
  const linked = !first.dynamic && !isFrankenProgram(program, state.cwd ?? undefined) && program.includes('/') && Boolean(state.cwd) && isFrankenProgram(realpath(path.resolve(state.cwd, expandHome(program))))
  // ./frank*n sign CR-0001, or ./f sign CR-0001 where f is a copy or a link made in the same command: the
  // shell runs the CLI, but the name does not say so. A human-only command after such a program is refused.
  if (!first.dynamic && !linked && !isFrankenProgram(program, state.cwd ?? undefined) && !READERS.has(name) && (isGlob(first) || program.includes('/'))) {
    const lead = commandWords(args)
    if (lead && isHumanOnly(lead) && (isGlob(first) || lead[0] !== 'sign' || RECORD_ID_WORD.test(lead[1] ?? ''))) out.deny.push(SIGN_UNREADABLE(PROGRAM_HIDDEN))
  }

  if (opaque) {
    // A wrapper with no program we can read: a -c, -S or --command string is a command line of its own.
    words.forEach((word, i) => {
      if (['-c', '-S', '--command', '--split-string'].includes(word.text) && words[i + 1]) analyze(words[i + 1].text, state, out)
    })
    if (base(words[index].text) === 'watch') analyze(args.filter((word) => !word.text.startsWith('-')).map((word) => word.text).join(' '), state, out)
    // sudo rm -rf qms: the wrapped program is somewhere after the wrapper's options. Try each file-changing
    // one, with what xargs feeds it (echo code | xargs rm -rf).
    words.forEach((word, i) => {
      if (i <= index || !FILE_CHANGERS.has(base(word.text))) return
      const xargs = xargsInfo(words, i)
      const fed = xargs ? xargsFeed(cmd, commands) ?? [] : []
      commandWrites(word.text, [...words.slice(i + 1), ...fed], { redirects: [] }, state, out)
    })
  }
  commandWrites(program, args, cmd, state, out)

  if (name === 'cd' || name === 'pushd') {
    const target = args.find((word) => !word.text.startsWith('-'))
    if (!target) state.cwd = os.homedir()
    else state.cwd = target.dynamic ? null : path.resolve(state.cwd ?? state.root, target.text.replace(/^~(?=\/|$)/, os.homedir()))
    return
  }
  if (name === 'export' || name === 'declare' || name === 'typeset') {
    for (const word of args) {
      const match = ASSIGNMENT.exec(word.text)
      if (match) state.env[match[1]] = { value: match[2], dynamic: word.dynamic }
    }
    return
  }
  if (name === 'unset') {
    for (const word of args) state.env[word.text] = null
    return
  }
  if (name === 'alias') {
    for (const word of args) scanCode(word.text.slice(word.text.indexOf('=') + 1), out)
    return
  }
  if (name === 'eval') {
    analyze(args.map((word) => word.text).join(' '), { ...state, env: { ...state.env, ...inline } }, out)
    return
  }
  if (linked || isFrankenProgram(program, state.cwd ?? undefined)) {
    const cliArgs = cliArguments(args, words, index, cmd, commands, out)
    if (cliArgs) frankenCall(cliArgs, cmd, state, out, inline)
    return
  }
  if (SHELLS.has(name)) {
    const nestedState = { ...state, env: { ...state.env, ...inline } }
    const flagIndex = args.findIndex((word) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(word.text))
    if (flagIndex >= 0) {
      analyze(args[flagIndex + 1]?.text ?? '', nestedState, out)
      return
    }
    const script = args.find((word) => !word.text.startsWith('-') && !(name === 'busybox' && SHELLS.has(word.text)))
    if (script && isFrankenProgram(script.text)) {
      frankenCall(args.slice(args.indexOf(script) + 1), cmd, nestedState, out, inline)
      return
    }
    if (!script) {
      // The shell reads its commands from stdin: a here-document, a here-string, or the left side of a pipe.
      for (const text of [...cmd.heredocs, ...cmd.herestrings]) analyze(text, nestedState, out)
      if (cmd.pipedFrom !== null) {
        const feeder = commands[cmd.pipedFrom]
        analyze(feeder.words.slice(1).map((word) => word.text).join(' '), nestedState, out)
        for (const text of feeder.heredocs) analyze(text, nestedState, out)
      }
    }
    return
  }
  if (INTERPRETERS.has(name.replace(/[\d.]+$/, '')) || INTERPRETERS.has(name)) {
    const cli = args.findIndex((word) => isFrankenProgram(word.text, state.cwd ?? undefined))
    if (cli >= 0 && args.slice(0, cli).every((word) => word.text.startsWith('-'))) {
      const cliArgs = cliArguments(args.slice(cli + 1), words, index, cmd, commands, out)
      if (cliArgs) frankenCall(cliArgs, cmd, state, out, inline)
      return
    }
    // node tools/franken/cli.m* sign ..., or node <a link to cli.mjs> sign ...: the script is spelled with a glob
    // or is the CLI under another name. A human-only command after it is refused, as after ./frank*n.
    const scriptAt = args.findIndex((word) => !word.text.startsWith('-'))
    const script = args[scriptAt]
    if (script && !script.dynamic && (isGlob(script) || (state.cwd && isFrankenProgram(realpath(path.resolve(state.cwd, expandHome(script.text))))))) {
      const lead = commandWords(args.slice(scriptAt + 1))
      if (lead && isHumanOnly(lead)) out.deny.push(SIGN_UNREADABLE(PROGRAM_HIDDEN))
    }
    for (const text of [...args.map((word) => word.text), ...cmd.heredocs, ...cmd.herestrings]) scanCode(text, out)
  }
}

// Read one command line and add what it finds to out.deny, out.warn, out.writes (project files it changes
// that are neither records nor generated) and out.discards (git commands that throw away uncommitted work
// across the tree). `state` carries the working folder and the exported environment from one command to
// the next, as the shell would.
export function analyze(source, state, out = { deny: [], warn: [], writes: [], discards: [] }) {
  if ((state.depth ?? 0) > MAX_NESTING) {
    const sign = SIGN_IN_TEXT.exec(source)
    if (sign) out.deny.push(SIGN_UNREADABLE('it nests shells too deeply to read'))
    return out
  }
  // A copy: what a nested command line exports or where it cds stays inside it, as in a subshell.
  const inner = { ...state, env: { ...state.env }, depth: (state.depth ?? 0) + 1 }
  const commands = parseShell(source)
  for (const cmd of commands) analyzeCommand(cmd, commands, inner, out)
  return out
}

export async function checkBash(input, root, env) {
  const command = input.tool_input?.command
  if (typeof command !== 'string' || !command.trim()) return { decision: 'allow' }
  const startEnv = {}
  if (env.FRANKEN_ACTOR !== undefined) startEnv.FRANKEN_ACTOR = { value: env.FRANKEN_ACTOR, dynamic: false }
  if (env.FRANKEN_ROOT) startEnv.FRANKEN_ROOT = { value: env.FRANKEN_ROOT, dynamic: false }
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : root
  const out = analyze(command, { root, cwd: realpath(cwd), env: startEnv, agentType: typeof input.agent_type === 'string' && input.agent_type ? input.agent_type : null })
  // A command that throws away uncommitted work across the tree is denied where edit_guard warns or blocks.
  // Where it is off, it is judged by what it writes, like any other command.
  if (out.discards.length) {
    const guard = await editGuard(root)
    for (const discard of out.discards) {
      if (guard.error) out.deny.push(CONFIG_UNREADABLE(`"${discard.command}"`, guard.error))
      else if (guard.mode !== 'off') out.deny.push(DISCARD_DENIED(discard.command, guard.tier, guard.mode))
      else {
        out.deny.push(...discard.deny)
        out.warn.push(...discard.warn)
        out.writes.push(...discard.writes)
      }
    }
  }
  // A governed file written through the shell gets the rule an Edit of it would get. A folder changed as a
  // whole (rm -r, mv, find -delete, git checkout or clean, rsync, cp -r, tar -x, unzip) changes every
  // governed file in it.
  const seen = new Set()
  for (const { rel, folder, note = '' } of out.writes) {
    const key = `${folder ? 'folder' : 'file'}:${rel}`
    if (seen.has(key)) continue
    seen.add(key)
    // Each write on its own, so a config that cannot be read denies it without dropping what was found above.
    const result = folder
      ? await governedSafely(root, () => listScopeFiles(root, [rel]), env, { folder: rel })
      : await governedSafely(root, [rel], env)
    if (result.decision === 'deny') out.deny.push(result.reason + note)
    if (result.decision === 'warn') out.warn.push(result.message + note)
  }
  const deny = [...new Set(out.deny)]
  if (deny.length) return { decision: 'deny', reason: deny.join('\n\n') }
  const warn = [...new Set(out.warn)]
  if (warn.length) return { decision: 'warn', message: warn.join('\n') }
  return { decision: 'allow' }
}

// ---------------------------------------------------------------------------------------------------------

// `meta.truncated` says the input was too large to read whole (common.mjs); `meta.head` is its start.
export async function decide(input, env = process.env, { truncated = false, head = '' } = {}) {
  if (truncated) return tooLarge(head, env)
  if (!input || input.hook_event_name && input.hook_event_name !== 'PreToolUse') return { decision: 'allow' }
  const root = projectRoot(input, env)
  if (!root) return { decision: 'allow' }
  if (EDIT_TOOLS.includes(input.tool_name)) {
    try {
      return await checkEdit(input, root, env)
    } catch (error) {
      return { decision: 'deny', reason: GUARD_EDIT_ERROR(error) }
    }
  }
  if (input.tool_name === 'Bash') {
    try {
      return await checkBash(input, root, env)
    } catch (error) {
      const command = String(input.tool_input?.command ?? '')
      if (SIGN_IN_TEXT.test(command) || RECORD_NAMES.test(command)) return { decision: 'deny', reason: GUARD_ERROR(error) }
      throw error // read-only commands keep working: common.mjs lets the call through with a note
    }
  }
  return { decision: 'allow' }
}

const BYTES_PER_MIB = 1024 * 1024
const MS_PER_SECOND = 1000
// Could this call write, as far as the guard can tell? An edit, a write or a shell command, or a tool whose name
// cannot be read, in a frankenrepo project. Read from the parsed input, or from the start of its text.
function couldWrite({ input, head }, env) {
  const tool = (typeof input?.tool_name === 'string' ? input.tool_name : null) ?? /"tool_name"\s*:\s*"([^"\\]+)"/.exec(head)?.[1] ?? null
  const cwd = (typeof input?.cwd === 'string' ? input.cwd : null) ?? /"cwd"\s*:\s*"([^"\\]+)"/.exec(head)?.[1]
  if (!projectRoot(cwd ? { cwd } : {}, env)) return { tool, writes: false }
  return { tool, writes: !tool || EDIT_TOOLS.includes(tool) || tool === 'Bash' }
}

// Input over the size the hook reads: an edit, a write or a shell command cannot be judged, so it is denied.
// Another tool goes ahead: the guard does not judge it anyway.
function tooLarge(head, env) {
  const { tool, writes } = couldWrite({ input: null, head }, env)
  if (!writes) return { decision: 'allow' }
  return { decision: 'deny', reason: INPUT_TOO_LARGE(tool, MAX_STDIN_BYTES / BYTES_PER_MIB) }
}

// The guard ran out of time (common.mjs, SELF_TIMEOUT_MS) before it decided: a call that could write is denied,
// any other goes ahead. A decision already made is never changed by the timer.
export function timedOut(seen, env = process.env) {
  const { tool, writes } = couldWrite(seen, env)
  if (!writes) return { exitCode: EXIT_ALLOW, stderr: `frankenrepo guard: gave up after ${SELF_TIMEOUT_MS / MS_PER_SECOND} s on a ${tool} call, which it does not judge, and allowed it.` }
  return { exitCode: EXIT_DENY, stderr: `frankenrepo guard: it could not finish judging this ${tool ?? 'tool'} call within ${SELF_TIMEOUT_MS / MS_PER_SECOND} s, and it refuses a write it cannot judge. Try again when the machine is less busy, or make the call smaller (put long data in a file and give the command its name).` }
}

// A denial exits 2 with the reason on stderr (shown to the model). A warning allows the call and says why,
// to the person (systemMessage) and to the model (additionalContext). It never sets permissionDecision to
// "allow", so the normal permission prompt still applies.
export function render(result) {
  if (result.decision === 'deny') return { exitCode: EXIT_DENY, stderr: `frankenrepo guard: ${result.reason}` }
  if (result.decision === 'warn') {
    const message = `frankenrepo guard: ${result.message}`
    return { stdout: JSON.stringify({ systemMessage: message, hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: message } }) }
  }
  return {}
}

const invokedDirectly = process.argv[1] && realpath(process.argv[1]) === realpath(fileURLToPath(import.meta.url))
if (invokedDirectly) runHook('guard', async (input, meta) => render(await decide(input, process.env, meta)), { onTimeout: (seen) => timedOut(seen) })
