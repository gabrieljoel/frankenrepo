// Docs check: every `./franken ...` written anywhere in the repo must be a real command with real options.
// Procedures, agent instructions, workflow steps, hook messages and the engine's own hints all name commands;
// this fails the build when one of them names a command or an option that does not exist.
import fs from 'node:fs'
import path from 'node:path'
import { loadCommands } from '../cli.mjs'
import { GLOBAL_OPTIONS } from '../lib/args.mjs'
import { listScopeFiles } from '../lib/manifest.mjs'

const SCANNED = [
  'README.md',
  'CLAUDE.md',
  // The template's contributor guide and security policy name commands too. A project without them skips them.
  'CONTRIBUTING.md',
  'SECURITY.md',
  'qms/**/*.md',
  'wiki/**/*.md',
  'org/**/*.json',
  'workflows/*.json',
  '.github/**',
  '.claude/**',
  'code/**/*.md',
  'tools/franken/lib/**/*.mjs',
  'tools/franken/commands/**/*.mjs',
  'tools/franken/checks/**/*.mjs',
  'tools/franken/hooks/**/*.mjs',
  'tools/franken/ui/**',
  // Every new project's README and starting files come from here.
  'tools/franken/scaffold/**',
]
const MAX_COMMAND_WORDS = 3
// The text after one ./franken, up to a line end, a backtick or the next ./franken (which is its own mention).
const MENTION = /\.\/franken[ \t]+((?:(?!\.\/franken)[^\n`])*)/g
const QUOTES = ['"', "'"]
const END = /[|;)\\]/ // the shell or the prose moves on: a pipe, a separator, a closing bracket, an escape
const OPEN_BRACKET = '('
const CLOSE_BRACKET = ')'
const QUOTED = 'Q' // a quoted value stands in as one plain token, so the options after it are still read
const PLACEHOLDER = /^[<$[{(]/ // "<command>", "${name}", "[options]": a pattern, not a concrete command
const OPTION = /^--(no-)?([a-z][a-z0-9-]*)/

const CLOSING_TAG = '</' // "./franken state.</p>" in HTML: the tag is not part of the command
const OPENS_VALUE = /[\s=]/ // a quote right after a space or "=" opens a value: --title "x", --title="x"

// The words of one mention. A quoted value ("x", 'y', or \"z\" inside a JSON or JS string) becomes one token, so
// the options after it are still read. The mention ends at the next ./franken, at a closing HTML tag, at a shell
// separator, or at a quote that does not open a value: one stuck to a word closes the string the mention was written
// in, as in the mermaid label ["Change record<br/>./franken open"], or a quote with no partner. Inside a plain
// quoted value an escaped quote (\") is part of the value. A closing bracket ends the mention only when the
// mention did not open it: in "--title x (draft) --nope" the option after the brackets is still read.
export function mentionText(rest) {
  const text = rest.split('./franken')[0].split(CLOSING_TAG)[0]
  let out = ''
  let depth = 0
  for (let i = 0; i < text.length; i += 1) {
    const escaped = text[i] === '\\' && QUOTES.includes(text[i + 1])
    const quote = escaped ? text.slice(i, i + 2) : QUOTES.includes(text[i]) ? text[i] : null
    if (quote) {
      const close = closingQuote(text, quote, i + quote.length)
      if (i === 0 || !OPENS_VALUE.test(text[i - 1]) || close === -1) break
      out += QUOTED
      i = close + quote.length - 1
      continue
    }
    if (text[i] === OPEN_BRACKET) depth += 1
    else if (text[i] === CLOSE_BRACKET && depth > 0) depth -= 1
    else if (END.test(text[i])) break
    out += text[i]
  }
  return out
}

// Where a quoted value ends: the next same quote. For a plain quote, one escaped with a backslash does not count.
function closingQuote(text, quote, from) {
  for (let at = text.indexOf(quote, from); at !== -1; at = text.indexOf(quote, at + 1)) {
    if (quote.length > 1 || text[at - 1] !== '\\') return at
  }
  return -1
}

export function findProblems(text, commands) {
  const names = new Set(commands.map((command) => command.name))
  const byName = new Map(commands.map((command) => [command.name, command]))
  const problems = []
  for (const match of text.matchAll(MENTION)) {
    // A command at the end of a sentence carries the sentence's punctuation: "Run ./franken verify."
    // Two commands on one line: the first one's text ends where the second one starts (mentionText).
    const tokens = mentionText(match[1]).trim().split(/\s+/).map((token) => token.replace(/[.,:;!?]+$/, '')).filter(Boolean)
    if (!tokens.length || !/^[a-z]/.test(tokens[0]) || PLACEHOLDER.test(tokens[0]) || tokens[0] === 'help') continue
    const words = []
    for (const token of tokens) {
      if (!/^[a-z][a-z-]*$/.test(token)) break
      words.push(token)
    }
    let command = null
    for (let length = Math.min(words.length, MAX_COMMAND_WORDS); length > 0 && !command; length -= 1) {
      const name = words.slice(0, length).join(' ')
      if (names.has(name)) command = byName.get(name)
    }
    const line = text.slice(0, match.index).split('\n').length
    if (!command) {
      problems.push({ line, message: `"./franken ${words.slice(0, 2).join(' ') || tokens[0]}" is not a command` })
      continue
    }
    const options = { ...GLOBAL_OPTIONS, ...(command.options ?? {}), help: { type: 'boolean' } }
    for (const token of tokens) {
      if (token === '--') break
      const option = OPTION.exec(token)
      if (!option) continue
      const [, negated, name] = option
      const known = negated ? options[name]?.type === 'boolean' || options[`no-${name}`] : options[name]
      if (!known) problems.push({ line, message: `"./franken ${command.name}" has no option --${negated ?? ''}${name}` })
    }
  }
  return problems
}

export default {
  name: 'docs-commands',
  // Compares the tree with its own engine's generator or command list: skipped when the tree carries another engine.
  kind: 'engine',
  async run(ctx) {
    const commands = await loadCommands()
    const problems = []
    for (const file of listScopeFiles(ctx.root, SCANNED)) {
      if (file.startsWith('tools/franken/test/')) continue
      const text = fs.readFileSync(path.join(ctx.root, file), 'utf8')
      if (!text.includes('./franken')) continue
      for (const problem of findProblems(text, commands)) problems.push({ level: 'error', code: 'unknown-command', where: `${file}:${problem.line}`, message: problem.message })
    }
    return problems
  },
}
