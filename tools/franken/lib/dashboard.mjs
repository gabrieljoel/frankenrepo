// The control room: one self-contained HTML page built from the derived state (lib/state.mjs).
// The page is assembled from tools/franken/ui/ (shell, styles, app) with the state embedded as JSON and the
// two shared pure modules (workflow-edit, agent-edit) inlined byte for byte, so the browser applies exactly
// the rules the engine validates with. The page's own pure helpers (ui/view-helpers.mjs) are inlined the same
// way. Nothing on the page loads from anywhere: it opens from file:// offline.
// `./franken dashboard` writes it to a file; `./franken ui` (lib/serve.mjs) serves it with saving turned on.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIRS } from './paths.mjs'
import { resolveOut, writeOut } from './out.mjs'
import { buildState } from './state.mjs'
import { fail, readJson } from './util.mjs'
import { HUMAN_MEANINGS } from './workflows.mjs'

const ENGINE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
export const UI_DIR = path.join(ENGINE_DIR, 'ui')
export const DEFAULT_OUT = `${DIRS.dashboard}/index.html`

// The modules the page loads unchanged. The key is the element id the app reads them from.
export const INLINED_MODULES = {
  'franken-module-workflow-edit': path.join(ENGINE_DIR, 'lib/workflow-edit.mjs'),
  'franken-module-agent-edit': path.join(ENGINE_DIR, 'lib/agent-edit.mjs'),
  'franken-module-view-helpers': path.join(UI_DIR, 'view-helpers.mjs'),
}

// Compiler rules the workflow editor offers as choices. lib/workflows.mjs owns them and uses Node APIs, so the
// page cannot load it: the values travel in the page config instead.
export const PAGE_RULES = { humanMeanings: HUMAN_MEANINGS }

export const MODES = ['static', 'live']

// Keys every state from buildState carries. A --state file without them is not a state file.
const STATE_KEYS = ['project', 'changes', 'integrity', 'inbox']

// Text that would end an inline <script> or <style> early, or switch the HTML parser into a different mode.
const BREAKS_SCRIPT = /<\/script|<!--/i
const BREAKS_STYLE = /<\/style/i
const MARKER = /<!--@[A-Z]+-->|\/\*@[A-Z]+\*\//g

const readUi = (name) => fs.readFileSync(path.join(UI_DIR, name), 'utf8')

function guard(text, pattern, where) {
  if (pattern.test(text)) fail('ui-build', `${where} contains text that would break the page when inlined (${pattern}). Remove it, then build again.`)
  return text
}

// JSON inside a <script> element: escaping "<" (it only occurs inside strings) means no value in the
// records, however it is written, can close the element and inject markup.
// U+2028 and U+2029 are escaped too: they are valid in JSON strings but end a line in older JavaScript parsers.
const UNSAFE_IN_SCRIPT = new RegExp('[<\\u2028\\u2029]', 'g')
export const embedJson = (value) => JSON.stringify(value).replace(UNSAFE_IN_SCRIPT, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)

// The Content-Security-Policy the page carries. It is the proof that the page makes no network requests:
// nothing but inline code runs, and only the live page may talk back, to the server that served it.
// 'unsafe-eval' is there because the shared modules are evaluated from their verbatim source.
export function contentSecurityPolicy(mode) {
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline' 'unsafe-eval'",
    "style-src 'unsafe-inline'",
    'img-src data: blob:',
    `connect-src ${mode === 'live' ? "'self'" : "'none'"}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ')
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])

// Build the page. `mode` is "static" (a file: saving downloads JSON) or "live" (served: saving writes files,
// authorized by `token`). Deterministic: the same state and options give the same bytes.
export function renderDashboard(state, { mode = 'static', token = null } = {}) {
  if (!MODES.includes(mode)) fail('usage', `Unknown control room mode "${mode}". Modes: ${MODES.join(', ')}.`)
  if (mode === 'live' && !token) fail('usage', 'The live control room needs a token to authorize saving.')
  const shell = readUi('shell.html')
  const css = guard(readUi('app.css'), BREAKS_STYLE, 'tools/franken/ui/app.css')
  const app = guard(readUi('app.js'), BREAKS_SCRIPT, 'tools/franken/ui/app.js')
  const modules = Object.entries(INLINED_MODULES)
    .map(([id, file]) => {
      const source = guard(fs.readFileSync(file, 'utf8'), BREAKS_SCRIPT, path.relative(path.dirname(ENGINE_DIR), file))
      return `<script type="text/plain" id="${id}">${source}</script>`
    })
    .join('\n')
  const config = { mode, token: mode === 'live' ? token : null, rules: PAGE_RULES }
  const title = `${state.project?.title ?? state.project?.name ?? 'Project'}: control room`
  const parts = {
    '<!--@TITLE-->': escapeHtml(title),
    '<!--@CSP-->': escapeHtml(contentSecurityPolicy(mode)),
    '/*@CSS*/': css,
    '<!--@STATE-->': `<script type="application/json" id="franken-state">${embedJson(state)}</script>`,
    '<!--@CONFIG-->': `<script type="application/json" id="franken-config">${embedJson(config)}</script>`,
    '<!--@MODULES-->': modules,
    '/*@APP*/': app,
  }
  for (const marker of Object.keys(parts)) if (!shell.includes(marker)) fail('ui-build', `tools/franken/ui/shell.html is missing the marker ${marker}.`)
  // One pass over the shell only: text inserted for one marker (the state, say) is never scanned for another,
  // and a function replacement keeps "$&" or "$1" inside the state literal.
  return shell.replace(MARKER, (marker) => parts[marker] ?? marker)
}

export function readStateFile(file) {
  const state = readJson(file)
  const missing = STATE_KEYS.filter((key) => !(key in (state ?? {})))
  if (missing.length) fail('usage', `${file} does not look like a state file (no ${missing.join(', ')}). Make one with ./franken state --out <file>.`)
  return state
}

// Write the static page. Returns where it went and what it holds.
export function writeDashboard(ctx, { out = null, statePath = null } = {}) {
  const file = resolveOut(ctx, out, { defaultOut: DEFAULT_OUT, command: 'dashboard' }) // lib/out.mjs: never a record, a generated or a governed file
  const state = statePath ? readStateFile(path.resolve(ctx.cwd, statePath)) : buildState(ctx)
  const html = renderDashboard(state, { mode: 'static' })
  writeOut(file, html) // a temporary file renamed over the target: a hard link is replaced, not written through
  return { file, bytes: Buffer.byteLength(html), demo: state.project?.demo === true, changes: state.changes?.length ?? 0 }
}
