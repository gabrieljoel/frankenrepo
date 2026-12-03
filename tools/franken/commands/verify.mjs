// Verify, check and state: check each record's hash chain, enforce the rules that need git, and print the derived picture.
import fs from 'node:fs'
import path from 'node:path'
import { checkAll, verifyAll } from '../lib/check.mjs'
import { resolveOut, writeOut } from '../lib/out.mjs'
import { buildState } from '../lib/state.mjs'
import { jsonVisible } from '../lib/text.mjs'
import { fail } from '../lib/util.mjs'

const GROUP = 'Verify'
const REQUIRE = ['open', 'approved']
const COVERAGE_CODES = ['uncovered', 'unapproved'] // the codes lib/check.mjs gives a changed file that no change covers

const problemLines = (problems) => problems.map((problem) => `  ${problem.level === 'error' ? 'ERROR' : 'warn '}  ${problem.message}`)

const verify = {
  name: 'verify',
  group: GROUP,
  summary: 'Check each record\'s hash chain and the config. Entries cut from the end are caught only by check --base',
  usage: './franken verify',
  detail: 'Checks each record\'s hash chain, the shape of every event, that signatures and evidence still match what\nwas recorded, and that every config file is well-formed. Exit 1 on any error.\nIt finds an edited or reordered entry and one removed from the middle. Entries cut from the end leave a valid\nchain, and so does a record rewritten from its first event with every hash recomputed: only\n./franken check --base, which compares with the base branch, or SSH signatures catch those.',
  options: {},
  run(ctx) {
    const result = verifyAll(ctx)
    const errors = result.problems.filter((problem) => problem.level === 'error')
    const warnings = result.problems.filter((problem) => problem.level === 'warn')
    const events = result.streams.reduce((total, stream) => total + stream.events, 0)
    const text = [result.ok ? `OK: ${result.streams.length} record(s), ${events} event(s), every chain verifies.` : `FAILED: ${errors.length} error(s) in the records or the config.`, ...problemLines([...errors, ...warnings]), ...(warnings.length && result.ok ? [`${warnings.length} warning(s).`] : [])]
    return { text, data: result, exitCode: result.ok ? 0 : 1 }
  },
}

const check = {
  name: 'check',
  group: GROUP,
  summary: 'The CI gate: verify, append-only history, and every changed file covered by a change',
  usage: './franken check [--base origin/main] [--require open|approved] [--no-working]',
  detail: 'With no --base it looks at uncommitted changes: is everything you touched covered by an open change?\nWith --base it compares the branch with that ref, and proves no recorded history was rewritten. It then judges the\nbranch by the rules on that ref: the tier, gates, signers and demo flag come from its qms/project.json,\nqms/taxonomy.json and qms/signers.json, and the governed paths are its list joined with the branch\'s. A change to\nthose files takes effect once it is merged. A file the base does not have yet is read from the branch, with a warning.\n--require approved also demands that the covering changes are approved: use it on pull requests into main.',
  options: {
    base: { type: 'string', help: 'the ref to compare with (origin/main)' },
    require: { type: 'string', help: `${REQUIRE.join(' or ')} (default open)` },
    working: { type: 'boolean', help: 'include uncommitted changes (default on; --no-working turns it off)' },
  },
  async run(ctx, { opts }) {
    const require = opts.require ?? 'open'
    if (!REQUIRE.includes(require)) fail('usage', `--require must be ${REQUIRE.join(' or ')}.`)
    const result = await checkAll(ctx, { base: opts.base ?? null, require, working: opts.working !== false })
    const errors = result.problems.filter((problem) => problem.level === 'error')
    const warnings = result.problems.filter((problem) => problem.level === 'warn')
    // At a tier that only warns, an uncovered file still passes: say how many, instead of "all covered".
    const notCovered = new Set(warnings.filter((problem) => COVERAGE_CODES.includes(problem.code)).map((problem) => problem.message.split(':')[0])).size
    const noBaseline = result.problems.some((problem) => problem.code === 'no-baseline')
    const coverage = noBaseline ? 'not checked until the baseline is committed' : notCovered ? `${notCovered} of them not covered${require === 'approved' ? ' by an approved change' : ''} (this tier only warns)` : `all covered${require === 'approved' ? ' by approved changes' : ''}`
    const text = [
      result.ok ? `OK: ${result.streams.length} record(s), every chain verifies; ${result.governed.length} changed governed file(s), ${coverage}.` : `FAILED: ${errors.length} problem(s).`,
      ...problemLines([...errors, ...warnings]),
      ...(result.extensions.length ? [`Also ran: ${result.extensions.join(', ')}.`] : []),
    ]
    return { text, data: result, exitCode: result.ok ? 0 : 1 }
  },
}

const state = {
  name: 'state',
  group: GROUP,
  summary: 'Print the derived state of the project as JSON (what the dashboard reads)',
  usage: './franken state [--out <file>] [--no-manifests]',
  options: { out: { type: 'string', help: 'write to a file' }, manifests: { type: 'boolean', help: 'hash the files in each open change\'s scope (default on)' } },
  run(ctx, { opts }) {
    const file = resolveOut(ctx, opts.out, { command: 'state' }) // lib/out.mjs: never a record, a generated or a governed file
    const data = buildState(ctx, { manifests: opts.manifests !== false })
    if (file) {
      writeOut(file, `${JSON.stringify(data, null, 2)}\n`) // renamed over the target: a hard link is replaced, not written through
      return { text: `State written to ${path.relative(ctx.cwd, file) || file}`, data: { ok: true, out: file } }
    }
    return { text: jsonVisible(JSON.stringify(data, null, 2)), data }
  },
}

export default [verify, check, state]
