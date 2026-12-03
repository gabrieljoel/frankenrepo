// Reference library commands: where the library stands, and a human marking a clause verified.
// `refs list` lives in commands/admin.mjs; these two complete the set.
import { HUMAN_VERIFIED, UNVERIFIED, WEB_CHECKED, libraryReport, verifyClause } from '../lib/refs.mjs'
import { DIRS, FILES } from '../lib/paths.mjs'
import { fail } from '../lib/util.mjs'

const GROUP = 'Setup'
const STATUS_ORDER = [HUMAN_VERIFIED, WEB_CHECKED, UNVERIFIED]
const STATUS_COLUMNS = ['human', 'web', 'none'] // column headings for STATUS_ORDER, in the same order
const SHORT_COLUMN = 24
const COUNT_COLUMN = 7
const ID_COLUMN = 36

const refsVerify = {
  name: 'refs verify',
  group: GROUP,
  summary: 'A human at a terminal marks a clause human-verified, saying what it was checked against',
  usage: './franken refs verify <clause-id> --source "<what it was checked against>" [--as <signer-id>]',
  detail:
    'Read the clause in the real source first. The command shows the clause, asks you to type your full name,\nand records human-verified with your signer id, the date and the source you name. Agents are refused.\nThe library files are governed: commit the edit under a change record.',
  options: {
    source: { type: 'string', required: true, help: 'what you checked it against: edition, clause, how you read it' },
    as: { type: 'string', help: 'your signer id, if your git email does not identify you' },
  },
  async run(ctx, { opts, positionals }) {
    const clauseId = positionals[0]
    if (!clauseId) fail('usage', `Which clause? Usage: ${refsVerify.usage}`)
    if (positionals.length > 1) fail('usage', `Verify one clause at a time. Usage: ${refsVerify.usage}`)
    const result = await verifyClause(ctx, clauseId, { source: opts.source, as: opts.as })
    return {
      text: [`${result.clause} is now human-verified by ${result.verification.name} (${result.verification.at}).`, `${result.file} is a governed file: commit this edit under a change record that covers ${DIRS.references}/.`],
      data: { ok: true, ...result },
    }
  },
}

const refsCheck = {
  name: 'refs check',
  group: GROUP,
  summary: 'Report clauses by verification status, the control catalogue coverage and library problems',
  usage: './franken refs check [--standard <id>] [--uncited]',
  detail: `Reads ${DIRS.references}/ and ${FILES.controls}. Exit 1 when the library or the catalogue has an error;\nwarnings (an unverified clause with no reason, a superseded standard, an enforcement point no control uses) do not fail it.`,
  options: {
    standard: { type: 'string', help: 'only this standard' },
    uncited: { type: 'boolean', help: 'list the clauses no control cites' },
  },
  run(ctx, { opts }) {
    const report = libraryReport(ctx.root)
    const standards = report.standards.filter((standard) => !opts.standard || standard.id === opts.standard)
    if (opts.standard && !standards.length) fail('usage', `There is no standard "${opts.standard}" in ${DIRS.references}/. Standards: ${report.standards.map((standard) => standard.id).join(', ') || 'none'}.`)
    const inScope = (id) => !opts.standard || id.startsWith(`${opts.standard}:`)
    const clauses = report.clauses.filter((clause) => inScope(clause.id))
    const count = (status) => clauses.filter((clause) => clause.status === status).length
    const lines = []
    if (!report.standards.length) lines.push(`The reference library is empty (${DIRS.references}/).`)
    else {
      lines.push(`Reference library: ${standards.length} standard(s), ${clauses.length} clause(s): ${STATUS_ORDER.map((status) => `${count(status)} ${status}`).join(', ')}.`, '')
      lines.push(`  ${''.padEnd(SHORT_COLUMN)}${['all', ...STATUS_COLUMNS].map((label) => label.padStart(COUNT_COLUMN)).join('')}   status`)
      for (const standard of standards) {
        const split = STATUS_ORDER.map((status) => String(standard.counts[status]).padStart(COUNT_COLUMN)).join('')
        lines.push(`  ${standard.short.padEnd(SHORT_COLUMN)}${String(standard.total).padStart(COUNT_COLUMN)}${split}   ${standard.status}`)
      }
      const unverified = clauses.filter((clause) => clause.status === UNVERIFIED)
      if (unverified.length) lines.push('', 'Unverified:', ...unverified.map((clause) => `  ${clause.id.padEnd(ID_COLUMN)} ${clause.reason ?? '(no reason given)'}`))
      if (opts.uncited) {
        const uncited = report.uncited.filter(inScope)
        lines.push('', uncited.length ? `Not cited by any control (${uncited.length}):` : 'Every clause is cited by at least one control.', ...uncited.map((id) => `  ${id}`))
      }
    }
    const { controls } = report
    lines.push('')
    if (!controls.count) lines.push(`No control catalogue (${FILES.controls}).`)
    else {
      const points = Object.keys(controls.enforcement_points).length
      lines.push(
        `Controls: ${controls.count}. Enforcement points used: ${points - controls.unused_points.length} of ${points}; procedures: ${Object.keys(controls.procedures).sort().join(', ') || 'none'}.`,
        `  Per tier: ${Object.entries(controls.tiers).map(([tier, n]) => `${tier} ${n}`).join(', ')}.`,
      )
    }
    const errors = report.problems.filter((problem) => problem.level === 'error')
    const warnings = report.problems.filter((problem) => problem.level === 'warn')
    if (report.problems.length) lines.push('', 'Problems:', ...[...errors, ...warnings].map((problem) => `  ${problem.level === 'error' ? 'ERROR' : 'warn '}  ${problem.where}: ${problem.message}`))
    lines.push('', report.ok ? `OK: no errors${warnings.length ? `, ${warnings.length} warning(s)` : ''}.` : `FAILED: ${errors.length} error(s).`)
    if (count(HUMAN_VERIFIED) < clauses.length) lines.push('A human checks a clause against the source with: ./franken refs verify <clause-id> --source "<what it was checked against>"')
    return { text: lines, data: report, exitCode: report.ok ? 0 : 1 }
  },
}

export default [refsVerify, refsCheck]
