// Wiki commands: export the QMS views into the claude-obsidian vault through the plugin's own transactions.
import path from 'node:path'
import { buildState } from '../lib/state.mjs'
import { QMS_PAGES, applyBundle, exportPaths, findCore, lintVault, planExport, pythonAvailable, readVaultFiles, viewDrift, writeBundle } from '../lib/wiki.mjs'

const wikiExport = {
  name: 'wiki export',
  group: 'Wiki',
  summary: 'Plan (default) or apply the export of QMS views into the wiki',
  usage: './franken wiki export [--apply | --check]',
  detail: [
    'Builds one claude-obsidian transaction bundle from the project state: the generated pages under',
    'wiki/meta/qms/ (change register, trace matrix, signature log, human record index, agent scorecards),',
    'the QMS views section of wiki/index.md, and an entry in wiki/log.md. Pages that already match the',
    'records are left alone. The bundle is written under .franken/wiki/ for you to inspect.',
    'With --apply the plugin core inspects and applies it. The core is found through CLAUDE_OBSIDIAN_CORE,',
    'then the Claude Code plugin cache. Nothing under wiki/ is written by the engine itself.',
    'Only the newest few bundles are kept under .franken/wiki/.',
    'With --check nothing is written: it exits 1 when a QMS view is missing, behind the records, or was',
    'edited by hand, and names the pages.',
    'Every run ends with a "claude-obsidian core:" line naming the core it found, for the plugin lint',
    '(python3 <core> lint --vault .), or says that it found none.',
  ].join('\n'),
  options: {
    apply: { type: 'boolean', help: 'inspect and apply the bundle with the claude-obsidian core' },
    check: { type: 'boolean', help: 'write nothing; exit 1 when a QMS view differs from the records' },
  },
  run(ctx, { opts }) {
    if (opts.check && opts.apply) return { text: 'Use --check or --apply, not both.', data: { ok: false }, exitCode: 2 }
    const found = findCore(ctx.env)
    // Every exit names the core, so the plugin lint (python3 <core> lint --vault .) can always be run from it.
    const coreLine = found.core ? `claude-obsidian core: ${found.core}` : `claude-obsidian core: not found (looked in: ${found.looked.join('; ') || 'nowhere, HOME is not set'}). Set CLAUDE_OBSIDIAN_CORE to its scripts/claude-obsidian.py to inspect, apply or lint.`
    const core = found.core ?? null
    const result = runExport(ctx, opts, found)
    return { ...result, text: [...[result.text].flat(), coreLine], data: { ...result.data, core } }
  },
}

// The export itself; run() above adds the core line to whatever it returns.
function runExport(ctx, opts, found) {
  const state = buildState(ctx)
  const files = readVaultFiles(ctx.root)
  if (opts.check) {
    const drift = viewDrift(state, files)
    if (!drift.length) return { text: `The QMS views match the records: all ${QMS_PAGES.length} pages.`, data: { ok: true, drift } }
    return {
      text: [`${drift.length} QMS view(s) do not match the records:`, ...drift.map((page) => `  ${page.path}: ${page.why}`), 'The views are never corrected by hand. Run ./franken wiki export --apply to replace them from the records.'],
      data: { ok: false, drift },
      exitCode: 1,
    }
  }
  const plan = planExport(state, files)
  const rel = (file) => path.relative(ctx.root, file) || '.'
  const summary = { unchanged: plan.unchanged, writes: plan.writes, operation_id: plan.operationId }

  if (!plan.bundle) {
    return { text: `The wiki is up to date: all ${plan.unchanged.length} QMS pages match the records. Nothing to export.`, data: { ok: true, applied: false, bundle: null, ...summary } }
  }
  const bundleFile = writeBundle(ctx.root, plan)
  const lines = [
    `Wiki export ${plan.operationId}:`,
    ...plan.writes.map((write) => `  ${write.mode.padEnd(8)} ${write.path}`),
    ...(plan.unchanged.length ? [`  ${plan.unchanged.length} page(s) already match the records`] : []),
    `Bundle: ${rel(bundleFile)}`,
  ]

  if (!opts.apply) {
    if (found.core) lines.push('Inspect it:', `  python3 "${found.core}" transaction inspect "${rel(bundleFile)}" --vault .`)
    lines.push('Apply it: ./franken wiki export --apply')
    return { text: lines, data: { ok: true, applied: false, bundle: rel(bundleFile), ...summary } }
  }

  if (!found.core || !pythonAvailable()) {
    const why = found.core ? 'python3 is not on the PATH' : `the claude-obsidian core was not found (looked in: ${found.looked.join('; ') || 'nowhere, HOME is not set'})`
    lines.push(`Not applied: ${why}. The bundle is left in place. Install the plugin or set CLAUDE_OBSIDIAN_CORE, then run ./franken wiki export --apply again.`)
    return { text: lines, data: { ok: false, applied: false, bundle: rel(bundleFile), reason: why, ...summary }, exitCode: 1 }
  }
  const result = applyBundle({ core: found.core, vault: ctx.root, bundleFile, planned: exportPaths() })
  const lint = lintVault({ core: found.core, vault: ctx.root })
  lines.push(
    `Applied with the claude-obsidian core (${found.from}). Operation ${plan.operationId} changed: ${result.changed.join(', ')}.`,
    lint.issues === null ? `The plugin lint did not run: ${lint.message}` : lint.ok ? 'The plugin lint reports no problems in the vault.' : `The plugin lint reports ${lint.issues} problem(s) in the vault. See them with its lint command.`,
  )
  return { text: lines, data: { ok: true, applied: true, bundle: rel(bundleFile), changed: result.changed, lint, ...summary } }
}

export default [wikiExport]
