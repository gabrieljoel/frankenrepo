#!/usr/bin/env node
// The session-start hook (wired in .claude/settings.json): prints a short status that Claude Code adds to
// the new session's context. The tier, the open changes, what waits for an agent, what waits for a human,
// and the reminder to say who you are. It reads the same derived state as ./franken status and the
// control room (lib/state.mjs), so it never disagrees with them. It fails open: if the state cannot be
// built it says so in one line and the session starts anyway.
//
// It also gives the session its seat. The session a human drives is agent:chief-of-staff (CLAUDE.md rule 3), and
// this hook is what hands it that definition: the instructions and the never-list of org/agents/chief-of-staff.json.
// Claude Code adds a SessionStart hook's plain stdout to the session's context (code.claude.com/docs/en/hooks,
// "SessionStart"). The `agent` setting in .claude/settings.json was not used: it replaces Claude Code's system
// prompt and puts the agent's tool list on the main session (code.claude.com/docs/en/sub-agents), which would take
// Agent, Skill, Workflow, Edit and Write away from the session that has to start directors and run workflows.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { visible } from '../lib/text.mjs'
import { projectRoot, realpath, runHook } from './common.mjs'

const MAX_LISTED = 5 // per list; the rest is one "and N more" line, so the context stays short
const TITLE_CHARS = 60
const HUMAN_PRIORITIES = ['alert', 'action']
// The id of the session a human drives (CLAUDE.md rule 3; hooks/usage.mjs MAIN_AGENT and the guard use the same).
export const MAIN_AGENT = 'chief-of-staff'
const MAIN_AGENT_FILE = `org/agents/${MAIN_AGENT}.json`
// Claude Code caps a hook's plain stdout at 10,000 characters; past that Claude sees only a 2,000-character
// preview (code.claude.com/docs/en/hooks, "a hook's ... plain stdout, are capped at 10,000 characters").
export const CONTEXT_LIMIT = 10_000

// Stored text (titles, inbox lines) is shown through visible() (lib/text.mjs, CONTRACT C2), so a control or bidi
// character in a record cannot redraw what the session reads.
const clip = (text, length = TITLE_CHARS) => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return visible(flat.length > length ? `${flat.slice(0, length - 1)}…` : flat)
}

function listed(lines) {
  const shown = lines.slice(0, MAX_LISTED)
  if (lines.length > shown.length) shown.push(`  and ${lines.length - shown.length} more (./franken status)`)
  return shown
}

const ACTOR_REMINDER = (env) =>
  [
    'Say who you are: CLI calls that write run as FRANKEN_ACTOR=agent:<your id> FRANKEN_MODEL=<model id> (CLAUDE.md rule 3).',
    `This session is agent:${MAIN_AGENT}; a subagent uses its own name.${env.FRANKEN_ACTOR ? ` FRANKEN_ACTOR is set to ${env.FRANKEN_ACTOR} here.` : ''} Agents never sign.`,
  ].join(' ')

// The status as lines of text, from a state built by buildState (lib/state.mjs).
export function statusLines(state, env = process.env) {
  const project = state.project
  const tier = state.tiers.find((item) => item.current)
  const lines = [`frankenrepo: ${visible(project.title || project.name)}, tier ${project.tier} (${project.tier_name}), stage ${project.stage}. Hand edits to governed files: ${tier?.enforcement?.edit_guard ?? 'off'}.${project.demo ? ' This is a demo project with simulated data.' : ''}`]
  if (!state.integrity.ok) lines.push(`Records: ${state.integrity.errors.length} integrity problem(s). Run ./franken verify before anything else.`)
  const open = state.changes.filter((change) => !change.closed)
  if (!open.length) lines.push('Open changes: none.')
  else {
    const byStatus = new Map()
    for (const change of open) byStatus.set(change.status, (byStatus.get(change.status) ?? 0) + 1)
    lines.push(`Open changes: ${open.length} (${[...byStatus].map(([status, count]) => `${count} ${status}`).join(', ')}).`)
  }
  const forAgents = open.filter((change) => change.awaiting === 'agent')
  if (forAgents.length) {
    lines.push(`Waiting for an agent (${forAgents.length}):`)
    lines.push(...listed(forAgents.map((change) => `  ${change.id} ${clip(change.title)} [${change.phase}]: ${visible(change.next_step ?? `./franken status ${change.id}`)}${change.next_note ? ` (${visible(change.next_note.replace(/\.$/, ''))})` : ''}`)))
  }
  const forHumans = state.inbox.filter((item) => item.for === 'human' && HUMAN_PRIORITIES.includes(item.priority))
  if (forHumans.length) {
    lines.push(`Waiting for a human (${forHumans.length}); prepare it and hand it over, never sign:`)
    lines.push(...listed(forHumans.map((item) => `  ${clip(item.title)}: ${visible(item.command)}`)))
  }
  lines.push(ACTOR_REMINDER(env))
  return lines
}

// The seat of this session: the main agent's instructions and never-list, as lines. A missing or broken
// definition gives one line that says so; the session starts anyway. Its text goes through visible() like every
// other stored text here (CONTRACT C2), so a control or bidi character in the definition reaches the session as
// <U+XXXX>, never raw.
export function seatLines(root) {
  let agent
  try {
    agent = JSON.parse(fs.readFileSync(path.join(root, MAIN_AGENT_FILE), 'utf8'))
  } catch {
    return [`Your seat: ${MAIN_AGENT_FILE} could not be read, so this session runs on CLAUDE.md alone. Run ./franken verify.`]
  }
  if (agent?.status !== 'active') return [`Your seat: ${MAIN_AGENT} is ${visible(agent?.status ?? 'not defined')} in ${MAIN_AGENT_FILE}, so this session runs on CLAUDE.md alone.`]
  const paragraphs = String(agent.instructions ?? '').split(/\n\s*\n/).map((text) => visible(text.replace(/\s+/g, ' ').trim())).filter(Boolean)
  return [
    `Your seat: you are agent:${MAIN_AGENT}, ${visible(agent.name)} version ${visible(agent.version)} (${MAIN_AGENT_FILE}). These are its instructions; follow them in this session.`,
    ...paragraphs,
    'You never:',
    ...(Array.isArray(agent.never) ? agent.never : []).map((rule) => `- ${visible(String(rule).replace(/\s+/g, ' ').trim())}`),
  ]
}

// The status and the seat, kept under the context limit: if both do not fit, the seat becomes a pointer.
export function sessionText(status, seat) {
  const full = [...status, '', ...seat].join('\n')
  if (full.length <= CONTEXT_LIMIT) return full
  return [...status, '', `Your seat: you are agent:${MAIN_AGENT}. Read ${MAIN_AGENT_FILE} (its instructions and never-list) before you act; it did not fit here.`].join('\n')
}

export async function sessionStatus(input, env = process.env) {
  const root = projectRoot(input, env)
  if (!root) return null
  let status
  try {
    const { buildState } = await import('../lib/state.mjs')
    const state = buildState({ root, cwd: root, env, tty: false, now: () => new Date(), clock: 'real' })
    status = statusLines(state, env)
  } catch (error) {
    status = [`frankenrepo: could not build the status (${error?.message ?? error}). Run ./franken status to see it.`, ACTOR_REMINDER(env)]
  }
  return sessionText(status, seatLines(root))
}

const invokedDirectly = process.argv[1] && realpath(process.argv[1]) === realpath(fileURLToPath(import.meta.url))
if (invokedDirectly) {
  runHook('session-start', async (input) => {
    const text = await sessionStatus(input ?? {})
    return text ? { stdout: text } : {}
  })
}
