// The control room: the static page (lib/dashboard.mjs) and the live server (lib/serve.mjs).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { INLINED_MODULES, PAGE_RULES, contentSecurityPolicy, embedJson, renderDashboard } from '../lib/dashboard.mjs'
import { TOKEN_HEADER, refusal, startServer } from '../lib/serve.mjs'
import { newAgent } from '../lib/agent-edit.mjs'
import { newStep, updateStep } from '../lib/workflow-edit.mjs'
import { HUMAN_MEANINGS } from '../lib/workflows.mjs'
import { AXIS_LABEL_SLOT, axisLabelIndexes, dropClearedFields, fmtDuration, humanMeaningPatch } from '../ui/view-helpers.mjs'
import { REPO, cli, makeProject } from './helpers.mjs'

const SAMPLE_FILE = path.join(REPO, 'tools/franken/test/fixtures/state.sample.json')
const SAMPLE = JSON.parse(fs.readFileSync(SAMPLE_FILE, 'utf8'))
const APP_FILE = path.join(REPO, 'tools/franken/ui/app.js')

// The text inside <script ... id="<id>">...</script>.
function scriptText(html, id) {
  const match = new RegExp(`<script[^>]*id="${id}"[^>]*>([\\s\\S]*?)</script>`).exec(html)
  assert.ok(match, `no script element with id ${id}`)
  return match[1]
}

// ---------------------------------------------------------------------------------------------------------
// The static page

test('the page embeds the state exactly as given', () => {
  const html = renderDashboard(SAMPLE)
  assert.deepEqual(JSON.parse(scriptText(html, 'franken-state')), SAMPLE)
  assert.deepEqual(JSON.parse(scriptText(html, 'franken-config')), { mode: 'static', token: null, rules: PAGE_RULES })
})

test('the page config carries every human meaning the compiler accepts, decision included', () => {
  const config = JSON.parse(scriptText(renderDashboard(SAMPLE), 'franken-config'))
  assert.deepEqual(config.rules.humanMeanings, HUMAN_MEANINGS)
  assert.ok(config.rules.humanMeanings.includes('decision'))
})

test('the page inlines the shared modules and its own helpers byte for byte', () => {
  const html = renderDashboard(SAMPLE)
  for (const [id, file] of Object.entries(INLINED_MODULES)) {
    assert.equal(scriptText(html, id), fs.readFileSync(file, 'utf8'), `${path.basename(file)} is not inlined unchanged`)
  }
})

test('the page loads nothing from anywhere: no URL, no external script, style or font', () => {
  const html = renderDashboard(SAMPLE)
  // assert.ok rather than doesNotMatch, so a failure names the rule instead of printing the whole page.
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1]
  assert.ok(!/https?:\/\//.test(html), 'the page contains an http:// or https:// URL')
  assert.ok(!/<script[^>]+\bsrc=/i.test(html), 'the page loads an external script')
  assert.ok(!/<link\b/i.test(html), 'the page links an external resource')
  assert.ok(!/@import/.test(style), 'the stylesheet imports another')
  assert.ok(!/url\((?!data:)/.test(style), 'the stylesheet loads a url()')
  assert.ok(html.includes(contentSecurityPolicy('static').replace(/'/g, '&#39;')), 'the static page carries its Content-Security-Policy')
  assert.match(contentSecurityPolicy('static'), /connect-src 'none'/)
  assert.match(contentSecurityPolicy('live'), /connect-src 'self'/)
})

test('text in the records cannot break out of the embedded state', () => {
  const hostile = structuredClone(SAMPLE)
  hostile.project.title = '</script><script>alert(1)</script><!-- $& $1'
  hostile.changes[0].title = 'line separator'
  const html = renderDashboard(hostile)
  assert.ok(!html.includes('<script>alert(1)'), 'a closing tag in the state reached the markup')
  assert.deepEqual(JSON.parse(scriptText(html, 'franken-state')), hostile)
  assert.equal(embedJson({ a: '<' }), '{"a":"\\u003c"}')
})

test('the page is deterministic', () => {
  assert.equal(renderDashboard(SAMPLE), renderDashboard(structuredClone(SAMPLE)))
})

test('the live page needs a token and carries it; an unknown mode is refused', () => {
  assert.throws(() => renderDashboard(SAMPLE, { mode: 'live' }), /token/)
  assert.throws(() => renderDashboard(SAMPLE, { mode: 'remote' }), /Unknown control room mode/)
  const html = renderDashboard(SAMPLE, { mode: 'live', token: 'abc123' })
  assert.deepEqual(JSON.parse(scriptText(html, 'franken-config')), { mode: 'live', token: 'abc123', rules: PAGE_RULES })
})

test('the verbatim module source, evaluated the way the page does, gives the same functions', async () => {
  // The page drops `export` and returns the exported names (tools/franken/ui/app.js, loadModule).
  for (const file of Object.values(INLINED_MODULES)) {
    const source = fs.readFileSync(file, 'utf8')
    const names = [...source.matchAll(/^export\s+(?:const|let|function|class)\s+([A-Za-z_$][\w$]*)/gm)].map((match) => match[1])
    const body = source.replace(/^export\s+(?=(?:const|let|function|class)\b)/gm, '')
    const loaded = new Function(`'use strict'\n${body}\nreturn { ${names.join(', ')} }`)()
    const real = await import(file)
    assert.deepEqual(Object.keys(loaded).sort(), Object.keys(real).sort(), `${path.basename(file)} exports differ`)
  }
  const app = fs.readFileSync(APP_FILE, 'utf8')
  assert.ok(app.includes("source.matchAll(/^export\\s+(?:const|let|function|class)\\s+([A-Za-z_$][\\w$]*)/gm)"), 'the test mirrors the loader in app.js')
  assert.equal(spawnSync(process.execPath, ['--check', APP_FILE], { encoding: 'utf8' }).status, 0, 'app.js does not parse')
})

test('./franken dashboard writes the page, from the records or from a state file', () => {
  const project = makeProject()
  try {
    const out = project.file('out/control.html')
    const built = cli(project, ['dashboard', '--out', out, '--json'])
    assert.equal(built.status, 0, built.stderr)
    assert.equal(built.json.out, out)
    const state = JSON.parse(scriptText(fs.readFileSync(out, 'utf8'), 'franken-state'))
    assert.equal(state.project.name, 'test-project')

    const fromFile = cli(project, ['dashboard', '--state', SAMPLE_FILE, '--json'])
    assert.equal(fromFile.status, 0, fromFile.stderr)
    assert.equal(fromFile.json.out, project.file('qms/dashboard/index.html'))
    assert.equal(fromFile.json.demo, true)

    project.write('not-state.json', '{"hello": 1}')
    const bad = cli(project, ['dashboard', '--state', 'not-state.json'])
    assert.equal(bad.status, 2)
    assert.match(bad.stderr, /does not look like a state file/)
  } finally {
    project.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------
// The live server

const DEPARTMENTS = [{ id: 'engineering', name: 'Engineering', mission: 'Build it.', director: 'eng-director' }]
const AGENTS = [
  { ...newAgent({ id: 'eng-director', name: 'Engineering Director', department: 'engineering', role: 'director' }), status: 'active', version: '1.0.0' },
  { ...newAgent({ id: 'implementer', name: 'Implementer', department: 'engineering', role: 'specialist', reports_to: 'eng-director' }), status: 'active', version: '1.0.0' },
]

function validWorkflow(name = 'release-notes') {
  const task = { ...newStep('task'), agent: 'implementer', instructions: 'Write the notes from the closed changes.' }
  return { schema: 'frankenrepo.workflow.v1', name, title: 'Release notes', description: 'Write release notes for a version.', steps: [task, newStep('human', [task.id])] }
}

function request(port, { method = 'GET', target = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : typeof body === 'string' ? body : JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port, method, path: target, headers: { host: `127.0.0.1:${port}`, ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try {
          json = JSON.parse(text)
        } catch {
          json = null
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

// T0 by default: its edit_guard is off, so a save is judged by the definition alone. The edit guard's rule on
// saves at T1 to T3 is tested in fix-control-room.test.mjs.
async function withServer(fn, { tier = 'T0' } = {}) {
  const project = makeProject({ tier, agents: AGENTS, departments: DEPARTMENTS, governed: ['code/**', 'workflows/**', 'org/**'] })
  const running = await startServer(project.base, { port: 0 })
  try {
    const json = (token = running.token) => ({ 'content-type': 'application/json', [TOKEN_HEADER]: token })
    await fn({ project, running, port: running.port, json })
  } finally {
    await running.close()
    project.cleanup()
  }
}

test('the server listens on 127.0.0.1 only and serves the live page with its token', async () => {
  await withServer(async ({ running, port }) => {
    assert.equal(running.server.address().address, '127.0.0.1')
    const page = await request(port)
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /text\/html/)
    assert.deepEqual(JSON.parse(scriptText(page.text, 'franken-config')), { mode: 'live', token: running.token, rules: PAGE_RULES })
    assert.equal(JSON.parse(scriptText(page.text, 'franken-state')).project.name, 'test-project')
  })
})

test('the server serves fresh state to a caller with the token, and refuses one without', async () => {
  await withServer(async ({ project, running, port }) => {
    const state = await request(port, { target: '/api/state', headers: { [TOKEN_HEADER]: running.token } })
    assert.equal(state.status, 200)
    assert.equal(state.json.project.name, 'test-project')
    assert.deepEqual(state.json.org.agents.map((agent) => agent.id).sort(), ['eng-director', 'implementer'])
    fs.mkdirSync(project.file('workflows'))
    fs.writeFileSync(project.file('workflows/added.json'), `${JSON.stringify(validWorkflow('added'))}\n`)
    const again = await request(port, { target: '/api/state', headers: { [TOKEN_HEADER]: running.token } })
    assert.deepEqual(again.json.workflows.map((workflow) => workflow.name), ['added'])
    assert.equal((await request(port, { target: '/api/state' })).status, 403)
    assert.equal((await request(port, { target: '/api/state', headers: { [TOKEN_HEADER]: 'f'.repeat(running.token.length) } })).status, 403)
  })
})

test('a write with no token, a wrong token, a foreign origin or a foreign host is refused and writes nothing', async () => {
  await withServer(async ({ project, port, json }) => {
    const target = '/api/workflows/release-notes'
    const body = validWorkflow()
    const noToken = await request(port, { method: 'PUT', target, headers: { 'content-type': 'application/json' }, body })
    assert.equal(noToken.status, 403)
    assert.match(noToken.json.message, /token/)
    assert.equal((await request(port, { method: 'PUT', target, headers: json('nope'), body })).status, 403)
    const foreignOrigin = await request(port, { method: 'PUT', target, headers: { ...json(), origin: 'https://evil.example' }, body })
    assert.equal(foreignOrigin.status, 403)
    assert.match(foreignOrigin.json.message, /another site/)
    const foreignHost = await request(port, { method: 'PUT', target, headers: { ...json(), host: `evil.example:${port}` }, body })
    assert.equal(foreignHost.status, 403)
    assert.match(foreignHost.json.message, /Host/)
    assert.equal((await request(port, { headers: { host: 'rebound.example' } })).status, 403, 'even the page is refused to a rebound host name')
    assert.ok(!fs.existsSync(project.file('workflows/release-notes.json')))
  })
})

test('a write to a bad name, with the wrong content type or an invalid definition is refused', async () => {
  await withServer(async ({ project, port, json }) => {
    for (const name of ['Bad%20Name', '..%2F..%2Fescape', '.hidden', '']) {
      const response = await request(port, { method: 'PUT', target: `/api/workflows/${name}`, headers: json(), body: validWorkflow() })
      assert.equal(response.status, 400, `name "${name}" was not refused`)
    }
    const form = await request(port, { method: 'PUT', target: '/api/workflows/release-notes', headers: { 'content-type': 'application/x-www-form-urlencoded', [TOKEN_HEADER]: json()[TOKEN_HEADER] }, body: 'a=1' })
    assert.equal(form.status, 415)
    const garbage = await request(port, { method: 'PUT', target: '/api/workflows/release-notes', headers: json(), body: '{not json' })
    assert.equal(garbage.status, 400)

    const noAgent = validWorkflow()
    noAgent.steps[0].agent = ''
    const invalid = await request(port, { method: 'PUT', target: '/api/workflows/release-notes', headers: json(), body: noAgent })
    assert.equal(invalid.status, 422)
    assert.ok(invalid.json.problems.some((problem) => problem.code === 'step-agent'))

    const unknownAgent = validWorkflow()
    unknownAgent.steps[0].agent = 'ghost'
    assert.ok((await request(port, { method: 'PUT', target: '/api/workflows/release-notes', headers: json(), body: unknownAgent })).json.problems.some((problem) => problem.code === 'unknown-agent'))

    const noDescription = { ...validWorkflow(), description: undefined }
    assert.ok((await request(port, { method: 'PUT', target: '/api/workflows/release-notes', headers: json(), body: noDescription })).json.problems.some((problem) => problem.code === 'bad-definition'))

    const mismatch = await request(port, { method: 'PUT', target: '/api/workflows/other-name', headers: json(), body: validWorkflow() })
    assert.equal(mismatch.status, 422)
    assert.match(mismatch.json.message, /must match/)
    assert.ok(!fs.existsSync(project.file('workflows')), 'a refused write created files')
  })
})

test('a save is refused on any rule the compiler applies, not only the step rules', async () => {
  await withServer(async ({ project, port, json }) => {
    const target = '/api/workflows/release-notes'
    const afterHuman = validWorkflow()
    afterHuman.steps.push(newStep('gate', afterHuman.steps.map((step) => step.id)))
    const late = await request(port, { method: 'PUT', target, headers: json(), body: afterHuman })
    assert.equal(late.status, 422, late.text)
    assert.ok(late.json.problems.some((problem) => problem.code === 'after-human'))

    const noLenses = validWorkflow()
    noLenses.steps.splice(1, 0, { ...newStep('review'), lenses: [] })
    const empty = await request(port, { method: 'PUT', target, headers: json(), body: noLenses })
    assert.equal(empty.status, 422, empty.text)
    assert.ok(empty.json.problems.some((problem) => problem.code === 'step-lenses'))

    const leftover = validWorkflow()
    leftover.steps[1].command = './franken status'
    assert.ok((await request(port, { method: 'PUT', target, headers: json(), body: leftover })).json.problems.some((problem) => problem.code === 'step-command'))
    assert.ok(!fs.existsSync(project.file('workflows/release-notes.json')), 'a definition the compiler refuses was written')
  })
})

test('a body over the size limit is answered with 413, not a dropped connection', async () => {
  await withServer(async ({ port, json }) => {
    // Larger than MAX_BODY_BYTES in lib/serve.mjs (one megabyte).
    const tooBig = JSON.stringify({ name: 'big', pad: 'x'.repeat(1100 * 1024) })
    const response = await request(port, { method: 'PUT', target: '/api/workflows/big', headers: json(), body: tooBig })
    assert.equal(response.status, 413)
    assert.match(response.json.message, /larger than/)
    assert.equal((await request(port)).status, 200, 'the server still answers')
  })
})

test('a valid workflow save writes the file and says it is governed and must be compiled', async () => {
  await withServer(async ({ project, port, json }) => {
    const body = validWorkflow()
    const saved = await request(port, { method: 'PUT', target: '/api/workflows/release-notes', headers: { ...json(), origin: `http://127.0.0.1:${port}` }, body })
    assert.equal(saved.status, 200, saved.text)
    assert.equal(saved.json.file, 'workflows/release-notes.json')
    assert.match(saved.json.message, /governed file/)
    assert.match(saved.json.message, /workflows build/)
    assert.deepEqual(JSON.parse(fs.readFileSync(project.file('workflows/release-notes.json'), 'utf8')), body)
  })
})

test('the agent form saves a new draft only: never an active agent, never over an existing one', async () => {
  await withServer(async ({ project, port, json }) => {
    const draft = newAgent({ name: 'Release Writer', department: 'engineering', role: 'specialist', reports_to: 'eng-director' })
    assert.equal(draft.id, 'release-writer')
    const saved = await request(port, { method: 'PUT', target: '/api/agents/release-writer', headers: json(), body: draft })
    assert.equal(saved.status, 200, saved.text)
    assert.match(saved.json.message, /agents build/)
    assert.deepEqual(JSON.parse(fs.readFileSync(project.file('org/agents/release-writer.json'), 'utf8')), draft)

    assert.equal((await request(port, { method: 'PUT', target: '/api/agents/release-writer', headers: json(), body: draft })).status, 409)
    const existing = newAgent({ id: 'implementer', name: 'Implementer', department: 'engineering', reports_to: 'eng-director' })
    assert.equal((await request(port, { method: 'PUT', target: '/api/agents/implementer', headers: json(), body: existing })).status, 409)

    const active = { ...newAgent({ name: 'Eager', department: 'engineering', reports_to: 'eng-director' }), status: 'active' }
    assert.equal((await request(port, { method: 'PUT', target: '/api/agents/eager', headers: json(), body: active })).status, 422)
    const verifier = { ...newAgent({ name: 'Checker', department: 'engineering', role: 'verifier', reports_to: 'eng-director' }), tools: ['Read', 'Edit'] }
    const refused = await request(port, { method: 'PUT', target: '/api/agents/checker', headers: json(), body: verifier })
    assert.equal(refused.status, 422)
    assert.ok(refused.json.problems.some((problem) => problem.code === 'verifier-edits'))
    const lost = newAgent({ name: 'Lost', department: 'nowhere', reports_to: 'eng-director' })
    assert.ok((await request(port, { method: 'PUT', target: '/api/agents/lost', headers: json(), body: lost })).json.problems.some((problem) => problem.code === 'unknown-department'))
    assert.deepEqual(fs.readdirSync(project.file('org/agents')).sort(), ['eng-director.json', 'implementer.json', 'release-writer.json'])
  })
})

test('only the save routes write, and only with PUT or POST', async () => {
  await withServer(async ({ port, json }) => {
    assert.equal((await request(port, { method: 'DELETE', target: '/api/workflows/release-notes', headers: json() })).status, 405)
    assert.equal((await request(port, { method: 'PUT', target: '/api/records/CR-0001', headers: json(), body: {} })).status, 404)
    assert.equal((await request(port, { method: 'POST', target: '/', headers: json(), body: {} })).status, 405)
  })
})

test('refusal accepts this server under both local names and nothing else', () => {
  const port = 4321
  assert.equal(refusal({ host: '127.0.0.1:4321' }, port), null)
  assert.equal(refusal({ host: 'localhost:4321', origin: 'http://localhost:4321' }, port), null)
  assert.ok(refusal({ host: '127.0.0.1:4322' }, port))
  assert.ok(refusal({ host: '127.0.0.1:4321', origin: 'http://127.0.0.1:4322' }, port))
  assert.ok(refusal({ host: '127.0.0.1:4321', origin: 'null' }, port), 'a sandboxed or file:// origin may not write')
  assert.ok(refusal({}, port))
})

// ---------------------------------------------------------------------------------------------------------
// The page's pure helpers (ui/view-helpers.mjs)

test('a wait under a minute reads "<1 min", not "1 min"', () => {
  assert.equal(fmtDuration(0), '<1 min')
  assert.equal(fmtDuration(59 * 1000), '<1 min')
  assert.equal(fmtDuration(60 * 1000), '1 min')
  assert.equal(fmtDuration(3 * 60 * 60 * 1000), '3 h')
  assert.equal(fmtDuration(-1), '')
})

test('x-axis labels never sit closer than one label slot, the last one included', () => {
  // Ten weeks on a phone-width chart: 268 px between the first and last point (375 px screen, lib CHART margins).
  const xs = Array.from({ length: 10 }, (_, i) => 56 + (i / 9) * 268)
  const shown = axisLabelIndexes(xs)
  assert.equal(shown[0], 0)
  assert.equal(shown.at(-1), 9)
  for (let i = 1; i < shown.length; i += 1) assert.ok(xs[shown[i]] - xs[shown[i - 1]] >= AXIS_LABEL_SLOT, `labels ${shown[i - 1]} and ${shown[i]} overlap`)
  assert.deepEqual(axisLabelIndexes([100]), [0])
  assert.deepEqual(axisLabelIndexes([]), [])
})

test('clearing a step field removes it from the definition', () => {
  const review = { ...newStep('review'), votes: 3 }
  const definition = { name: 'x', steps: [review] }
  const patch = { votes: undefined }
  assert.equal(updateStep(definition, review.id, patch).steps[0].votes, 3, 'updateStep alone keeps the old value')
  const next = dropClearedFields(updateStep(definition, review.id, patch), review.id, patch)
  assert.ok(!('votes' in next.steps[0]))
  assert.equal(definition.steps[0].votes, 3, 'the definition passed in is untouched')
})

test('a human step keeps a command only while its meaning is decision', () => {
  const step = { ...newStep('human'), meaning: 'decision', command: './franken open' }
  const away = humanMeaningPatch(step, 'approval')
  const cleared = dropClearedFields(updateStep({ steps: [step] }, step.id, away), step.id, away).steps[0]
  assert.equal(cleared.meaning, 'approval')
  assert.ok(!('command' in cleared))
  assert.equal(humanMeaningPatch(step, 'decision').command, './franken open')
})
