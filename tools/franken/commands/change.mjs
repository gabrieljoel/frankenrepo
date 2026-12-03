// Change control commands: raise a change, define it, do it, prove it, review it, sign it, close it.
import fs from 'node:fs'
import { UNATTRIBUTED } from '../lib/actor.mjs'
import { parsePairs } from '../lib/args.mjs'
import { short } from '../lib/canon.mjs'
import {
  addEvidenceFile,
  addEvidenceNote,
  addEvidenceRun,
  addNote,
  addRequirement,
  assessRisk,
  cancelChange,
  changeScope,
  closeChange,
  inspectChange,
  openChange,
  recordDeviation,
  recordPlan,
  recordReview,
  recordWork,
  retireRequirement,
  signChange,
} from '../lib/changes.mjs'
import { loadProject } from '../lib/config.mjs'
import { nextChangeId } from '../lib/ids.mjs'
import { CHANGE_KINDS, SIGNATURE_MEANINGS, TIERS } from '../lib/events.mjs'
import { BEFORE_WORK_GATES, GATES, blockers, gatesBefore } from '../lib/gates.mjs'
import { listStreamIds, streamFile } from '../lib/ledger.mjs'
import { buildState } from '../lib/state.mjs'
import { asArray, fail } from '../lib/util.mjs'
import { visible } from '../lib/text.mjs'

const GROUP = 'Change control'
const MARK = { done: '✓', open: '·', stale: '~', rejected: '✗', na: '–' }
const RISK_NUMBERS = ['severity', 'probability', 'detectability']
const TITLE_COLUMN = 52

const SHELL_SAFE = /^[A-Za-z0-9_\/:=.,@%+-]+$/
const shellQuote = (word) => (SHELL_SAFE.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`)

// Stored text on its own line each, with any character that could redraw a terminal escaped (lib/text.mjs).
const printable = (lines) => lines.map((line) => visible(line))

const unmatchedLines = (globs) => globs.map((glob) => `Warning: "${glob}" matches no file yet. Check the path if you expected it to.`)

const needId = (positionals, usage) => {
  const id = positionals[0]
  if (!id) fail('usage', `Which change? Usage: ${usage}`)
  return id
}

// A change id that names no readable change: say whether it is the wrong kind of id, missing, or damaged.
function noSuchChange(ctx, id) {
  if (/^HR-\d{4,}$/.test(id)) fail('bad-id', `${id} is a human record, not a change. Show it with ./franken human list ${id}.`)
  if (!/^CR-\d{4,}$/.test(id)) fail('bad-id', `"${id}" is not a change record id. Change records look like CR-0001; ./franken list shows them.`)
  if (!fs.existsSync(streamFile(ctx.root, id))) fail('unknown-record', `${id} does not exist. ./franken list shows the changes there are.`)
  fail('unknown-record', `${id} is damaged and cannot be read. Run ./franken verify.`)
}

function gateLines(view) {
  const lines = []
  for (const gate of view.gates) {
    lines.push(`  ${MARK[gate.status]} ${gate.label.padEnd(24)} ${gate.required ? gate.detail : `not required (${gate.detail})`}`)
    if (gate.required && gate.status !== 'done') for (const line of gate.missing) lines.push(`      needs: ${line}`)
  }
  return lines
}

function describe(view) {
  const lines = [
    `${view.id}  ${view.title}`,
    `  ${view.kind} change, tier ${view.tier}, ${view.status}${view.closed ? '' : `, phase: ${view.phase}`}`,
    `  why: ${view.reason}`,
    `  scope: ${view.scope.length ? view.scope.join(', ') : '(no files)'}`,
    ...(view.below_tier ? ['', `  WARNING: ${view.below_tier.why} Signing it would not change that.`] : []),
    '',
    ...gateLines(view),
  ]
  if (view.next_step) lines.push('', `Next: ${view.next_step}`)
  if (view.next_step && view.next_note) lines.push(`  ${view.next_note}`)
  return lines
}

const status = {
  name: 'status',
  group: GROUP,
  summary: 'What needs attention, or the gates of one change',
  usage: './franken status [CR-0001]',
  options: {},
  run(ctx, { positionals }) {
    const state = buildState(ctx)
    if (positionals[0]) {
      const view = state.changes.find((change) => change.id === positionals[0])
      if (!view) noSuchChange(ctx, positionals[0])
      return { text: printable(describe(view)), data: view }
    }
    const open = state.changes.filter((change) => !change.closed)
    const lines = [
      `${state.project.title}  (${state.project.type_label}, tier ${state.project.tier} ${state.project.tier_name})`,
      state.integrity.ok ? `Every chain verifies: ${state.integrity.streams.length} record(s), ${state.integrity.warnings.length} warning(s)` : `RECORDS DAMAGED: ${state.integrity.errors.length} problem(s). Run ./franken verify.`,
      '',
      state.inbox.length ? 'Needs attention:' : 'Nothing needs attention.',
      // A change below the project's tier gets the whole sentence (CONTRACT C6): why it covers nothing and what to do.
      ...state.inbox.flatMap((item) => [`  [${item.for}] ${item.title}`, ...(item.kind === 'tier-below' ? [`      ${item.detail}`] : []), `      ${item.command}`]),
      '',
      open.length ? 'Open changes:' : 'No open changes.',
      ...open.map((change) => `  ${change.id}  ${change.title.slice(0, TITLE_COLUMN).padEnd(TITLE_COLUMN)}  ${change.status} (${change.phase})`),
    ]
    return { text: printable(lines), data: { project: state.project, integrity: { ok: state.integrity.ok }, inbox: state.inbox, open: open.map(({ id, title, status: changeStatus, phase }) => ({ id, title, status: changeStatus, phase })) } }
  },
}

const show = {
  name: 'show',
  group: GROUP,
  summary: 'The full history of one change',
  usage: './franken show CR-0001',
  options: {},
  run(ctx, { positionals }) {
    const id = needId(positionals, show.usage)
    const state = buildState(ctx)
    const view = state.changes.find((change) => change.id === id)
    if (!view) noSuchChange(ctx, id)
    const lines = [...describe(view), '', 'History:', ...view.timeline.map((entry) => `  #${String(entry.seq).padStart(2)}  ${entry.at.slice(0, 16).replace('T', ' ')}  ${entry.by.padEnd(26)} ${entry.summary}`), '', `Record head ${short(view.head)}${view.manifest ? `, manifest ${short(view.manifest.sha256)} over ${view.manifest.files} file(s)` : ''}`]
    return { text: printable(lines), data: view }
  },
}

const list = {
  name: 'list',
  group: GROUP,
  summary: 'Open change records and their status (--all adds closed ones)',
  usage: './franken list [--all]',
  options: { all: { type: 'boolean', help: 'include closed and cancelled changes' } },
  run(ctx, { opts }) {
    const state = buildState(ctx, { manifests: true })
    const rows = state.changes.filter((change) => opts.all || !change.closed)
    return { text: rows.length ? printable(rows.map((change) => `${change.id}  ${change.tier}  ${change.status.padEnd(11)} ${change.title}`)) : ['No changes.'], data: rows.map(({ id, title, tier, status: changeStatus, phase, kind }) => ({ id, title, tier, status: changeStatus, phase, kind })) }
  },
}

const open = {
  name: 'open',
  group: GROUP,
  summary: 'Raise a change: what and why, before any work',
  usage: './franken open --title "<what>" --reason "<why>" [--kind code] [--scope "code/**"]... [--source HS-0001]...',
  options: {
    title: { type: 'string', required: true, help: 'what is changing' },
    reason: { type: 'string', required: true, help: 'why it is needed' },
    kind: { type: 'string', help: `one of ${CHANGE_KINDS.join(', ')} (default code)` },
    scope: { type: 'list', help: 'path or glob this change may touch; repeat for more' },
    source: { type: 'list', split: true, help: 'human statement that asked for it (HS-0001); repeat for more' },
    tier: { type: 'string', help: `ask for more rigor than the project default (${TIERS.join(', ')})` },
    corrects: { type: 'string', help: 'the change this one corrects (CR-0001)' },
    'requested-by': { type: 'string', help: 'who asked, if not the actor' },
    'external-ref': { type: 'string', help: 'ticket or issue link' },
  },
  run(ctx, { opts }) {
    const { id, unmatched } = openChange(ctx, { title: opts.title, reason: opts.reason, kind: opts.kind, scope: opts.scope, sources: opts.source ?? opts.sources, tier: opts.tier, corrects: opts.corrects ?? null, requested_by: opts.requested_by, external_ref: opts.external_ref })
    const tier = inspectChange(ctx, id, { manifest: false }).agg.tier
    return { text: [`Opened ${id} at tier ${tier}.`, ...unmatchedLines(unmatched), `Next: ./franken status ${id}`], data: { ok: true, id, tier, unmatched } }
  },
}

const scope = {
  name: 'scope',
  group: GROUP,
  summary: 'Widen or narrow the paths a change may touch',
  usage: './franken scope CR-0001 --add "docs/**" --reason "<why>"',
  options: { add: { type: 'list', help: 'path or glob to add' }, remove: { type: 'list', help: 'path or glob to remove' }, reason: { type: 'string', required: true, help: 'why the scope is changing' } },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, scope.usage)
    const { unmatched } = changeScope(ctx, id, { add: opts.add, remove: opts.remove, reason: opts.reason })
    const current = inspectChange(ctx, id, { manifest: false }).agg.scope
    return { text: [`${id} scope: ${current.join(', ') || '(no files)'}`, ...unmatchedLines(unmatched)], data: { ok: true, id, scope: current, unmatched } }
  },
}

const reqAdd = {
  name: 'req add',
  group: GROUP,
  summary: 'Add a requirement with its acceptance criterion and sources',
  usage: './franken req add CR-0001 --text "<what must be true>" --acceptance "<how we will know>" [--source HS-0001]... [--ref iso-9001-2015:8.5.6]...',
  options: {
    text: { type: 'string', required: true, help: 'what must be true when the change is done' },
    acceptance: { type: 'string', help: 'how it will be verified' },
    source: { type: 'list', split: true, help: 'human statement it comes from; repeat for more' },
    ref: { type: 'list', split: true, help: 'reference clause it satisfies; repeat for more' },
    priority: { type: 'string', help: 'must, should or could (default must)' },
  },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, reqAdd.usage)
    const added = addRequirement(ctx, id, { text: opts.text, acceptance: opts.acceptance, sources: opts.source ?? opts.sources, refs: opts.ref ?? opts.refs, priority: opts.priority })
    return { text: `Added ${added.id}.`, data: { ok: true, id: added.id } }
  },
}

const reqRetire = {
  name: 'req retire',
  group: GROUP,
  summary: 'Retire a requirement that no longer applies',
  usage: './franken req retire CR-0001 --id R2 --reason "<why>"',
  options: { id: { type: 'string', required: true, help: 'the requirement (R2 or CR-0001.R2)' }, reason: { type: 'string', required: true, help: 'why it no longer applies' } },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, reqRetire.usage)
    retireRequirement(ctx, id, { requirement: opts.id, reason: opts.reason })
    return { text: `Retired ${opts.id} of ${id}.`, data: { ok: true } }
  },
}

const risk = {
  name: 'risk',
  group: GROUP,
  summary: 'Record the risk assessment',
  usage: './franken risk CR-0001 --item "hazard=<what could go wrong>; severity=3; probability=2; mitigation=<what we do>" [--item ...]',
  detail: 'Each --item is key=value pairs separated by ";". Keys: hazard, cause, effect, severity (1-5), probability (1-5),\ndetectability (1-5, where 5 is hardest to detect), mitigation, residual (low, medium, high).\nAgents can pass the whole assessment as JSON: --data \'{"items":[{...}],"rationale":"..."}\'.',
  options: {
    item: { type: 'list', help: 'one risk, as key=value pairs; repeat for more' },
    method: { type: 'string', help: 'simple or fmea (default: what the tier asks for)' },
    overall: { type: 'string', help: 'low, medium or high (default: derived from the worst risk)' },
    rationale: { type: 'string', help: 'why the risks are what they are, or why there are none (required when --overall is lower than derived)' },
  },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, risk.usage)
    const items = [...asArray(opts.items), ...asArray(opts.item)].map((item) => parsePairs(item, RISK_NUMBERS))
    const event = assessRisk(ctx, id, { method: opts.method, items, overall: opts.overall, rationale: opts.rationale })
    return { text: `Risk assessment recorded for ${id}: ${event.data.items.length} risk(s), overall ${event.data.overall}.`, data: { ok: true, overall: event.data.overall } }
  },
}

const plan = {
  name: 'plan',
  group: GROUP,
  summary: 'Record the plan, including how to undo it',
  usage: './franken plan CR-0001 --summary "<approach>" --step "<step>"... --rollback "<how to undo>" [--test-strategy "<how it will be verified>"]',
  options: {
    summary: { type: 'string', required: true, help: 'the approach in a sentence or two' },
    step: { type: 'list', help: 'one step; repeat for more' },
    rollback: { type: 'string', help: 'how to undo the change' },
    'test-strategy': { type: 'string', help: 'how it will be verified' },
  },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, plan.usage)
    recordPlan(ctx, id, { summary: opts.summary, steps: [...asArray(opts.steps), ...asArray(opts.step)], rollback: opts.rollback, test_strategy: opts.test_strategy })
    return { text: `Plan recorded for ${id}.`, data: { ok: true } }
  },
}

const work = {
  name: 'work',
  group: GROUP,
  summary: 'Record work done. Refused until the change is defined well enough for its tier',
  usage: './franken work CR-0001 --summary "<what was done>" [--files <path>]...',
  options: { summary: { type: 'string', required: true, help: 'what was done' }, files: { type: 'list', split: true, help: 'files touched; repeat or separate with commas' }, commit: { type: 'string', help: 'git commit that holds the work' } },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, work.usage)
    recordWork(ctx, id, { summary: opts.summary, files: opts.files, commit: opts.commit })
    return { text: `Work recorded on ${id}.`, data: { ok: true } }
  },
}

const COVERS = { type: 'list', split: true, help: 'requirements this proves (R1,R2)' }

const evidenceRun = {
  name: 'evidence run',
  group: GROUP,
  summary: 'Run a command and keep its output and exit code as evidence',
  usage: './franken evidence run CR-0001 [--covers R1,R2] [--title "<label>"] -- <command>',
  options: { covers: COVERS, title: { type: 'string', help: 'a label for this evidence' }, 'timeout-ms': { type: 'number', help: 'stop the command after this long' } },
  run(ctx, { opts, positionals, rest }) {
    const id = needId(positionals, evidenceRun.usage)
    // One argument after "--" is taken as a whole shell command. Several are the words of one command:
    // each is quoted again, so `-- node -e "process.exit(0)"` runs as typed.
    const command = rest?.length ? (rest.length === 1 ? rest[0] : rest.map(shellQuote).join(' ')) : opts.command
    // spawnSync takes a whole, positive number of milliseconds; anything else would end in a RangeError.
    if (opts.timeout_ms !== undefined && !(Number.isInteger(opts.timeout_ms) && opts.timeout_ms > 0)) fail('usage', `--timeout-ms is a whole number of milliseconds above 0, such as --timeout-ms 60000; got ${opts.timeout_ms}. Leave it out for the default.`)
    const result = addEvidenceRun(ctx, id, { command, covers: opts.covers, title: opts.title, ...(opts.timeout_ms !== undefined ? { timeout_ms: opts.timeout_ms } : {}) })
    const exit = result.exit_code === null ? `no exit code: ${result.reason}` : `exit ${result.exit_code}`
    return { text: `${result.id} ${result.result === 'pass' ? 'passed' : 'FAILED'} (${exit}). Output kept in ${result.artifact}`, data: { ok: true, id: result.id, result: result.result, exit_code: result.exit_code, reason: result.reason, artifact: result.artifact }, exitCode: result.result === 'pass' ? 0 : 1 }
  },
}

const evidenceAttach = {
  name: 'evidence attach',
  group: GROUP,
  summary: 'Attach a file (a screenshot, a report) as evidence',
  usage: './franken evidence attach CR-0001 --file <path> --result pass [--covers R1]',
  options: { file: { type: 'string', required: true, help: 'the file to keep' }, result: { type: 'string', required: true, help: 'pass or fail' }, covers: COVERS, title: { type: 'string', help: 'a label for this evidence' } },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, evidenceAttach.usage)
    const result = addEvidenceFile(ctx, id, { file: opts.file, result: opts.result, covers: opts.covers, title: opts.title })
    return { text: `${result.id} recorded (${result.result}). Kept as ${result.artifact}`, data: { ok: true, id: result.id, artifact: result.artifact } }
  },
}

const evidenceNote = {
  name: 'evidence note',
  group: GROUP,
  summary: 'Record an inspection in words (does not count as an executed run)',
  usage: './franken evidence note CR-0001 --text "<what was checked and what was seen>" --result pass [--covers R1]',
  options: { text: { type: 'string', required: true, help: 'what was checked and what was seen' }, result: { type: 'string', required: true, help: 'pass or fail' }, covers: COVERS, title: { type: 'string', help: 'a label for this evidence' } },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, evidenceNote.usage)
    const result = addEvidenceNote(ctx, id, { text: opts.text, result: opts.result, covers: opts.covers, title: opts.title })
    return { text: `${result.id} recorded (${result.result}).`, data: { ok: true, id: result.id } }
  },
}

const review = {
  name: 'review',
  group: GROUP,
  summary: 'Record an independent review: approve, reject or comment',
  usage: './franken review CR-0001 --verdict reject --reasoning "<what was checked>" --finding "severity=major; claim=<what is wrong>; proof=<how you know>"',
  detail: 'A review is refused from anyone who recorded work on the change. A rejection needs at least one finding.\nA verdict belongs to a reviewer and a lens (no --lens is its own lens). A rejection stands until the same\nreviewer records a later approve or reject in the same lens: work, a comment, another reviewer or another lens\ndoes not clear it. It blocks approval at every tier, and its reviewer cannot record the rework.\nWhere the tier requires a review, an approval counts only once the evidence is complete and passing, and only\nfrom a reviewer who said who they are (FRANKEN_ACTOR). The engine does not check the reviewer\'s org role.\nFinding severities: blocker, major, minor, info.',
  options: {
    verdict: { type: 'string', required: true, help: 'approve, reject or comment' },
    reasoning: { type: 'string', required: true, help: 'what was checked and what it showed' },
    finding: { type: 'list', help: 'one finding, as key=value pairs; repeat for more' },
    role: { type: 'string', help: 'skeptic, peer, qa or director (default: from the reviewer\'s role in org/agents, else skeptic)' },
    lens: { type: 'string', help: 'the angle this review took (correctness, security, ...); verdicts stand per reviewer and lens' },
  },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, review.usage)
    const findings = [...asArray(opts.findings), ...asArray(opts.finding)].map((item) => parsePairs(item))
    const result = recordReview(ctx, id, { verdict: opts.verdict, reasoning: opts.reasoning, findings, role: opts.role, lens: opts.lens })
    // An approval from an agent that did not say who it is does not count at the review gate (lib/gates.mjs).
    const unnamed = ctx.actor?.kind === 'agent' && ctx.actor.id === UNATTRIBUTED && result.verdict === 'approve'
    const warning = unnamed ? [`Warning: recorded as agent:${UNATTRIBUTED}, so this approval does not count at the review gate. Record it again as FRANKEN_ACTOR=agent:<your id>.`] : []
    return { text: [`${result.id} recorded: ${result.verdict}.`, ...warning], data: { ok: true, id: result.id, verdict: result.verdict } }
  },
}

const sign = {
  name: 'sign',
  group: GROUP,
  summary: 'A human signs: approval, requirements approval or rejection',
  usage: './franken sign CR-0001 [--meaning approval] [--role owner] [--method typed|ssh] [--key ~/.ssh/id_ed25519]',
  detail: 'Needs a human at an interactive terminal who is listed in qms/signers.json. You are shown what you are signing\nand type your full name. With --method ssh your SSH key signs it, so anyone can check the signature later.\nA rejection needs --reason.',
  options: {
    meaning: { type: 'string', help: `${SIGNATURE_MEANINGS.join(', ')} (default approval)` },
    role: { type: 'string', help: 'the role you sign in, if you hold more than one' },
    reason: { type: 'string', help: 'why (required for a rejection)' },
    method: { type: 'string', help: 'typed or ssh (default: what the tier asks for)' },
    key: { type: 'string', help: 'SSH private key to sign with' },
    as: { type: 'string', help: 'signer id, when your git email does not identify you' },
  },
  async run(ctx, { opts, positionals }) {
    const id = needId(positionals, sign.usage)
    const meaning = opts.meaning ?? 'approval'
    if (!SIGNATURE_MEANINGS.includes(meaning)) fail('usage', `--meaning must be one of ${SIGNATURE_MEANINGS.join(', ')}.`)
    const result = await signChange(ctx, id, { meaning, role: opts.role, reason: opts.reason, method: opts.method, key: opts.key, as: opts.as })
    const view = buildState(ctx).changes.find((change) => change.id === id)
    const carried = result.carried.map((line) => `Carried over: ${line}`)
    return { text: [`Signed: ${result.id} (${result.meaning}, as ${result.role}, ${result.method}).`, ...carried, `${id} is now ${view.status}.${view.next_step ? ` Next: ${view.next_step}${view.next_note ? ` (${view.next_note.replace(/\.$/, '')})` : ''}` : ''}`], data: { ok: true, id: result.id, status: view.status, carried: result.carried } }
  },
}

const close = {
  name: 'close',
  group: GROUP,
  summary: 'Close an approved change',
  usage: './franken close CR-0001 [--note "<release note>"]',
  options: { note: { type: 'string', help: 'a note for the record' } },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, close.usage)
    closeChange(ctx, id, { note: opts.note })
    return { text: `${id} closed (released).`, data: { ok: true, id } }
  },
}

const cancel = {
  name: 'cancel',
  group: GROUP,
  summary: 'Cancel a change that will not go ahead',
  usage: './franken cancel CR-0001 --reason "<why>"',
  options: { reason: { type: 'string', required: true, help: 'why it is cancelled' } },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, cancel.usage)
    const { carried } = cancelChange(ctx, id, { reason: opts.reason })
    const lines = carried.map((item) => `  ${item.id} by ${item.by}${item.lens ? ` (${item.lens} lens)` : ''}`)
    const text = carried.length ? [`${id} cancelled. Its standing rejection${carried.length === 1 ? ' carries' : 's carry'} over to every change whose scope overlaps ${id}, open now or opened later. Each such change needs the same reviewer's own approve or reject in that lens on it:`, ...lines] : `${id} cancelled.`
    return { text, data: { ok: true, id, carried } }
  },
}

const deviation = {
  name: 'deviation',
  group: GROUP,
  summary: 'Record that something approved turned out wrong, and why',
  usage: './franken deviation CR-0001 --summary "<what went wrong>" --root-cause "<why>" [--severity major] [--attributed-to agent:<id>] [--corrective CR-0002]',
  options: {
    summary: { type: 'string', required: true, help: 'what went wrong' },
    'root-cause': { type: 'string', required: true, help: 'why it went wrong' },
    severity: { type: 'string', help: 'minor, major or critical (default minor)' },
    'detected-by': { type: 'string', help: 'who or what found it' },
    'attributed-to': { type: 'string', help: 'the agent or person whose step let it through (agent:<id>)' },
    corrective: { type: 'string', help: 'the change that fixes it (CR-0002)' },
  },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, deviation.usage)
    const result = recordDeviation(ctx, id, { summary: opts.summary, root_cause: opts.root_cause, severity: opts.severity, detected_by: opts.detected_by, attributed_to: opts.attributed_to ?? null, corrective: opts.corrective ?? null })
    return { text: `${result.id} recorded.`, data: { ok: true, id: result.id } }
  },
}

const note = {
  name: 'note',
  group: GROUP,
  summary: 'Add a note to a change record',
  usage: './franken note CR-0001 --text "<note>"',
  options: { text: { type: 'string', required: true, help: 'the note' } },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, note.usage)
    addNote(ctx, id, { text: opts.text })
    return { text: `Note added to ${id}.`, data: { ok: true } }
  },
}

const READINESS = {
  'ready-for-work': BEFORE_WORK_GATES,
  'ready-for-approval': gatesBefore('approval'),
  'ready-to-close': GATES.map((item) => item.key),
}

const gate = {
  name: 'gate',
  group: GROUP,
  summary: 'Exit 0 if a change has passed a gate, 1 if not (for workflows, hooks and CI)',
  usage: `./franken gate CR-0001 --require <${[...Object.keys(READINESS), ...GATES.map((item) => item.key)].join('|')}>`,
  options: { require: { type: 'string', required: true, help: 'a gate, or ready-for-work, ready-for-approval, ready-to-close' } },
  run(ctx, { opts, positionals }) {
    const id = needId(positionals, gate.usage)
    const keys = READINESS[opts.require] ?? (GATES.some((item) => item.key === opts.require) ? [opts.require] : null)
    if (!keys) fail('usage', `Unknown gate "${opts.require}". Usage: ${gate.usage}`)
    const { report } = inspectChange(ctx, id)
    const blocking = blockers(report, keys)
    const stuck = report.gates.filter((item) => keys.includes(item.key) && item.required && item.status !== 'done')
    const ok = stuck.length === 0
    return {
      text: ok ? `${id}: ${opts.require} passed.` : printable([`${id}: ${opts.require} NOT passed.`, ...(blocking.length ? blocking : stuck.map((item) => `${item.label}: ${item.detail}`)).map((line) => `  - ${line}`)]),
      data: { ok, id, require: opts.require, status: report.status, phase: report.phase, blockers: blocking },
      exitCode: ok ? 0 : 1,
    }
  },
}

const next = {
  name: 'next',
  group: GROUP,
  summary: 'The next free change id, above every id on any branch, and the project tier (for scripts)',
  usage: './franken next',
  options: {},
  run(ctx) {
    const ids = listStreamIds(ctx.root, 'CR')
    const project = loadProject(ctx.root)
    const nextId = nextChangeId(ctx.root)
    return { text: `${nextId} is the next free change id. ${ids.length} change record(s); project tier ${project.tier}.`, data: { next: nextId, count: ids.length, last: ids.at(-1) ?? null, tier: project.tier } }
  },
}

export default [status, list, show, open, scope, reqAdd, reqRetire, risk, plan, work, evidenceRun, evidenceAttach, evidenceNote, review, sign, close, cancel, deviation, note, gate, next]
