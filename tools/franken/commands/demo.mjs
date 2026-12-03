// `./franken demo`: generate a simulated project and, when the control room is installed, its dashboard.
// The story and the rules for the output folder live in lib/demo.mjs.
import path from 'node:path'
import { loadCommands } from '../cli.mjs'
import { DEFAULT_WEEKS, MAX_WEEKS, MIN_WEEKS, demoContext, generateDemo } from '../lib/demo.mjs'
import { resolveOut } from '../lib/out.mjs'
import { DIRS, at } from '../lib/paths.mjs'
import { toPosix } from '../lib/util.mjs'

const DEFAULT_OUT = '.franken/demo'
const DASHBOARD_FILE = 'index.html'

const demo = {
  name: 'demo',
  group: 'Setup',
  summary: 'Generate a simulated project and its control room',
  usage: './franken demo [--out <dir>] [--weeks <n>] [--open]',
  detail: [
    `Writes a fictional tier T3 project to ${DEFAULT_OUT}/ (ignored by git): about thirty changes in every status,`,
    'rejections, a deviation and its corrective change, an agent refined after rejections, changes waiting for a',
    'signature, and agent effort moving from engineering to marketing and CRM. People, signatures and the clock are',
    'simulated, and the project says so ("demo": true). Running it again replaces the earlier demo, never anything else.',
    `--weeks stretches or squeezes the story (${MIN_WEEKS} to ${MAX_WEEKS}, default ${DEFAULT_WEEKS}).`,
  ].join('\n'),
  options: {
    out: { type: 'string', help: `where to write the demo project (default ${DEFAULT_OUT})` },
    weeks: { type: 'number', help: `how many weeks the story covers (default ${DEFAULT_WEEKS})` },
    open: { type: 'boolean', help: 'open the control room in the default browser' },
  },
  async run(ctx, { opts }) {
    const out = resolveOut(ctx, opts.out, { defaultOut: DEFAULT_OUT, folder: true, command: 'demo' }) // lib/out.mjs: inside the project, only under .franken/
    const result = generateDemo({ out, weeks: opts.weeks ?? DEFAULT_WEEKS, env: ctx.env, protect: [ctx.root] })
    const shown = (file) => {
      const relative = toPosix(path.relative(ctx.cwd, file))
      return relative && !relative.startsWith('..') ? relative : file
    }
    const lines = [`Simulated project written to ${shown(result.root)}: ${result.changes} changes over ${result.weeks} weeks, "now" pinned at ${result.now.toISOString().slice(0, 10)}.`]
    if (result.missing.length) lines.push(`  note: not in the template yet, so not in the demo: ${result.missing.join(', ')}`)
    for (const problem of result.problems) lines.push(`  note: ${problem}. Run ./franken agents build and ./franken workflows build with FRANKEN_ROOT set to the demo to see why.`)

    // The control room belongs to another command. Use it when it is installed, at the demo's pinned "now".
    const dashboard = (await loadCommands()).find((command) => command.name === 'dashboard')
    let page = null
    let exitCode = 0
    if (dashboard) {
      const file = at(result.root, DIRS.dashboard, DASHBOARD_FILE)
      try {
        const built = await dashboard.run({ ...demoContext(result.root, result.now, ctx.env), cwd: ctx.cwd }, { opts: { out: file, open: Boolean(opts.open) }, positionals: [], rest: null })
        page = built?.data?.out ?? file
        lines.push(`Control room: ${shown(page)}`)
      } catch (error) {
        // The records are written and valid; say what failed instead of hiding them behind the error.
        exitCode = 1
        lines.push(`The records are written, but the control room could not be built: ${error.message}`)
      }
    } else lines.push('The control room is not installed here (no dashboard command), so only the records were written.')
    const relativeRoot = shown(result.root)
    lines.push('', 'Look around:', `  FRANKEN_ROOT=${relativeRoot} ./franken status`, `  FRANKEN_ROOT=${relativeRoot} ./franken list`, `  FRANKEN_ROOT=${relativeRoot} ./franken verify`, `  FRANKEN_ROOT=${relativeRoot} ./franken check`)
    return { exitCode, text: lines, data: { ok: exitCode === 0, root: result.root, now: result.now.toISOString(), weeks: result.weeks, changes: result.changes, dashboard: page, missing: result.missing } }
  },
}

export default demo
