#!/usr/bin/env node
// The frankenrepo command line. Commands are discovered from tools/franken/commands/*.mjs, so a new
// command is a new file there and nothing here changes. Each command module default-exports one command
// or a list: { name, group, summary, usage, options, needsRoot, run(ctx, { opts, positionals, rest }) }.
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolveActor } from './lib/actor.mjs'
import { GLOBAL_OPTIONS, parseArgs } from './lib/args.mjs'
import { findRoot } from './lib/paths.mjs'
import { FrankenError } from './lib/util.mjs'
import { jsonVisible, visible } from './lib/text.mjs'
import { ENGINE } from './lib/version.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const EXIT_FAILED = 1
const EXIT_USAGE = 2
const NAME_COLUMN = 22
const HELP_WORDS = ['help', '--help', '-h']

export async function loadCommands() {
  const dir = path.join(HERE, 'commands')
  const commands = []
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.mjs')).sort()) {
    try {
      const exported = (await import(pathToFileURL(path.join(dir, file)).href)).default
      for (const command of [].concat(exported)) commands.push(command)
    } catch (error) {
      // One broken command file must not take every other command down with it.
      console.error(`franken: skipped commands/${file}, which does not load: ${error.message}`)
    }
  }
  return commands
}

// The longest command name that matches the leading words wins: "evidence run" before "evidence".
function findCommand(commands, argv) {
  const words = []
  for (const token of argv) {
    if (token.startsWith('-')) break
    words.push(token)
  }
  for (let length = Math.min(words.length, 3); length > 0; length -= 1) {
    const name = words.slice(0, length).join(' ')
    const command = commands.find((item) => item.name === name)
    if (command) return { command, rest: argv.slice(length) }
  }
  return { command: null, rest: argv, words }
}

function optionLines(options) {
  return Object.entries(options).map(([name, option]) => {
    const value = option.type === 'boolean' ? '' : option.type === 'list' ? ' <value>...' : ' <value>'
    return `  --${name}${value}`.padEnd(NAME_COLUMN + 6) + `${option.help ?? ''}${option.required ? ' (required)' : ''}`
  })
}

function helpFor(command) {
  return [
    `${ENGINE.name} ${command.name}: ${command.summary}`,
    '',
    `Usage: ${command.usage ?? `./franken ${command.name}`}`,
    ...(command.detail ? ['', command.detail] : []),
    ...(Object.keys(command.options ?? {}).length ? ['', 'Options:', ...optionLines(command.options)] : []),
    '',
    'Everywhere:',
    ...optionLines(GLOBAL_OPTIONS),
  ].join('\n')
}

// Groups print in this order; a group a new command file introduces is listed after them.
const GROUP_ORDER = ['Change control', 'Human record', 'Verify', 'Setup']

function helpAll(commands) {
  const groups = new Map(GROUP_ORDER.map((group) => [group, []]))
  for (const command of commands) groups.set(command.group ?? 'Other', [...(groups.get(command.group ?? 'Other') ?? []), command])
  for (const [group, list] of groups) if (!list.length) groups.delete(group)
  const lines = [`${ENGINE.name} ${ENGINE.version}: change control, approvals and records for a repo that agents work in.`, '', 'Usage: ./franken <command> [options]      ./franken help <command>']
  for (const [group, list] of groups) {
    lines.push('', `${group}:`)
    for (const command of list) lines.push(`  ${command.name.padEnd(NAME_COLUMN)}${command.summary}`)
  }
  lines.push('', 'Agents say who they are with FRANKEN_ACTOR=agent:<id>. Only a human at a terminal can sign.')
  return lines.join('\n')
}

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.question(question, (answer) => {
      rl.close()
      resolve(answer)
    })
  })
}

function makeContext(command, opts) {
  const env = process.env
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY)
  // FRANKEN_NOW pins the clock. Events written that way are marked "simulated", and verify rejects
  // them anywhere but a demo project, so a real record cannot be quietly back-dated.
  const pinned = env.FRANKEN_NOW ? new Date(env.FRANKEN_NOW) : null
  if (pinned && Number.isNaN(pinned.getTime())) throw new FrankenError('usage', `FRANKEN_NOW="${env.FRANKEN_NOW}" is not a date.`)
  const ctx = {
    root: command.needsRoot === false ? null : findRoot(process.cwd(), env),
    cwd: process.cwd(),
    env,
    tty,
    now: () => (pinned ? new Date(pinned) : new Date()),
    clock: pinned ? 'simulated' : 'real',
    ask,
    json: Boolean(opts.json),
  }
  if (ctx.root) ctx.actor = resolveActor({ root: ctx.root, env, declared: opts.actor, model: opts.model, tty })
  return ctx
}

export async function main(argv) {
  const commands = await loadCommands()
  if (!argv.length || HELP_WORDS.includes(argv[0])) {
    const { command } = findCommand(commands, argv.slice(1))
    console.log(command ? helpFor(command) : helpAll(commands))
    return 0
  }
  if (argv[0] === '--version' || argv[0] === 'version') {
    console.log(`${ENGINE.name} ${ENGINE.version}`)
    return 0
  }
  const wantsJson = argv.includes('--json')
  try {
    const { command, rest, words } = findCommand(commands, argv)
    if (!command) throw new FrankenError('usage', `Unknown command "${(words ?? []).join(' ') || argv[0]}". Run ./franken help.`)
    const beforeCommand = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest
    if (beforeCommand.some((token) => token === '--help' || token === '-h')) {
      console.log(helpFor(command))
      return 0
    }
    const parsed = parseArgs(rest, command)
    const ctx = makeContext(command, parsed.opts)
    const result = (await command.run(ctx, parsed)) ?? {}
    // Stored text can hold characters that redraw a terminal (lib/text.mjs): print it escaped.
    if (ctx.json) console.log(jsonVisible(JSON.stringify(result.data ?? { ok: true }, null, 2)))
    else if (result.text !== undefined) console.log(visible([].concat(result.text).join('\n'), { lines: true }))
    return result.exitCode ?? 0
  } catch (error) {
    if (!(error instanceof FrankenError)) throw error
    if (wantsJson) console.log(jsonVisible(JSON.stringify({ ok: false, error: { code: error.code, message: error.message, details: error.details ?? null } }, null, 2)))
    else console.error(`franken: ${visible(error.message, { lines: true })}`)
    return error.code === 'usage' ? EXIT_USAGE : EXIT_FAILED
  }
}

const invokedDirectly = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error(`franken: unexpected error: ${error.stack ?? error}`)
      process.exitCode = EXIT_FAILED
    },
  )
}
