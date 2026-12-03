// guardrails: the Claude Code hooks and deny rules in .claude/settings.json are in place. The settings exist
// wherever the project ships the hooks, they parse,
// every hook command points at a file that exists, each frankenrepo hook is wired to its event, the deny
// rules for the records, qms/signers.json, the signing commands and the commands that decide who may sign
// are there, and the allow list stays read-only.
// This checks the configuration a session starts with. It cannot see a user's own ~/.claude settings or a
// session started with hooks disabled, and the hooks themselves are a backstop (tools/franken/hooks/guard.mjs).
import fs from 'node:fs'
import path from 'node:path'

export const SETTINGS = '.claude/settings.json'
const LOCAL_SETTINGS = '.claude/settings.local.json'
const HOOKS_DIR = 'tools/franken/hooks'

// Each frankenrepo hook, the events it must run on, and for PreToolUse the tools it must see.
export const REQUIRED_HOOKS = [
  { script: `${HOOKS_DIR}/guard.mjs`, event: 'PreToolUse', tools: ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash'] },
  { script: `${HOOKS_DIR}/usage.mjs`, event: 'SubagentStop' },
  { script: `${HOOKS_DIR}/usage.mjs`, event: 'Stop' },
  { script: `${HOOKS_DIR}/session-start.mjs`, event: 'SessionStart' },
]

export const REQUIRED_DENY = [
  'Edit(/qms/change-control/**)',
  'Edit(/qms/human-record/**)',
  'Edit(/qms/telemetry/**)',
  // Who may sign is decided by a human at a terminal (signer add, signer key), never by an agent's edit.
  'Edit(/qms/signers.json)',
  'Bash(./franken sign *)',
  'Bash(./franken human say *)',
  'Bash(./franken human attest *)',
  'Bash(./franken refs verify *)',
  // Deciding who may sign is a human act (qms/signers.json).
  'Bash(./franken signer add *)',
  'Bash(./franken signer key *)',
]

// Allow rules wider than this list of read-only commands defeat the point of asking.
const BROAD_ALLOW = /^(Bash|Edit|Write|MultiEdit|NotebookEdit)(\((\*|\*\*|\/\*\*|\.\/franken ?\*|\.\/franken:\*|franken ?\*)\))?$/
const SIGNING_WORDS = /\b(sign|human say|human attest|refs verify|signer add|signer key)\b(?!-)/
const RECORD_PATHS = /qms\/(change-control|human-record|telemetry)/
const SIGNERS_PATH = /qms\/signers\.json/
const WRITING_ALLOW = /^Bash\(\.\/franken (?!(status|list|show|gate|next|verify|check|state|help|signer list|refs list|refs check|human list|agents list|agents check|workflows list|workflows check)(\)| \*\)| --json\)))/

function readSettings(root, file, problems, { required }) {
  const absolute = path.join(root, file)
  if (!fs.existsSync(absolute)) {
    if (required) problems.push({ level: 'error', code: 'guardrails-missing', where: file, message: `missing, so Claude Code sessions here run without the hooks in ${HOOKS_DIR}/. Restore it from the frankenrepo template.` })
    return null
  }
  try {
    const value = JSON.parse(fs.readFileSync(absolute, 'utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
    problems.push({ level: 'error', code: 'guardrails-invalid', where: file, message: 'must be a JSON object.' })
  } catch (error) {
    problems.push({ level: 'error', code: 'guardrails-invalid', where: file, message: `is not valid JSON: ${error.message}` })
  }
  return null
}

// The file a hook command runs: the path after $CLAUDE_PROJECT_DIR, else the first word that looks like a script.
export function hookScript(command) {
  const text = String(command ?? '')
  const anchored = /\$\{?CLAUDE_PROJECT_DIR\}?"?\/([^\s"']+)/.exec(text)
  if (anchored) return { path: anchored[1], anchored: true }
  const script = text.split(/\s+/).map((word) => word.replace(/^["']|["']$/g, '')).find((word) => /\.(m?js|cjs|sh|py)$/.test(word))
  return script ? { path: script, anchored: false } : null
}

// A hook matcher is a regular expression over the tool name; empty or "*" matches every tool.
function matcherCovers(matcher, tool) {
  if (matcher === undefined || matcher === '' || matcher === '*') return true
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool)
  } catch {
    return false
  }
}

function hookEntries(settings) {
  const entries = []
  for (const [event, groups] of Object.entries(settings.hooks ?? {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) entries.push({ event, matcher: group.matcher, hook })
    }
  }
  return entries
}

export function guardrailProblems(root) {
  const problems = []
  const add = (level, code, message, where = SETTINGS) => problems.push({ level, code, where, message })
  // Settings are required where the project ships the hooks (the template and every project made from it).
  // A folder with neither is not set up for Claude Code, and there is nothing to check.
  const shipsHooks = fs.existsSync(path.join(root, HOOKS_DIR)) || fs.existsSync(path.join(root, '.claude'))
  const settings = readSettings(root, SETTINGS, problems, { required: shipsHooks })
  const local = readSettings(root, LOCAL_SETTINGS, problems, { required: false })
  if (local?.disableAllHooks === true) add('warn', 'guardrails-disabled', 'sets "disableAllHooks": true, so the guard does not run in sessions on this machine.', LOCAL_SETTINGS)
  if (!settings) return problems
  if (settings.disableAllHooks === true) add('error', 'guardrails-disabled', '"disableAllHooks": true turns the guard off. Remove it.')

  const entries = hookEntries(settings)
  for (const { event, hook } of entries) {
    if (hook?.type !== 'command') continue
    const script = hookScript(hook.command)
    if (!script) continue
    if (!fs.existsSync(path.join(root, script.path))) add('error', 'guardrails-hook-missing', `the ${event} hook runs ${script.path}, which does not exist.`)
    else if (!script.anchored && script.path.startsWith(HOOKS_DIR)) add('warn', 'guardrails-hook-path', `the ${event} hook runs ${script.path} relative to the current folder; anchor it with "$CLAUDE_PROJECT_DIR" so it works from any folder.`)
  }
  for (const required of REQUIRED_HOOKS) {
    const wired = entries.filter(({ event, hook }) => event === required.event && hook?.type === 'command' && hookScript(hook.command)?.path === required.script)
    if (!wired.length) {
      add('error', 'guardrails-hook-unwired', `${required.script} is not wired to ${required.event}.`)
      continue
    }
    for (const tool of required.tools ?? []) {
      if (!wired.some(({ matcher }) => matcherCovers(matcher, tool))) add('error', 'guardrails-hook-unwired', `${required.script} on ${required.event} does not match the ${tool} tool.`)
    }
  }

  const deny = Array.isArray(settings.permissions?.deny) ? settings.permissions.deny : []
  for (const rule of REQUIRED_DENY) if (!deny.includes(rule)) add('error', 'guardrails-deny-missing', `permissions.deny lacks "${rule}".`)
  const allow = Array.isArray(settings.permissions?.allow) ? settings.permissions.allow : []
  for (const rule of allow) {
    if (typeof rule !== 'string') continue
    if (BROAD_ALLOW.test(rule)) add('error', 'guardrails-allow-broad', `permissions.allow has "${rule}", which is broader than the read-only commands. Allow named read-only commands only.`)
    else if (/franken|cli\.mjs/.test(rule) && SIGNING_WORDS.test(rule)) add('error', 'guardrails-allow-signing', `permissions.allow has "${rule}". Signing, and deciding who may sign, is for a human at a terminal; never allow it.`)
    else if (RECORD_PATHS.test(rule)) add('error', 'guardrails-allow-records', `permissions.allow has "${rule}". Records are written by the engine only.`)
    else if (SIGNERS_PATH.test(rule)) add('error', 'guardrails-allow-signers', `permissions.allow has "${rule}". Who may sign is changed only by a human at a terminal (./franken signer add, ./franken signer key); never allow it.`)
    else if (WRITING_ALLOW.test(rule)) add('warn', 'guardrails-allow-writes', `permissions.allow has "${rule}", a command that can write. Keep the allow list to read-only commands.`)
  }
  return problems
}

export default {
  name: 'guardrails',
  // Checks the tree's data against the rules: run by whichever engine runs check, also the base engine in CI.
  kind: 'data',
  run(ctx) {
    return guardrailProblems(ctx.root)
  },
}
