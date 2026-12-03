// The wiki export: QMS views from the project state, written into the claude-obsidian vault as one
// transaction bundle. The vault root is the repo root (see .claude-obsidian.json). The plugin's core owns
// every write to the vault: this module only drafts the bundle and, when asked, hands it to the core's
// own `transaction inspect` and `transaction apply`. It never writes under wiki/ itself.
//
// planExport() is pure: the same state and the same vault files give the same bundle, byte for byte.
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DIRS, at } from './paths.mjs'
import { fail } from './util.mjs'

export const WIKI = {
  index: 'wiki/index.md',
  log: 'wiki/log.md',
  qms: 'wiki/meta/qms',
  bundles: `${DIRS.local}/wiki`,
}

// The transaction format the plugin core accepts (skills/wiki/references/operation-transactions.md).
export const BUNDLE_SCHEMA = 'claude-obsidian.transaction.v1'
// `generic` is the core's wiki-only operation type: a bundle of that type cannot write outside wiki/.
export const OPERATION_TYPE = 'generic'
const OPERATION_PREFIX = 'franken-wiki-export'
// Enough of the content hash to keep operation ids apart; the core caps an id at 128 characters.
const OPERATION_HASH_CHARS = 12

// The index section this export owns. Everything between the markers is replaced on each export.
export const INDEX_START = '<!-- franken:qms-views:start -->'
export const INDEX_END = '<!-- franken:qms-views:end -->'

// Where Claude Code keeps the plugin, under its config folder: plugins/cache/<marketplace>/<plugin>/<version>/.
const PLUGIN_CACHE = ['plugins', 'cache', 'agricidaniel-claude-obsidian', 'claude-obsidian']
const CORE_SCRIPT = path.join('scripts', 'claude-obsidian.py')
const PYTHON = 'python3'
// The core exits 75 when the vault changed after the bundle was drafted or another operation holds its lock.
export const CORE_CONFLICT_EXIT = 75
// The core's JSON output for a large plan can run to megabytes.
const CORE_MAX_BUFFER = 64 * 1024 * 1024

// Display order for change statuses; a status not listed here sorts after these.
const STATUS_ORDER = ['defining', 'in-progress', 'in-review', 'rejected', 'approved', 'released', 'cancelled']
const CLOSED_STATUSES = new Set(['released', 'cancelled'])
const ISO_DAY_CHARS = 10
const ISO_MINUTE_CHARS = 16

// ---------------------------------------------------------------------------------------------------------
// Markdown helpers. Every value from the records goes through inline(): record text must never turn into a
// wikilink (a dead link), a tag, a comment, HTML, a table break, or a command the docs check would read as
// one we wrote.

const MARKDOWN_SPECIALS = /[\\`*_[\]|#$^]/g
// Obsidian reads these only when doubled: a comment, a highlight, a strikethrough.
const DOUBLED_SPECIALS = /%%|==|~~/g
export function inline(value) {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(MARKDOWN_SPECIALS, (character) => `\\${character}`)
    .replace(DOUBLED_SPECIALS, (pair) => `\\${pair[0]}\\${pair[1]}`)
  // Record text may quote a command; the docs check reads "./franken <words>" as one we claim exists.
  return text.replace(/\.\/franken/g, '&#46;/franken')
}

const day = (iso) => (iso ? String(iso).slice(0, ISO_DAY_CHARS) : '')
const minute = (iso) => (iso ? String(iso).slice(0, ISO_MINUTE_CHARS).replace('T', ' ') : '')
const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`
const cell = (value) => (value === null || value === undefined || value === '' ? '' : inline(value))

function table(headers, rows, empty = 'None.') {
  if (!rows.length) return [empty]
  return [`| ${headers.join(' | ')} |`, `| ${headers.map(() => '---').join(' | ')} |`, ...rows.map((row) => `| ${row.map(cell).join(' | ')} |`)]
}

const statusRank = (status) => (STATUS_ORDER.includes(status) ? STATUS_ORDER.indexOf(status) : STATUS_ORDER.length)
const byStatus = (a, b) => statusRank(a) - statusRank(b) || a.localeCompare(b)

function countBy(items, key) {
  const counts = new Map()
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1)
  return counts
}

// ---------------------------------------------------------------------------------------------------------
// The generated pages. Each renders a body from the state alone; the frontmatter is added by planExport.

const changeRegister = (state) => {
  const changes = state.changes ?? []
  const open = changes.filter((change) => !change.closed)
  const closed = changes.filter((change) => change.closed)
  const counts = [...countBy(changes, (change) => change.status)].sort(([a], [b]) => byStatus(a, b))
  const integrity = state.integrity ?? {}
  const streams = integrity.streams?.length ?? 0
  const errors = integrity.errors?.length ?? 0
  const deviations = changes.flatMap((change) => (change.deviations ?? []).map((deviation) => ({ ...deviation, change: change.id })))
  return [
    '## Summary',
    '',
    `- Project: ${inline(state.project?.title ?? state.project?.name)}, tier ${inline(state.project?.tier)} (${inline(state.project?.tier_name)}), stage ${inline(state.project?.stage)}.`,
    `- Changes: ${changes.length ? counts.map(([status, count]) => `${count} ${inline(status)}`).join(', ') : 'none yet'}.`,
    `- Records: ${errors ? `${plural(errors, 'integrity error')} across ${plural(streams, 'record')}. Run \`./franken verify\` to see them.` : `all ${plural(streams, 'record')} verify.`}`,
    '',
    '## Open changes',
    '',
    ...table(
      // No "days open" column: it grows with the clock, and the page would change on every export.
      ['Change', 'Title', 'Kind', 'Tier', 'Status', 'Phase', 'Waits on', 'Opened', 'Last entry'],
      open.map((change) => [change.id, change.title, change.kind, change.tier, change.status, change.phase, change.awaiting, day(change.opened_at), day(change.updated_at)]),
    ),
    '',
    '## Closed changes',
    '',
    ...table(
      ['Change', 'Title', 'Kind', 'Tier', 'Outcome', 'Opened', 'Closed', 'Note'],
      closed.map((change) => [change.id, change.title, change.kind, change.tier, change.status, day(change.opened_at), day(change.closed.at), change.closed.note]),
    ),
    '',
    '## Deviations',
    '',
    ...table(
      ['Deviation', 'Change', 'Severity', 'What went wrong', 'Detected by', 'Attributed to', 'Corrected by'],
      deviations.map((deviation) => [deviation.id, deviation.change, deviation.severity, deviation.summary, deviation.detected_by, deviation.attributed_to, deviation.corrective]),
    ),
  ]
}

const traceMatrix = (state) => {
  const trace = state.trace ?? { rows: [], unaddressed: [], totals: {} }
  const totals = trace.totals ?? {}
  const sources = (row) => row.sources.map((source) => `${source.id} (${source.attested ? 'attested' : 'not attested'})`).join(', ')
  const refs = (row) => row.refs.map((ref) => `${ref.id} (${ref.verification})`).join(', ')
  const evidence = (row) => (row.evidence.id ? `${row.evidence.status} (${row.evidence.id})` : row.evidence.status)
  return [
    '## Summary',
    '',
    `- Requirements: ${totals.requirements ?? trace.rows.length}, of which ${totals.complete ?? 0} complete (passing current evidence on an approved or released change).`,
    `- Human statements: ${totals.statements ?? 0}. Directives nothing addresses: ${totals.unaddressed ?? trace.unaddressed.length}.`,
    '',
    '## Requirements',
    '',
    ...table(
      ['Requirement', 'Change', 'Status', 'What must be true', 'Sources', 'Clauses', 'Evidence', 'Complete'],
      trace.rows.map((row) => [row.requirement, row.change, row.change_status, row.text, sources(row), refs(row), evidence(row), row.complete ? 'yes' : 'no']),
    ),
    '',
    '## Directives nothing addresses',
    '',
    ...(trace.unaddressed.length
      ? trace.unaddressed.map((statement) => `- ${inline(statement.id)} (${inline(statement.record)}, ${statement.attested ? 'attested' : 'not attested'}): ${inline(statement.text)}`)
      : ['None. Every directive is cited by a change or a requirement.']),
  ]
}

const signatureLog = (state) => {
  const changes = state.changes ?? []
  const signatures = changes
    .flatMap((change) => (change.signatures ?? []).map((signature) => ({ ...signature, change: change.id })))
    .sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.id.localeCompare(b.id))
  // Every registered signer, whether or not they have signed yet, joined with their counts. A person who
  // signed or attested but is no longer on file in qms/signers.json still gets a row, marked as such.
  const cards = state.scorecards?.humans ?? []
  const cardById = new Map(cards.map((human) => [human.id, human]))
  const registered = state.signers ?? []
  const onFile = new Set(registered.map((signer) => signer.id))
  const signerRows = [
    ...registered.map((signer) => ({ ...cardById.get(signer.id), id: signer.id, name: signer.name, roles: (signer.roles ?? []).join(', '), status: signer.status })),
    ...cards.filter((human) => !onFile.has(human.id)).map((human) => ({ ...human, roles: '', status: 'not in qms/signers.json' })),
  ]
  const meanings = (counts) =>
    Object.entries(counts ?? {})
      .filter(([, count]) => count)
      .map(([meaning, count]) => `${meaning} ${count}`)
      .join(', ')
  // One row per sitting: the same person signing for several statements of one record at one moment.
  const sittings = new Map()
  for (const record of state.human?.records ?? []) {
    for (const statement of record.statements) {
      if (!statement.attested) continue
      const key = `${record.id}\u0000${statement.attested_by}\u0000${statement.attested_at}`
      if (!sittings.has(key)) sittings.set(key, { record: record.id, by: statement.attested_by, at: statement.attested_at, statements: [] })
      sittings.get(key).statements.push(statement.id)
    }
  }
  const attestations = [...sittings.values()].sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.record.localeCompare(b.record))
  const simulated = signatures.some((signature) => signature.method === 'simulated')
  return [
    '## Summary',
    '',
    `- Signatures: ${signatures.length}. Attestation sittings: ${attestations.length}.`,
    '- A typed signature records that someone at a terminal claimed to be the signer; it is not a cryptographic proof. SOP-003 states what each method proves.',
    ...(simulated ? ['- Signatures with the method "simulated" were made by a demo generator, not by a person.'] : []),
    '',
    '## Signers',
    '',
    'Everyone registered in qms/signers.json, with what they have signed so far.',
    '',
    ...table(
      ['Signer', 'Name', 'Roles', 'Status', 'Signatures', 'By meaning', 'Attestations', 'Changes', 'Median hours to sign'],
      signerRows.map((human) => [human.id, human.name, human.roles, human.status, human.signatures ?? 0, meanings(human.by_meaning), human.attestations ?? 0, human.changes ?? 0, human.median_hours_to_sign]),
      'None. No one is registered in qms/signers.json, so no one can sign yet.',
    ),
    '',
    '## Every signature',
    '',
    ...table(
      ['When (UTC)', 'Signature', 'Change', 'Name', 'Role', 'Meaning', 'Method', 'Reason'],
      signatures.map((signature) => [minute(signature.at), signature.id, signature.change, signature.name, signature.role, signature.meaning, signature.method, signature.reason]),
    ),
    '',
    '## Attestations of the human record',
    '',
    ...table(
      ['When (UTC)', 'Record', 'Attested by', 'Statements'],
      attestations.map((sitting) => [minute(sitting.at), sitting.record, sitting.by, sitting.statements.join(', ')]),
    ),
  ]
}

const humanRecordIndex = (state) => {
  const records = state.human?.records ?? []
  const totals = state.human?.totals ?? {}
  // Which requirements and changes cite each statement, so a reader can follow a quote to the work.
  const citedBy = new Map()
  const cite = (statement, by) => citedBy.set(statement, [...new Set([...(citedBy.get(statement) ?? []), by])])
  for (const change of state.changes ?? []) {
    if (change.status === 'cancelled') continue
    const active = (change.requirements ?? []).filter((requirement) => !requirement.retired)
    for (const requirement of active) for (const source of requirement.sources ?? []) cite(source, requirement.id)
    // A change that cites a statement directly is named only when none of its requirements already does.
    for (const source of change.sources ?? []) if (!active.some((requirement) => (requirement.sources ?? []).includes(source))) cite(source, change.id)
  }
  const statementLine = (statement) => {
    const parts = [
      `**${inline(statement.id)}**`,
      statement.at ? inline(statement.at) : null,
      inline(statement.speaker),
      inline(statement.kind),
      statement.withdrawn ? 'withdrawn' : statement.attested ? `attested by ${inline(statement.attested_by)} on ${day(statement.attested_at)}` : 'not attested',
      citedBy.has(statement.id) ? `cited by ${inline(citedBy.get(statement.id).join(', '))}` : null,
    ].filter(Boolean)
    return `- ${parts.join(' · ')}: ${inline(statement.text)}`
  }
  const lines = [
    '## Summary',
    '',
    `- Records: ${records.length}. Statements: ${totals.statements ?? 0}, of which ${totals.attested ?? 0} attested.`,
    '- Each statement is kept word for word in the record. An unattested statement was written down by someone else and has not been signed for yet.',
    '- A statement is attested by a registered signer. The engine does not check that the signer is the person who said it (SOP-009).',
  ]
  if (!records.length) return [...lines, '', '## Records', '', 'None yet.']
  for (const record of records) {
    lines.push(
      '',
      `## ${inline(record.id)}: ${inline(record.title)}`,
      '',
      `- Kind: ${inline(record.kind)}. Occurred: ${inline(record.occurred_at) || 'not given'}. Participants: ${inline((record.participants ?? []).join(', ')) || 'not given'}.`,
      `- Opened by ${inline(record.opened_by)} on ${day(record.opened_at)}.${record.note ? ` Note: ${inline(record.note)}` : ''}`,
      '',
      ...(record.statements.length ? record.statements.map(statementLine) : ['No statements recorded.']),
    )
  }
  return lines
}

const agentScorecards = (state) => {
  const agents = state.org?.agents ?? []
  const cards = state.scorecards?.agents ?? []
  const cardById = new Map(cards.map((card) => [card.id, card]))
  const known = new Set(agents.map((agent) => agent.id))
  const reviews = (card) => (card ? `${card.reviews_given.approve} / ${card.reviews_given.reject} / ${card.reviews_given.comment}` : '')
  const yieldOf = (card) => (card?.first_pass_yield === null || card?.first_pass_yield === undefined ? 'n/a' : `${card.first_pass_yield}%`)
  const stats = (card) => [card?.changes ?? 0, yieldOf(card), card?.approvals_received ?? 0, card?.rejections_received ?? 0, card?.deviations ?? 0, reviews(card) || '0 / 0 / 0', card?.activity ?? 0]
  const versions = cards.flatMap((card) => Object.entries(card.by_version ?? {}).map(([version, row]) => [card.id, version, row.changes, row.decided, row.first_pass, row.rejected]))
  const headers = ['Changes', 'First-pass yield', 'Approvals', 'Rejections', 'Deviations', 'Reviews given (approve / reject / comment)', 'Activity']
  return [
    '## Summary',
    '',
    `- Agents defined: ${agents.length}. Actors with a scorecard: ${cards.length}.`,
    '- First-pass yield is the share of decided changes an agent worked on that were approved without a rejection. The numbers come from the change records; `tools/franken/lib/metrics.mjs` defines them.',
    '',
    '## Agents',
    '',
    ...table(
      ['Agent', 'Department', 'Role', 'Model', 'Version', 'Status', ...headers],
      agents.map((agent) => [agent.id, agent.department, agent.role, agent.model, agent.version, agent.status, ...stats(cardById.get(agent.id))]),
      'No agents are defined in `org/agents/`.',
    ),
    '',
    '## Actors not in the org',
    '',
    ...table(
      ['Actor', ...headers],
      cards.filter((card) => !known.has(card.id)).map((card) => [card.id, ...stats(card)]),
      'None. Every agent that did work is defined in `org/agents/`.',
    ),
    '',
    '## By version',
    '',
    ...table(['Agent', 'Version', 'Changes', 'Decided', 'First pass', 'Rejected'], versions),
  ]
}

export const QMS_PAGES = [
  { slug: 'change-register', title: 'Change register', about: 'every change, its status and what it waits on', render: changeRegister },
  { slug: 'trace-matrix', title: 'Trace matrix', about: 'each requirement, the human statements it traces to, and its evidence', render: traceMatrix },
  { slug: 'signature-log', title: 'Signature log', about: 'who signed what, in which role, and when', render: signatureLog },
  { slug: 'human-record-index', title: 'Human record index', about: 'every statement, word for word, and what cites it', render: humanRecordIndex },
  { slug: 'agent-scorecards', title: 'Agent scorecards', about: "how often each agent's work was approved or rejected, by version", render: agentScorecards },
]

const pagePath = (page) => `${WIKI.qms}/${page.slug}.md`
const pageLink = (page) => `[[${pagePath(page).replace(/^wiki\//, '').replace(/\.md$/, '')}|${page.title}]]`

// The vault files the export reads: the index, the log and every generated page.
export const exportPaths = () => [WIKI.index, WIKI.log, ...QMS_PAGES.map(pagePath)]

function pageBody(page, state) {
  // The blank line after the frontmatter belongs to the body, so an unchanged page compares equal.
  return [
    '',
    `# ${page.title}`,
    '',
    `Generated from the records by \`./franken wiki export\`. The next export replaces this page: correct the records, not this page. It shows ${page.about}.`,
    '',
    `Navigation: [[index|Wiki index]] · ${QMS_PAGES.filter((other) => other !== page).map(pageLink).join(' · ')}`,
    '',
    ...page.render(state),
    '',
  ].join('\n')
}

// ---------------------------------------------------------------------------------------------------------
// Frontmatter: just enough parsing to keep `created` and to compare bodies. Pages this module writes use the
// plugin's flat property set (skills/wiki/references/frontmatter.md).

const FRONTMATTER = /^---\n([\s\S]*?)\n---\n/
export function splitFrontmatter(text) {
  const match = FRONTMATTER.exec(text)
  return match ? { front: match[1], body: text.slice(match[0].length) } : { front: '', body: text }
}
const property = (front, name) => new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(front)?.[1]?.trim() ?? null
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

function frontmatter({ title, created, updated }) {
  return ['---', 'type: meta', `title: ${JSON.stringify(title)}`, `created: ${created}`, `updated: ${updated}`, 'status: evergreen', 'tags:', '  - meta', '  - qms', '  - generated', '---', ''].join('\n')
}

// Set `updated:` in an existing page's frontmatter, leaving every other property as it was.
function touch(text, today) {
  const match = FRONTMATTER.exec(text)
  if (!match) return text
  const front = /^updated:.*$/m.test(match[1]) ? match[1].replace(/^updated:.*$/m, `updated: ${today}`) : `${match[1]}\nupdated: ${today}`
  return `---\n${front}\n---\n${text.slice(match[0].length)}`
}

// A generated page matches when its body is what the records give and its frontmatter is what the export
// writes, apart from the two dates: `created` it keeps and `updated` it sets.
function pageMatches(existing, page, state) {
  const { front, body } = splitFrontmatter(existing)
  if (body !== pageBody(page, state)) return false
  return `---\n${front}\n---\n` === frontmatter({ title: page.title, created: property(front, 'created') ?? '', updated: property(front, 'updated') ?? '' })
}

// ---------------------------------------------------------------------------------------------------------
// The index section and the log entry.

function indexSection() {
  return [
    INDEX_START,
    '## QMS views',
    '',
    'Generated from the records by `./franken wiki export`. Do not edit these pages by hand.',
    '',
    ...QMS_PAGES.map((page) => `- ${pageLink(page)}: ${page.about}`),
    INDEX_END,
  ].join('\n')
}

export function upsertIndexSection(text, section = indexSection()) {
  const start = text.indexOf(INDEX_START)
  const end = text.indexOf(INDEX_END)
  if (start !== -1 && end > start) return `${text.slice(0, start)}${section}${text.slice(end + INDEX_END.length)}`
  if (start !== -1 || end !== -1) fail('wiki-index', `${WIKI.index} has only one of the markers ${INDEX_START} and ${INDEX_END}. Restore both, or remove both so the export adds the section again.`)
  return `${text.replace(/\s*$/, '')}\n\n${section}\n`
}

// A new entry goes above every existing one, as the plugin's log contract requires; nothing else moves.
export function prependLogEntry(text, entry) {
  const { front, body } = splitFrontmatter(text)
  const head = front ? text.slice(0, text.length - body.length) : ''
  const lines = body.split('\n')
  const first = lines.findIndex((line) => line.startsWith('## '))
  if (first === -1) return `${head}${body.replace(/\s*$/, '')}\n\n${entry}\n`
  return `${head}${[...lines.slice(0, first), ...entry.split('\n'), '', ...lines.slice(first)].join('\n')}`
}

// ---------------------------------------------------------------------------------------------------------
// The plan.

const sha256 = (content) => crypto.createHash('sha256').update(content).digest('hex')
const asText = (content) => (Buffer.isBuffer(content) ? content.toString('utf8') : content)

// state: the output of buildState. files: { [vault path]: string | Buffer | null } for every path in
// exportPaths(), null where the file does not exist. Returns the bundle, or bundle: null when every page
// already matches the records.
export function planExport(state, files) {
  const today = day(state.generated_at)
  if (!ISO_DATE.test(today)) fail('wiki-state', 'The state has no generated_at date. Build it with buildState.')
  for (const required of [WIKI.index, WIKI.log]) {
    if (files[required] === null || files[required] === undefined) fail('wiki-missing', `${required} is missing, so this folder is not a claude-obsidian vault yet. Create the vault with the plugin's init, then export again.`)
  }
  const pages = []
  const unchanged = []
  for (const page of QMS_PAGES) {
    const file = pagePath(page)
    const existing = files[file] === null || files[file] === undefined ? null : asText(files[file])
    const body = pageBody(page, state)
    if (existing !== null && pageMatches(existing, page, state)) {
      unchanged.push(file)
      continue
    }
    const created = (existing && property(splitFrontmatter(existing).front, 'created')) || today
    pages.push({ path: file, mode: existing === null ? 'create' : 'replace', content: `${frontmatter({ title: page.title, created: ISO_DATE.test(created) ? created : today, updated: today })}${body}`, title: page.title, link: pageLink(page) })
  }

  const indexBefore = asText(files[WIKI.index])
  const indexAfter = upsertIndexSection(indexBefore)
  const indexChanged = indexAfter !== indexBefore
  if (!pages.length && !indexChanged) return { today, bundle: null, operationId: null, writes: [], unchanged }

  const created = pages.filter((page) => page.mode === 'create')
  const replaced = pages.filter((page) => page.mode === 'replace')
  const intact = state.integrity?.ok ? 'every record verifies' : 'some records fail verification'
  const entry = [
    `## [${today}] ${OPERATION_TYPE} | QMS views exported from the records`,
    '',
    ...(created.length ? [`- Created: ${created.map((page) => page.link).join(', ')}`] : []),
    ...(replaced.length ? [`- Replaced: ${replaced.map((page) => page.link).join(', ')}`] : []),
    ...(indexChanged ? ['- Updated the QMS views section of [[index|the wiki index]]'] : []),
    `- From the project state of ${minute(state.generated_at)} UTC, when ${intact}.`,
  ].join('\n')
  const logBefore = asText(files[WIKI.log])
  const writes = [
    ...pages.map(({ path: file, mode, content }) => ({ path: file, mode, content })),
    // An index that already lists every page is left alone; the log records each export that changed something.
    ...(indexChanged ? [{ path: WIKI.index, mode: 'replace', content: touch(indexAfter, today) }] : []),
    { path: WIKI.log, mode: 'replace', content: touch(prependLogEntry(logBefore, entry), today) },
  ].sort((a, b) => a.path.localeCompare(b.path))

  const expected = {}
  for (const write of writes) expected[write.path] = files[write.path] === null || files[write.path] === undefined ? null : sha256(files[write.path])
  const digest = sha256(JSON.stringify({ expected, writes: writes.map((write) => [write.path, write.mode, sha256(write.content)]) }))
  const operationId = `${OPERATION_PREFIX}-${today.replaceAll('-', '')}-${digest.slice(0, OPERATION_HASH_CHARS)}`
  const bundle = {
    schema: BUNDLE_SCHEMA,
    operation_id: operationId,
    operation_type: OPERATION_TYPE,
    expected_hashes: expected,
    writes: writes.map((write) => ({ path: write.path, mode: write.mode, content: write.content, sha256: sha256(write.content) })),
    address_requests: [],
    source_manifest_updates: {},
  }
  return { today, bundle, operationId, writes: writes.map(({ path: file, mode }) => ({ path: file, mode })), unchanged }
}

// ---------------------------------------------------------------------------------------------------------
// The impure edges: reading the vault, writing the bundle, finding and running the plugin core.

export function readVaultFiles(root) {
  const files = {}
  for (const file of exportPaths()) {
    const full = at(root, file)
    files[file] = fs.existsSync(full) ? fs.readFileSync(full) : null
  }
  return files
}

// Which QMS views no longer match the records: missing, stale (the records moved on) or edited by hand, in the
// body or the frontmatter, and the QMS views section of wiki/index.md when it is not what the export writes. The
// stale and the edited look the same from here, and both are fixed by the next export. Pure, like planExport.
export function viewDrift(state, files) {
  const drift = []
  for (const page of QMS_PAGES) {
    const file = pagePath(page)
    const existing = files[file] === null || files[file] === undefined ? null : asText(files[file])
    if (existing === null) drift.push({ path: file, why: 'missing' })
    else if (!pageMatches(existing, page, state)) drift.push({ path: file, why: 'differs from the records' })
  }
  const index = files[WIKI.index] === null || files[WIKI.index] === undefined ? null : asText(files[WIKI.index])
  if (index !== null && safeUpsert(index) !== index) drift.push({ path: WIKI.index, why: 'its QMS views section differs from what the export writes' })
  return drift
}

// The index with the export's section in place; an index with one marker only is drift too (it cannot be fixed
// without the person, and planExport says how).
const safeUpsert = (text) => {
  try {
    return upsertIndexSection(text)
  } catch {
    return null
  }
}

// How many export bundles to keep under .franken/wiki/. Each plan run writes one; only the newest is ever
// applied, and the core journals what it applied under .vault-meta/transactions/, so older drafts are clutter.
export const BUNDLES_KEPT = 3

export function writeBundle(root, plan) {
  const file = at(root, WIKI.bundles, plan.operationId, 'bundle.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(plan.bundle, null, 2)}\n`)
  pruneBundles(root, plan.operationId)
  return file
}

// Remove all but the newest BUNDLES_KEPT export bundles. Only folders this module names are touched.
export function pruneBundles(root, keep) {
  const dir = at(root, WIKI.bundles)
  if (!fs.existsSync(dir)) return []
  const folders = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(`${OPERATION_PREFIX}-`) && entry.name !== keep)
    .map((entry) => ({ name: entry.name, at: fs.statSync(path.join(dir, entry.name)).mtimeMs }))
    .sort((a, b) => b.at - a.at || b.name.localeCompare(a.name))
  const removed = folders.slice(Math.max(0, BUNDLES_KEPT - 1)).map((folder) => folder.name)
  for (const name of removed) fs.rmSync(path.join(dir, name), { recursive: true, force: true })
  return removed
}

const compareVersions = (a, b) => {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0)
  return 0
}

// The core script: CLAUDE_OBSIDIAN_CORE (the script or the plugin folder), else the newest version in the
// Claude Code plugin cache. Returns { core, from } or { core: null, looked: [...] }.
export function findCore(env = process.env) {
  const looked = []
  if (env.CLAUDE_OBSIDIAN_CORE) {
    const given = path.resolve(env.CLAUDE_OBSIDIAN_CORE)
    const core = fs.existsSync(given) && fs.statSync(given).isDirectory() ? path.join(given, CORE_SCRIPT) : given
    if (fs.existsSync(core)) return { core, from: 'CLAUDE_OBSIDIAN_CORE' }
    looked.push(`CLAUDE_OBSIDIAN_CORE=${env.CLAUDE_OBSIDIAN_CORE} (no ${CORE_SCRIPT} there)`)
  }
  // An empty CLAUDE_CONFIG_DIR means unset, as it does for Claude Code itself.
  const config = env.CLAUDE_CONFIG_DIR || (env.HOME ? path.join(env.HOME, '.claude') : null)
  if (config) {
    const cache = path.join(config, ...PLUGIN_CACHE)
    looked.push(cache)
    const versions = fs.existsSync(cache) ? fs.readdirSync(cache).filter((name) => /^\d+(\.\d+)*$/.test(name)).sort(compareVersions).reverse() : []
    for (const version of versions) {
      const core = path.join(cache, version, CORE_SCRIPT)
      if (fs.existsSync(core)) return { core, from: `plugin cache, version ${version}` }
    }
  }
  return { core: null, looked }
}

export function pythonAvailable() {
  const probe = spawnSync(PYTHON, ['--version'], { encoding: 'utf8' })
  return probe.status === 0
}

// Run one core command. JSON on stdout is parsed when there is any.
export function runCore(core, args, { cwd } = {}) {
  const result = spawnSync(PYTHON, [core, ...args], { cwd, encoding: 'utf8', maxBuffer: CORE_MAX_BUFFER })
  if (result.error) fail('wiki-core', `Could not run ${PYTHON} ${core}: ${result.error.message}. Install Python 3 or set CLAUDE_OBSIDIAN_CORE.`)
  let json = null
  try {
    json = result.stdout.trim() ? JSON.parse(result.stdout) : null
  } catch {
    json = null
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json }
}

const coreMessage = (run) => (run.json?.error?.message ?? run.json?.message ?? (run.stderr.trim() || run.stdout.trim())).split('\n').slice(0, 3).join(' ')

// Inspect, check the plan touches only what was drafted, then apply with the inspector's approval hash.
export function applyBundle({ core, vault, bundleFile, planned }) {
  const inspected = runCore(core, ['transaction', 'inspect', bundleFile, '--vault', vault])
  if (inspected.status !== 0 || !inspected.json?.approval_sha256) {
    if (inspected.status === CORE_CONFLICT_EXIT) fail('wiki-conflict', `The vault changed after the bundle was drafted, or another operation holds its lock. Run ./franken wiki export --apply again. Core: ${coreMessage(inspected)}`)
    fail('wiki-inspect', `The claude-obsidian inspector refused the bundle ${bundleFile}: ${coreMessage(inspected)}. Nothing was written.`)
  }
  const extra = (inspected.json.changed_paths ?? []).filter((file) => !planned.includes(file))
  if (extra.length) fail('wiki-inspect', `The inspected plan would also change ${extra.join(', ')}, which the export did not draft. Nothing was written.`)
  const applied = runCore(core, ['transaction', 'apply', bundleFile, '--vault', vault, '--approved-plan-sha256', inspected.json.approval_sha256])
  if (applied.status === CORE_CONFLICT_EXIT) fail('wiki-conflict', `The vault changed while applying, or another operation holds its lock. Run ./franken wiki export --apply again. Core: ${coreMessage(applied)}`)
  if (applied.status !== 0) fail('wiki-apply', `The claude-obsidian core did not apply ${bundleFile}: ${coreMessage(applied)}. If it was interrupted, its own "transaction recover" rolls it back.`)
  return { inspect: inspected.json, apply: applied.json, changed: inspected.json.changed_paths ?? planned }
}

// The plugin's deterministic lint, as a summary. Read-only.
export function lintVault({ core, vault }) {
  const run = runCore(core, ['lint', '--vault', vault, '--format', 'json'])
  if (!run.json?.summary) return { ok: false, issues: null, message: coreMessage(run) }
  return { ok: run.json.summary.issues_found === 0, issues: run.json.summary.issues_found, counts: run.json.summary.category_counts }
}
