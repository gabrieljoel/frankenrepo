// Procedures: the nine SOPs and the QMS map are present, shaped as the brief asks, and cite only commands
// and options that exist. The docs check in ./franken check does the same scan over the whole repo; this file
// pins the procedures' own structure so a later edit cannot drop a section or a procedure without failing.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { findProblems } from '../checks/docs-commands.mjs'
import { procedureIds } from '../lib/enforcement.mjs'
import { assessRisk, addRequirement, inspectChange, openChange } from '../lib/changes.mjs'
import { REPO, makeProject } from './helpers.mjs'

const PROCEDURES_DIR = path.join(REPO, 'qms/procedures')
const MAP = path.join(REPO, 'qms/README.md')
const COMMANDS_DIR = path.join(REPO, 'tools/franken/commands')

// The fixed ids from the build brief. The slugs are ours; the ids are cited by other areas.
const EXPECTED = {
  'SOP-001': 'change-control',
  'SOP-002': 'records-and-data-integrity',
  'SOP-003': 'signatures-and-approvals',
  'SOP-004': 'deviations-and-corrective-action',
  'SOP-005': 'risk-management',
  'SOP-006': 'agent-management',
  'SOP-007': 'reference-library-and-periodic-review',
  'SOP-008': 'project-classification',
  'SOP-009': 'human-record',
}
const SECTIONS = ['Purpose', 'Applies to', 'Roles', 'Procedure', 'Records', 'Enforced by the engine / Relies on people', 'Limits']
const FRONTMATTER_KEYS = ['id', 'title', 'version', 'status', 'owner_role', 'applies_to']
const MIN_LINES = 80 // the brief asks for about 80 to 140 lines per procedure
const MAX_LINES = 140
const MIN_STEPS = 3
const TIERS = ['T0', 'T1', 'T2', 'T3']

// Commands other areas add. Until their file loads, a mention of one is not counted against the procedures;
// once it loads, its options are checked like any other command.
const PENDING_COMMANDS = ['agents', 'workflows', 'dashboard', 'ui', 'wiki', 'refs verify', 'refs check', 'init', 'demo']

const taxonomy = JSON.parse(fs.readFileSync(path.join(REPO, 'qms/taxonomy.json'), 'utf8'))
const fileOf = (id) => path.join(PROCEDURES_DIR, `${id}-${EXPECTED[id]}.md`)
const read = (file) => fs.readFileSync(file, 'utf8')

function frontmatter(text) {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text)
  if (!match) return null
  const out = {}
  for (const line of match[1].split('\n')) {
    const [key, ...rest] = line.split(':')
    out[key.trim()] = rest.join(':').trim()
  }
  return out
}

// One command file failing to load (another area mid-edit) must not hide the commands that do load.
async function loadCommandsTolerant() {
  const commands = []
  const failed = []
  for (const file of fs.readdirSync(COMMANDS_DIR).filter((name) => name.endsWith('.mjs')).sort()) {
    try {
      const exported = (await import(pathToFileURL(path.join(COMMANDS_DIR, file)).href)).default
      commands.push(...[].concat(exported))
    } catch (error) {
      failed.push(`${file}: ${error.message.split('\n')[0]}`)
    }
  }
  return { commands, failed }
}

const allDocs = () => [MAP, ...Object.keys(EXPECTED).map(fileOf)]

test('the nine procedures exist under their fixed ids, and nothing else is in the folder', () => {
  for (const id of Object.keys(EXPECTED)) assert.ok(fs.existsSync(fileOf(id)), `${path.relative(REPO, fileOf(id))} is missing`)
  assert.deepEqual(procedureIds(REPO).sort(), Object.keys(EXPECTED))
})

test('each procedure has its frontmatter, sections in order, numbered steps and a sensible length', () => {
  for (const id of Object.keys(EXPECTED)) {
    const text = read(fileOf(id))
    const meta = frontmatter(text)
    assert.ok(meta, `${id}: no frontmatter`)
    for (const key of FRONTMATTER_KEYS) assert.ok(meta[key], `${id}: frontmatter has no ${key}`)
    assert.equal(meta.id, id)
    assert.equal(meta.version, '0.1.0', `${id}: version`)
    assert.equal(meta.status, 'draft', `${id}: status`)
    assert.ok(meta.owner_role in taxonomy.roles, `${id}: owner_role "${meta.owner_role}" is not a role in qms/taxonomy.json`)
    const tiers = meta.applies_to.replace(/[[\]\s]/g, '').split(',')
    assert.ok(tiers.length && tiers.every((tier) => TIERS.includes(tier)), `${id}: applies_to "${meta.applies_to}"`)
    assert.ok(text.includes(`# ${id} ${meta.title}`), `${id}: the heading should be "# ${id} ${meta.title}"`)

    const headings = [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1].trim())
    let cursor = -1
    for (const section of SECTIONS) {
      const index = headings.indexOf(section)
      assert.ok(index > cursor, `${id}: section "${section}" is missing or out of order (found: ${headings.join(' | ')})`)
      cursor = index
    }
    const procedure = text.split(/^## Procedure$/m)[1].split(/^## /m)[0]
    const steps = procedure.match(/^\d+\. /gm) ?? []
    assert.ok(steps.length >= MIN_STEPS, `${id}: the procedure has ${steps.length} numbered steps`)
    assert.ok(procedure.includes('./franken '), `${id}: the procedure names no command`)

    const lines = text.split('\n').length
    assert.ok(lines >= MIN_LINES && lines <= MAX_LINES, `${id}: ${lines} lines, expected ${MIN_LINES} to ${MAX_LINES}`)
  }
})

test('where a procedure shows tier differences, it names qms/taxonomy.json as the source', () => {
  for (const id of Object.keys(EXPECTED)) {
    const text = read(fileOf(id))
    if (/^## Tier (differences|summary)$/m.test(text)) assert.ok(/^Source: .*`tiers[^`]*`.* in `qms\/taxonomy\.json`/m.test(text), `${id}: tier table without its source`)
  }
})

test('the procedures follow the writing rules: no em dashes, no clause ids, no control ids', () => {
  const standards = new Set(['iso-9001-2015', 'iso-iec-42001-2023', '21-cfr-11', '21-cfr-211', 'eu-gmp-annex-11', 'gamp-5-2e', 'ich-q9-r1', 'ich-q10', 'gdpr', 'eu-ai-act'])
  const refsDir = path.join(REPO, 'qms/references')
  if (fs.existsSync(refsDir)) for (const name of fs.readdirSync(refsDir)) if (name.endsWith('.json')) standards.add(name.replace(/\.json$/, ''))
  const clause = new RegExp(`\\b(${[...standards].map((id) => id.replace(/[-.]/g, '\\$&')).join('|')}):[A-Za-z0-9]`)
  const control = /\b[A-Z]{2,4}-\d{2}\b/
  for (const file of allDocs()) {
    const text = read(file)
    const name = path.relative(REPO, file)
    assert.ok(!text.includes('—'), `${name}: contains an em dash`)
    assert.ok(!clause.test(text), `${name}: cites a clause id (area 2 owns them): ${clause.exec(text)?.[0]}`)
    assert.ok(!control.test(text), `${name}: cites a control id (area 2 owns them): ${control.exec(text)?.[0]}`)
  }
})

test('every SOP cited exists, and the QMS map links each procedure', () => {
  const ids = Object.keys(EXPECTED)
  for (const file of allDocs()) {
    for (const [cited] of read(file).matchAll(/SOP-\d{3}/g)) assert.ok(ids.includes(cited), `${path.relative(REPO, file)} cites ${cited}, which does not exist`)
  }
  const map = read(MAP)
  for (const id of ids) {
    const link = `procedures/${id}-${EXPECTED[id]}.md`
    assert.ok(map.includes(`](${link})`), `qms/README.md does not link ${link}`)
  }
  assert.match(map, /```mermaid\nflowchart/, 'qms/README.md has no diagram of the gates')
})

test('every ./franken command and option in the procedures and the map exists', async (t) => {
  const { commands, failed } = await loadCommandsTolerant()
  if (failed.length) t.diagnostic(`command files that did not load (another area's work in progress): ${failed.join('; ')}`)
  const loaded = new Set(commands.map((command) => command.name))
  const pending = PENDING_COMMANDS.filter((name) => !loaded.has(name) && ![...loaded].some((have) => have.startsWith(`${name} `)))
  const problems = []
  for (const file of allDocs()) {
    for (const problem of findProblems(read(file), commands)) {
      const notYet = pending.some((name) => problem.message.startsWith(`"./franken ${name}`))
      if (notYet) continue
      problems.push(`${path.relative(REPO, file)}:${problem.line}: ${problem.message}`)
    }
  }
  if (pending.length) t.diagnostic(`not checked yet, their commands are not loaded: ${pending.join(', ')}`)
  assert.deepEqual(problems, [])
})

// The decisions in force for reviews, human rejections and the signer list, as the procedures must state them.
// Prose wraps at any space, so the phrases are matched with whitespace folded.
const foldedSop = (id) => read(fileOf(id)).replace(/\s+/g, ' ')

test('SOP-001: a rejection belongs to a reviewer and a lens, and blocks approval at every tier', () => {
  const sop = foldedSop('SOP-001')
  assert.doesNotMatch(sop, /stands until the same reviewer records a later verdict/)
  assert.match(sop, /A verdict belongs to its reviewer and its lens \(no lens is its own lens\)/)
  assert.match(sop, /the rejection stands until that reviewer records a later approve or reject in that lens/)
  assert.match(sop, /comment, another reviewer, or the same reviewer in another lens does not clear it/)
  assert.match(sop, /A standing rejection blocks approval at every tier, even where the tier requires no review/)
  assert.match(sop, /sends the change back to the same reviewer in the same lens/)
})

test('SOP-003: after a human rejection only what follows the first new work counts; agents never edit qms/signers.json', () => {
  const sop = foldedSop('SOP-003')
  assert.doesNotMatch(sop, /the reviews are all recorded after it\./)
  assert.match(sop, /Only evidence and reviews recorded after the first work entry that follows the rejection count, for every evidence rule/)
  assert.match(sop, /the guard denies them Edit, Write and shell writes to it at every tier, and `\.claude\/settings\.json` denies editing it/)
  assert.match(sop, /nor while a reviewer's rejection stands, at any tier/)
  assert.match(foldedSop('SOP-001'), /only evidence and reviews recorded after the first work entry that follows it count/)
})

test('SOP-002: commands that throw away uncommitted work are denied to agents where the edit guard warns or blocks', () => {
  const sop = foldedSop('SOP-002')
  assert.match(sop, /`git reset --hard`, `git stash`/)
  assert.match(sop, /the guard denies them to agents at the tiers where the edit guard warns or blocks, and a human runs them/)
})

test('SOP-005: at T3 an FMEA assessment missing detectability is refused, and a simple one is recorded but leaves the gate open', (t) => {
  const project = makeProject({ tier: 'T3' })
  t.after(project.cleanup)
  const dev = project.agent('risk-analyst')
  const { id } = openChange(dev, { title: 'Rate a risk', reason: 'SOP-005 says what is refused at T3.', scope: ['code/**'] })
  addRequirement(dev, id, { text: 'The thing works.', acceptance: 'A run is clean.', refs: ['test-std:1.1'] })
  const item = { hazard: 'It breaks', severity: 3, probability: 2, mitigation: 'A test' }
  assert.throws(() => assessRisk(dev, id, { items: [item] }), /rates detectability for every risk/)
  assessRisk(dev, id, { method: 'simple', items: [item] })
  const risk = inspectChange(project.base, id).report.gates.find((gate) => gate.key === 'risk')
  assert.equal(risk.status, 'open', 'the simple assessment leaves the T3 risk gate open')
  assert.match(risk.missing.join(' '), /detectability/)
  const sop = read(fileOf('SOP-005')).replace(/\s+/g, ' ')
  assert.doesNotMatch(sop, /At T3, an assessment without detectability on every item is refused/)
  assert.match(sop, /An FMEA-style assessment \(the default at T3\) without detectability on every item is refused/)
  assert.match(sop, /`--method simple` leaves the risk gate open/)
})

test('SOP-003: replacing a key that has signed breaks verify for good, and check --base takes the signers from the base', () => {
  const sop = foldedSop('SOP-003')
  assert.match(sop, /fail verify until the old public key is put back/)
  assert.match(sop, /CI's `\.\/franken verify` step fails/)
  assert.match(sop, /Use `\.\/franken signer key` only for a signer whose key has not signed yet/)
  assert.match(sop, /[Tt]he check reads the tier, the gates and `qms\/signers\.json` from the base branch/)
  assert.match(sop, /a signer added on the branch cannot approve the change that adds them/)
})
