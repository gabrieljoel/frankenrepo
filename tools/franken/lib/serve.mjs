// The live control room: the same page as `./franken dashboard`, served on 127.0.0.1 with fresh state on every
// load and saving turned on. Saving writes a workflow definition or a draft agent definition, nothing else.
// It never signs, never writes a record, never compiles: it says what a human has to run next.
//
// Safety, in the order a request meets it:
//   1. The socket listens on 127.0.0.1 only, so nothing off this machine can connect.
//   2. The Host header must name this server (127.0.0.1 or localhost with our port): this defeats DNS rebinding.
//   3. An Origin header, when present, must be this server: another site open in the browser cannot write.
//   4. Every API call carries the random token minted for this run (header x-franken-token). The token is only
//      in the page this server renders, which other origins cannot read.
//   5. Writes must be JSON, under a size limit, to a name that matches the id pattern, and must pass the same
//      validation the engine uses: for a workflow, workflowProblems (lib/workflows.mjs), the rules
//      ./franken workflows check and build apply; for an agent, lib/config.mjs shapes and lib/agent-edit.mjs.
//   6. The file must pass the edit guard's own rule (checkEdit in hooks/guard.mjs, imported, not copied): where
//      the tier's edit_guard warns or blocks, a governed file is written only when an open change that is
//      ready for work covers it. Where edit_guard is off the save goes ahead and ./franken check judges it.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { realpath } from '../hooks/common.mjs'
import { checkEdit } from '../hooks/guard.mjs'
import { agentProblems } from './agent-edit.mjs'
import { configSchema, loadAgents, loadDepartments, loadProject, loadTaxonomy, tierOf } from './config.mjs'
import { renderDashboard } from './dashboard.mjs'
import { ID } from './events.mjs'
import { matchesAny } from './manifest.mjs'
import { DIRS, at } from './paths.mjs'
import { validate } from './schema.mjs'
import { buildState } from './state.mjs'
import { textProblem, visible } from './text.mjs'
import { writeJson } from './util.mjs'
import { workflowProblems } from './workflows.mjs'

export const HOST = '127.0.0.1'
export const DEFAULT_PORT = 4317 // any free port works; this one is easy to remember and rarely taken
export const TOKEN_HEADER = 'x-franken-token'
const TOKEN_BYTES = 24
const MAX_BODY_BYTES = 1024 * 1024 // a workflow or agent definition is a few kilobytes; a megabyte is generous
const LOCAL_NAMES = [HOST, 'localhost']
const SLUG = new RegExp(ID.slug)
const HTTP = { ok: 200, badRequest: 400, forbidden: 403, notFound: 404, methodNotAllowed: 405, conflict: 409, tooLarge: 413, unsupported: 415, invalid: 422, error: 500 }

// The server log and the names quoted in a refusal go through the engine's one visible() (lib/text.mjs, CONTRACT
// C2), re-exported here for the tests that import it from this file.
export { visible }
const quoted = (value) => `"${visible(value)}"`

export const newToken = () => crypto.randomBytes(TOKEN_BYTES).toString('hex')

// Constant-time comparison, so the token cannot be guessed one character at a time from response timing.
function sameToken(given, expected) {
  if (typeof given !== 'string') return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

const allowedHosts = (port) => LOCAL_NAMES.map((name) => `${name}:${port}`)
const allowedOrigins = (port) => LOCAL_NAMES.map((name) => `http://${name}:${port}`)

// Why a request is refused before it is even routed, or null when it may go on.
export function refusal(headers, port) {
  if (!allowedHosts(port).includes(String(headers.host ?? '').toLowerCase())) return { status: HTTP.forbidden, message: `Refused: the Host header must be ${allowedHosts(port).join(' or ')}.` }
  if (headers.origin !== undefined && !allowedOrigins(port).includes(String(headers.origin).toLowerCase())) return { status: HTTP.forbidden, message: 'Refused: this request comes from another site.' }
  return null
}

// The message after a save. Where the tier's edit_guard warns or blocks, a governed file is saved only when an
// open change that is ready for work covers it (guardRefusal below), so the message says to record the work on
// that change, not to open one. Only where edit_guard is off can a governed file be saved with no change yet.
export const governedNote = (root, file, build) => {
  const { governed, guarded } = (() => {
    try {
      const project = loadProject(root)
      const mode = tierOf(loadTaxonomy(root), project.tier).enforcement?.edit_guard ?? 'off'
      return { governed: matchesAny(project.governed ?? [], file), guarded: mode !== 'off' }
    } catch {
      return { governed: true, guarded: false }
    }
  })()
  const covered = 'It is a governed file, saved under the open change that covers it and is ready for work. Record the work on that change (./franken work <id> --summary "<what>").'
  const needsChange = `It is a governed file: the edit needs a change record whose scope covers it (./franken open --title "<what>" --reason "<why>" --scope ${file}).`
  return [
    `Saved ${file}.`,
    !governed ? 'It is not on the governed list of qms/project.json.' : guarded ? covered : needsChange,
    `Compile it with ${build}, then run ./franken check.`,
  ].join(' ')
}

// The edit guard's verdict on writing `file`, or null when the write may go ahead. The guard compares real
// paths, so the root is resolved first (on macOS a temp folder under /var is really under /private/var).
async function guardRefusal(root, file, env) {
  const real = realpath(root)
  const verdict = await checkEdit({ tool_name: 'Write', tool_input: { file_path: path.join(real, file) }, cwd: real }, real, env ?? process.env)
  if (verdict.decision === 'allow') return null
  const said = verdict.decision === 'deny' ? verdict.reason : verdict.message
  return {
    status: HTTP.conflict,
    body: { ok: false, refused: 'edit-guard', message: `Not saved: ${file} is governed, and the control room writes a governed file only under an open change that is ready for work and covers it (the edit guard's rule).\nWhat the edit guard says:\n${said}` },
  }
}

// Validate and write workflows/<name>.json. Returns a promise of { status, body }.
export async function saveWorkflow(root, name, definition, { env } = {}) {
  if (!SLUG.test(name)) return { status: HTTP.badRequest, body: { ok: false, message: `${quoted(name)} is not a valid workflow name: use lowercase letters, digits, dots or dashes.` } }
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) return { status: HTTP.invalid, body: { ok: false, message: 'The body must be a workflow definition (a JSON object).' } }
  if (definition.name !== name) return { status: HTTP.invalid, body: { ok: false, message: `The definition is named ${quoted(definition.name)} but is being saved as ${quoted(name)}. They must match.` } }
  const agentIds = loadAgents(root).map((agent) => agent.id)
  // The compiler's own rules, so the page cannot overwrite a working definition with one the build refuses.
  // Warnings (an unknown field, an inactive agent) do not stop a build, so they do not stop a save either.
  const problems = workflowProblems(definition, { agentIds: agentIds.length ? agentIds : null }).filter((problem) => problem.level === 'error')
  if (problems.length) return { status: HTTP.invalid, body: { ok: false, message: `Not saved: ${problems.length} problem(s) in the definition.`, problems } }
  const file = `${DIRS.workflows}/${name}.json`
  const guarded = await guardRefusal(root, file, env)
  if (guarded) return guarded
  writeJson(at(root, file), definition)
  return { status: HTTP.ok, body: { ok: true, file, message: governedNote(root, file, './franken workflows build') } }
}

// Validate and write a new draft org/agents/<id>.json. An existing agent is never overwritten from the page.
export async function saveAgent(root, id, agent, { env } = {}) {
  if (!SLUG.test(id)) return { status: HTTP.badRequest, body: { ok: false, message: `${quoted(id)} is not a valid agent id: use lowercase letters, digits, dots or dashes.` } }
  if (!agent || typeof agent !== 'object' || Array.isArray(agent)) return { status: HTTP.invalid, body: { ok: false, message: 'The body must be an agent definition (a JSON object).' } }
  if (agent.id !== id) return { status: HTTP.invalid, body: { ok: false, message: `The definition has id ${quoted(agent.id)} but is being saved as ${quoted(id)}. They must match.` } }
  if (agent.status !== 'draft') return { status: HTTP.invalid, body: { ok: false, message: 'The control room only writes drafts (status "draft"). An agent becomes active through a change record.' } }
  const file = `${DIRS.agents}/${id}.json`
  if (fs.existsSync(at(root, file))) return { status: HTTP.conflict, body: { ok: false, message: `${file} already exists. Pick another id; an existing agent is changed through a change record, not from this page.` } }
  const agents = loadAgents(root)
  const departments = loadDepartments(root)
  const problems = [
    ...validate(configSchema('agent'), agent, 'agent').map((message) => ({ code: 'shape', message })),
    // A problem with level "warn" is advice and does not stop a save (lib/agent-edit.mjs).
    ...agentProblems(agent, { departmentIds: departments.length ? departments.map((department) => department.id) : null, agentIds: agents.map((item) => item.id), textProblem }).filter((problem) => (problem.level ?? 'error') === 'error'),
  ]
  if (problems.length) return { status: HTTP.invalid, body: { ok: false, message: `Not saved: ${problems.length} problem(s) in the definition.`, problems } }
  const guarded = await guardRefusal(root, file, env)
  if (guarded) return guarded
  writeJson(at(root, file), agent)
  return { status: HTTP.ok, body: { ok: true, file, message: governedNote(root, file, './franken agents build') } }
}

// A body over the limit is read to its end and thrown away, then refused with 413. Destroying the socket
// instead would leave the client with no answer at all. Only a caller holding the token gets this far.
function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size <= MAX_BODY_BYTES) chunks.push(chunk)
    })
    request.on('end', () => {
      if (size > MAX_BODY_BYTES) reject(Object.assign(new Error('too large'), { status: HTTP.tooLarge }))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', reject)
  })
}

const SECURITY_HEADERS = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cache-control': 'no-store' }

function send(response, status, body, type = 'application/json; charset=utf-8') {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  response.writeHead(status, { 'content-type': type, 'content-length': Buffer.byteLength(payload), ...SECURITY_HEADERS })
  response.end(payload)
}

const WRITE_ROUTES = { '/api/workflows/': saveWorkflow, '/api/agents/': saveAgent }

// The request handler, separate from the socket so tests can drive it through a real server on port 0.
export function makeHandler(ctx, { token, getPort, log = () => {} }) {
  return async (request, response) => {
    try {
      const port = getPort()
      const refused = refusal(request.headers, port)
      if (refused) return send(response, refused.status, { ok: false, message: refused.message })
      const url = new URL(request.url, `http://${HOST}:${port}`)
      if (url.pathname === '/' || url.pathname === '/index.html') {
        if (request.method !== 'GET') return send(response, HTTP.methodNotAllowed, { ok: false, message: 'The page is read with GET.' })
        const html = renderDashboard(buildState(ctx), { mode: 'live', token })
        return send(response, HTTP.ok, html, 'text/html; charset=utf-8')
      }
      if (!url.pathname.startsWith('/api/')) return send(response, HTTP.notFound, { ok: false, message: `Nothing at ${url.pathname}.` })
      if (!sameToken(request.headers[TOKEN_HEADER], token)) return send(response, HTTP.forbidden, { ok: false, message: 'Refused: missing or wrong token. Reload the page from this server.' })
      if (url.pathname === '/api/state') {
        if (request.method !== 'GET') return send(response, HTTP.methodNotAllowed, { ok: false, message: 'State is read with GET.' })
        return send(response, HTTP.ok, buildState(ctx))
      }
      const prefix = Object.keys(WRITE_ROUTES).find((item) => url.pathname.startsWith(item))
      if (!prefix) return send(response, HTTP.notFound, { ok: false, message: `Nothing at ${url.pathname}.` })
      if (request.method !== 'PUT' && request.method !== 'POST') return send(response, HTTP.methodNotAllowed, { ok: false, message: 'Save with PUT or POST.' })
      if (!String(request.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) return send(response, HTTP.unsupported, { ok: false, message: 'Send the definition as application/json.' })
      let name
      try {
        name = decodeURIComponent(url.pathname.slice(prefix.length))
      } catch {
        return send(response, HTTP.badRequest, { ok: false, message: 'The name in the address is not valid percent-encoding.' })
      }
      let body
      try {
        body = JSON.parse(await readBody(request))
      } catch (error) {
        if (error.status === HTTP.tooLarge) return send(response, HTTP.tooLarge, { ok: false, message: `The body is larger than ${MAX_BODY_BYTES} bytes.` })
        return send(response, HTTP.badRequest, { ok: false, message: `The body is not valid JSON: ${error.message}` })
      }
      const result = await WRITE_ROUTES[prefix](ctx.root, name, body, { env: ctx.env })
      // One log line per request, every character visible: a name or a message cannot start a fake line.
      log(visible(result.body.ok ? result.body.message : `Refused to save ${quoted(name)}: ${result.body.message.split('\n')[0]}`))
      return send(response, result.status, result.body)
    } catch (error) {
      log(visible(`Error: ${error.message}`))
      return send(response, HTTP.error, { ok: false, message: `The server failed: ${error.message}` })
    }
  }
}

// Start the server. Resolves once it listens, with its address, the token and a close function.
export function startServer(ctx, { port = DEFAULT_PORT, log } = {}) {
  const token = newToken()
  let actualPort = port
  const server = http.createServer(makeHandler(ctx, { token, getPort: () => actualPort, log }))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, HOST, () => {
      actualPort = server.address().port
      resolve({ server, port: actualPort, url: `http://${HOST}:${actualPort}/`, token, close: () =>
          new Promise((done) => {
            server.close(() => done())
            // A browser keeps its connection open; without this, close would wait for it to time out.
            server.closeAllConnections?.()
          }),
      })
    })
  })
}

// Open a file or URL in the default browser. Best effort: when no opener exists, the caller has printed the path.
export function openInBrowser(target) {
  const [command, args] = process.platform === 'darwin' ? ['open', [target]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', target]] : ['xdg-open', [target]]
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}
