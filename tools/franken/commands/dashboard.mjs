// The control room: `dashboard` writes it as one self-contained HTML file; `ui` serves it live with saving.
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DEFAULT_OUT, writeDashboard } from '../lib/dashboard.mjs'
import { DEFAULT_PORT, HOST, openInBrowser, startServer } from '../lib/serve.mjs'
import { visible } from '../lib/text.mjs'
import { fail } from '../lib/util.mjs'

const GROUP = 'Control room'
const MAX_PORT = 65535

const dashboard = {
  name: 'dashboard',
  group: GROUP,
  summary: 'Write the control room: one HTML file that opens offline, with the state inside',
  usage: './franken dashboard [--out <file>] [--state <file>] [--open]',
  detail: `Default output: ${DEFAULT_OUT} (ignored by git). The page makes no network requests and works from file://.\nIn this file, saving a workflow or a draft agent downloads its JSON; ./franken ui saves into the repo instead.\nWith --state it renders a state file written by ./franken state --out <file> instead of this project.`,
  options: {
    out: { type: 'string', help: `where to write the page (default ${DEFAULT_OUT})` },
    state: { type: 'string', help: 'render this state JSON instead of building it from the records' },
    open: { type: 'boolean', help: 'open the page in the default browser' },
  },
  run(ctx, { opts }) {
    const result = writeDashboard(ctx, { out: opts.out ?? null, statePath: opts.state ?? null })
    const relative = path.relative(ctx.cwd, result.file)
    const shown = relative && !relative.startsWith('..') ? relative : result.file
    const opened = opts.open ? openInBrowser(pathToFileURL(result.file).href) : false
    const lines = [`Control room written to ${shown} (${result.changes} change(s), ${Math.round(result.bytes / 1024)} KB).`, result.demo ? 'This is a demo project: the page says the data is simulated.' : null, opts.open && !opened ? `Could not open a browser. Open ${pathToFileURL(result.file).href} yourself.` : null].filter(Boolean)
    return { text: lines, data: { ok: true, out: result.file, bytes: result.bytes, demo: result.demo } }
  },
}

const ui = {
  name: 'ui',
  group: GROUP,
  summary: 'Serve the control room on 127.0.0.1 with live state and saving',
  usage: './franken ui [--port <n>] [--open]',
  detail: `Listens on ${HOST} only (default port ${DEFAULT_PORT}; --port 0 picks a free one). Each run mints a token that\nevery save must carry, and requests from another site or host name are refused. Saving writes\nworkflows/<name>.json or a draft org/agents/<id>.json and nothing else: it never signs and never writes a record.\nA governed file is saved only under the edit guard's rule: where the tier's edit_guard warns or blocks,\nan open change that is ready for work must cover it. Stop it with Ctrl-C.`,
  options: {
    port: { type: 'number', help: `port to listen on (default ${DEFAULT_PORT})` },
    open: { type: 'boolean', help: 'open the page in the default browser' },
  },
  async run(ctx, { opts }) {
    const port = opts.port ?? DEFAULT_PORT
    if (!Number.isInteger(port) || port < 0 || port > MAX_PORT) fail('usage', `--port must be a whole number from 0 to ${MAX_PORT}.`)
    let running
    try {
      running = await startServer(ctx, { port, log: (line) => console.log(visible(line)) }) // a refused name can hold any character (lib/text.mjs)
    } catch (error) {
      if (error.code === 'EADDRINUSE') fail('port-in-use', `Port ${port} is taken. Pick another with --port <n>, or --port 0 for any free port.`)
      throw error
    }
    console.log(`Control room: ${running.url}  (only this machine can reach it; Ctrl-C stops it)`)
    if (opts.open && !openInBrowser(running.url)) console.log(`Could not open a browser. Open ${running.url} yourself.`)
    await new Promise((resolve) => {
      const stop = () => resolve()
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
    })
    await running.close()
    return { text: 'Control room stopped.', data: { ok: true, url: running.url } }
  },
}

export default [dashboard, ui]
