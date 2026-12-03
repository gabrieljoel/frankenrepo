// The reference library and the control catalogue: every file is well-formed, every citation resolves, every
// enforcement point is used, and only a human at a terminal marks a clause human-verified.
//   RUN: node --test tools/franken/test/references.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { ENFORCEMENT_KINDS, VERIFICATION_STATUSES, clauseIndex, configSchema, loadControls, loadReferences, validateConfig } from '../lib/config.mjs'
import { ENFORCEMENT_POINTS, enforcementProblems, procedureIds } from '../lib/enforcement.mjs'
import { ID, TIERS } from '../lib/events.mjs'
import { libraryReport, verificationProblems, verifyClause } from '../lib/refs.mjs'
import { validate } from '../lib/schema.mjs'
import refsCommands from '../commands/refs.mjs'
import { inspectChange, openChange, recordDeviation, recordWork } from '../lib/changes.mjs'
import { verifyAll } from '../lib/check.mjs'
import { attestStatements, loadStatements, withdrawStatement } from '../lib/human.mjs'
import { streamFile } from '../lib/ledger.mjs'
import { REPO, cli, defineAndBuild, makeProject, seedStatement } from './helpers.mjs'

// The brief for this library: these standards, 30 to 45 controls, and a summary of one or two sentences.
const REQUIRED_STANDARDS = ['iso-9001-2015', 'iso-iec-42001-2023', '21-cfr-11', '21-cfr-211', 'eu-gmp-annex-11', 'gamp-5-2e', 'ich-q9-r1', 'ich-q10', 'gdpr', 'eu-ai-act']
const MIN_CONTROLS = 30
const MAX_CONTROLS = 45
const MAX_SUMMARY_SENTENCES = 2
const WEB_CHECK_FIELDS = ['method', 'by', 'at', 'model', 'source_url']

const referenceFiles = () =>
  fs
    .readdirSync(path.join(REPO, 'qms/references'))
    .filter((name) => name.endsWith('.json'))
    .map((name) => ({ name, value: JSON.parse(fs.readFileSync(path.join(REPO, 'qms/references', name), 'utf8')) }))
const controls = () => loadControls(REPO).controls
const sentences = (text) => text.split(/(?<=[.!?])\s+(?=[A-Z])/).filter(Boolean).length

const setup = (t) => {
  const project = makeProject({ tier: 'T2' })
  t.after(project.cleanup)
  return project
}
const verifyCommand = refsCommands.find((command) => command.name === 'refs verify')
const checkCommand = refsCommands.find((command) => command.name === 'refs check')
const testClause = (project, id = 'test-std:1.1') => JSON.parse(fs.readFileSync(project.file('qms/references/test-std.json'), 'utf8')).clauses.find((clause) => clause.id === id)

// ---------------------------------------------------------------------------------------------------------
// The library as shipped

test('library: every required standard is present and every file validates against the reference schema', () => {
  const files = referenceFiles()
  const ids = files.map(({ value }) => value.id)
  for (const id of REQUIRED_STANDARDS) assert.ok(ids.includes(id), `missing standard ${id}`)
  for (const { name, value } of files) {
    assert.deepEqual(validate(configSchema('reference'), value, name), [], `${name} does not validate`)
    assert.equal(name, `${value.id}.json`)
    for (const clause of value.clauses) {
      assert.match(clause.id, new RegExp(ID.clause), `${clause.id} is not a clause id`)
      assert.ok(clause.id.startsWith(`${value.id}:`), `${clause.id} is filed under ${value.id}`)
    }
  }
  const problems = validateConfig(REPO).filter((problem) => problem.where.startsWith('qms/references/') || problem.where === 'qms/controls.json')
  assert.deepEqual(problems, [])
})

test('library: no clause id appears twice, in a file or across files', () => {
  const seen = new Map()
  for (const { name, value } of referenceFiles()) {
    for (const clause of value.clauses) {
      assert.ok(!seen.has(clause.id), `${clause.id} is in ${seen.get(clause.id)} and ${name}`)
      seen.set(clause.id, name)
    }
  }
  assert.equal(clauseIndex(loadReferences(REPO)).size, seen.size)
})

test('library: no clause is human-verified, and every web check or gap says how it was judged', () => {
  for (const { value } of referenceFiles()) {
    for (const clause of value.clauses) {
      const v = clause.verification
      assert.ok(VERIFICATION_STATUSES.includes(v.status))
      assert.notEqual(v.status, 'human-verified', `${clause.id}: an agent must never ship a human-verified clause`)
      if (v.status === 'web-checked') {
        for (const field of WEB_CHECK_FIELDS) assert.ok(String(v[field] ?? '').trim(), `${clause.id}: web-checked without ${field}`)
        assert.equal(v.by, 'agent:reference-librarian')
        assert.match(v.source_url, /^https:\/\//)
      } else assert.ok(String(v.reason ?? '').trim(), `${clause.id}: unverified without a reason`)
      assert.deepEqual(verificationProblems(clause), [])
      assert.ok(sentences(clause.summary) <= MAX_SUMMARY_SENTENCES, `${clause.id}: the summary is more than ${MAX_SUMMARY_SENTENCES} sentences`)
    }
  }
})

test('library: a superseded or revised standard says so in its status and edition', () => {
  const byId = Object.fromEntries(referenceFiles().map(({ value }) => [value.id, value]))
  assert.equal(byId['iso-9001-2015'].status, 'superseded')
  assert.match(byId['iso-9001-2015'].edition, /2026/)
  assert.match(byId['eu-gmp-annex-11'].edition, /2011/)
  assert.match(byId['eu-gmp-annex-11'].edition, /draft|consultation/i)
})

// ---------------------------------------------------------------------------------------------------------
// The control catalogue

test('controls: the catalogue size, ids and shapes', () => {
  const list = controls()
  assert.ok(list.length >= MIN_CONTROLS && list.length <= MAX_CONTROLS, `${list.length} controls; the catalogue holds ${MIN_CONTROLS} to ${MAX_CONTROLS}`)
  assert.equal(new Set(list.map((control) => control.id)).size, list.length, 'control ids are unique')
  for (const control of list) {
    assert.ok(ENFORCEMENT_KINDS.includes(control.enforced_by.kind), control.id)
    assert.ok(control.refs.length > 0, `${control.id} cites no clause`)
    assert.ok(String(control.evidence_of_operation ?? '').trim(), `${control.id} has no evidence of operation`)
  }
})

test('controls: every cited clause resolves and every enforcement point is real and of the right kind', () => {
  const clauses = clauseIndex(loadReferences(REPO))
  const sops = procedureIds(REPO)
  for (const control of controls()) {
    for (const ref of control.refs) assert.ok(clauses.has(ref), `${control.id} cites ${ref}, which is not in the library`)
    assert.deepEqual(enforcementProblems(control.enforced_by, sops), [], `${control.id}: ${control.enforced_by.kind} ${control.enforced_by.where}`)
  }
})

test('controls: every enforcement point is used at least once, and every tier has controls', () => {
  const used = new Set(controls().map((control) => control.enforced_by.where))
  const unused = Object.keys(ENFORCEMENT_POINTS).filter((point) => !used.has(point))
  assert.deepEqual(unused, [], `enforcement points no control uses: ${unused.join(', ')}`)
  for (const tier of TIERS) assert.ok(controls().some((control) => control.tiers.includes(tier)), `no control applies to ${tier}`)
  const report = libraryReport(REPO)
  assert.deepEqual(report.controls.unused_points, [])
  assert.deepEqual(report.controls.uncovered_tiers, [])
})

test('controls: a control backed only by a procedure is of kind procedure', () => {
  for (const control of controls()) {
    const isSop = control.enforced_by.where.startsWith('sop:')
    assert.equal(control.enforced_by.kind === 'procedure', isSop, `${control.id}: kind ${control.enforced_by.kind} with ${control.enforced_by.where}`)
  }
})

test('controls: every clause in the library is cited by at least one control', () => {
  assert.deepEqual(libraryReport(REPO).uncited, [])
})

// ---------------------------------------------------------------------------------------------------------
// refs check

test('refs check: passes on the shipped library and counts clauses by status', () => {
  const report = libraryReport(REPO)
  assert.equal(report.ok, true, report.problems.filter((problem) => problem.level === 'error').map((problem) => problem.message).join('\n'))
  assert.equal(report.totals['human-verified'], 0)
  assert.equal(report.totals.clauses, report.totals['web-checked'] + report.totals.unverified)
})

test('refs check: an incomplete web check or a human-verified claim made by an agent is an error', async (t) => {
  const project = setup(t)
  const file = project.file('qms/references/test-std.json')
  const reference = JSON.parse(fs.readFileSync(file, 'utf8'))
  reference.clauses[0].verification = { status: 'web-checked', by: 'agent:reference-librarian', at: '2026-12-02' }
  reference.clauses[1].verification = { status: 'human-verified', by: 'agent:reference-librarian', at: '2026-12-02', method: 'read it' }
  fs.writeFileSync(file, JSON.stringify(reference))
  const report = libraryReport(project.root)
  assert.equal(report.ok, false)
  const codes = report.problems.map((problem) => problem.code)
  assert.ok(codes.includes('incomplete-web-check'))
  assert.ok(codes.includes('human-verified-by'))
  const result = await checkCommand.run(project.base, { opts: {}, positionals: [] })
  assert.equal(result.exitCode, 1)
  assert.match([].concat(result.text).join('\n'), /ERROR.*web-checked but missing method, model, source_url/)
})

test('refs check: a control citing a missing clause, or an unknown enforcement point, is an error', (t) => {
  const project = setup(t)
  project.write('qms/controls.json', JSON.stringify({ schema: 'frankenrepo.controls.v1', version: '0.0.1', controls: [{ id: 'CC-01', family: 'Change control', title: 'x', statement: 'x', tiers: ['T2'], enforced_by: { kind: 'engine', where: 'engine:made-up' }, refs: ['test-std:9.9'] }] }))
  const report = libraryReport(project.root)
  assert.equal(report.ok, false)
  const codes = report.problems.map((problem) => problem.code)
  assert.ok(codes.includes('unknown-ref'))
  assert.ok(codes.includes('unknown-enforcement'))
  assert.ok(codes.includes('unused-enforcement-point'))
  assert.ok(codes.includes('uncovered-tier'))
})

test('refs check: runs from the CLI and exits 0 on a clean library', (t) => {
  const project = setup(t)
  const result = cli(project, ['refs', 'check', '--json'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.json.totals.clauses, 2)
  assert.equal(result.json.totals['human-verified'], 1)
})

// ---------------------------------------------------------------------------------------------------------
// refs verify: a human at a terminal, never an agent

test('refs verify: refused without a terminal, from the CLI, and the file is untouched', (t) => {
  const project = setup(t)
  const before = fs.readFileSync(project.file('qms/references/test-std.json'), 'utf8')
  for (const actor of ['agent:reference-librarian', null]) {
    const result = cli(project, ['refs', 'verify', 'test-std:1.1', '--source', 'Test standard, edition 1, clause 1.1'], { actor })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /needs a human at an interactive terminal/)
  }
  assert.equal(fs.readFileSync(project.file('qms/references/test-std.json'), 'utf8'), before)
})

test('refs verify: refused to an agent even at a terminal, to a stranger, and on a wrong typed name', async (t) => {
  const project = setup(t)
  const source = 'Test standard, edition 1, clause 1.1'
  await assert.rejects(verifyClause({ ...project.agent('reference-librarian'), tty: true }, 'test-std:1.1', { source, as: 'ana' }), /Only a human verifies a clause/)
  await assert.rejects(verifyClause(project.human('mallory'), 'test-std:1.1', { source, as: 'mallory' }), /is not in qms\/signers.json/)
  await assert.rejects(verifyClause(project.human('ana', { types: 'Ana' }), 'test-std:1.1', { source, as: 'ana' }), /does not match the signer/)
  await assert.rejects(verifyClause(project.human('ana'), 'test-std:1.1', { source: 'ok', as: 'ana' }), /Say what you checked/)
  await assert.rejects(verifyClause(project.human('ana'), 'test-std:9.9', { source, as: 'ana' }), /is not in qms\/references\/test-std.json/)
  await assert.rejects(verifyClause(project.human('ana'), 'nope:1', { source, as: 'ana' }), /no standard "nope"/)
  assert.equal(testClause(project).verification.status, 'unverified')
})

test('refs verify: a registered human at a terminal marks the clause human-verified, saying against what', async (t) => {
  const project = setup(t)
  const result = await verifyCommand.run(project.human('ana'), { opts: { source: 'Test standard, edition 1, clause 1.1, read in full', as: 'ana' }, positionals: ['test-std:1.1'] })
  assert.match([].concat(result.text).join('\n'), /test-std:1.1 is now human-verified by Ana Rivera/)
  const clause = testClause(project)
  assert.equal(clause.verification.status, 'human-verified')
  assert.equal(clause.verification.by, 'human:ana')
  assert.equal(clause.verification.method, 'Test standard, edition 1, clause 1.1, read in full')
  assert.match(clause.verification.at, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(clause.verification.previous, 'unverified')
  // The rest of the clause and the other clauses are left as they were, and the file still validates.
  assert.equal(clause.summary, 'Changes are controlled.')
  assert.equal(testClause(project, 'test-std:1.2').verification.by, 'human:ana')
  assert.deepEqual(validateConfig(project.root).filter((problem) => problem.where.startsWith('qms/references/')), [])
  assert.equal(libraryReport(project.root).totals['human-verified'], 2)
})

// ---------------------------------------------------------------------------------------------------------
// The catalogue and the procedures claim no more than the engine does. Each test shows the engine's real
// behaviour in a throwaway project, then checks that the text describing it says the same.

const controlById = (id) => controls().find((control) => control.id === id)
const procedure = (id) => {
  const dir = path.join(REPO, 'qms/procedures')
  return fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((name) => name.startsWith(`${id}-`))), 'utf8')
}
const flat = (textContent) => textContent.replace(/\s+/g, ' ')

test('library: a superseded standard has every clause reset to unverified until re-checked (SOP-007 step 7)', () => {
  for (const { value } of referenceFiles().filter(({ value }) => value.status === 'superseded')) {
    for (const clause of value.clauses) {
      assert.equal(clause.verification.status, 'unverified', `${clause.id}: ${value.short} is superseded, so the clause waits for a re-check`)
      assert.match(clause.verification.reason, /superseded/i)
    }
  }
})

test('refs check: a superseded standard with checked clauses is a warning', (t) => {
  const project = setup(t)
  const file = project.file('qms/references/test-std.json')
  const reference = JSON.parse(fs.readFileSync(file, 'utf8'))
  fs.writeFileSync(file, JSON.stringify({ ...reference, status: 'superseded' }))
  const problems = libraryReport(project.root).problems.filter((problem) => problem.code === 'superseded-verified')
  assert.equal(problems.length, 1)
  assert.match(problems[0].message, /test-std:1.2/)
})

test('refs check: a human-verified mark that names no registered signer is an error', (t) => {
  const project = setup(t)
  const file = project.file('qms/references/test-std.json')
  const reference = JSON.parse(fs.readFileSync(file, 'utf8'))
  reference.clauses[0].verification = { status: 'human-verified', by: 'human:nobody', method: 'typed by an agent', at: '2026-12-02' }
  fs.writeFileSync(file, JSON.stringify(reference))
  const report = libraryReport(project.root)
  assert.equal(report.ok, false)
  const problems = report.problems.filter((problem) => problem.code === 'human-verified-not-signer')
  assert.equal(problems.length, 1)
  assert.match(problems[0].message, /test-std:1.1/)
  // HO-02 says the mark is a file edit that refs check reports, not something verify proves.
  assert.match(flat(controlById('HO-02').statement), /refs check reports/)
  assert.doesNotMatch(controlById('HO-02').statement, /only a human marks it/)
})

test('library: ICH Q9(R1) I.2 is FMEA without ratings; the ratings are I.3 (FMECA), which RM-01 cites', () => {
  const clauses = clauseIndex(loadReferences(REPO))
  assert.doesNotMatch(clauses.get('ich-q9-r1:I.2').summary, /severity|probability|detectability/i)
  assert.match(clauses.get('ich-q9-r1:I.3').title, /FMECA/)
  assert.ok(controlById('RM-01').refs.includes('ich-q9-r1:I.3'))
})

test('library: the NIST AI RMF file says its clause titles are our own labels', () => {
  const nist = referenceFiles().find(({ value }) => value.id === 'nist-ai-rmf-1-0').value
  assert.match(nist.note ?? '', /titles are our own/i)
})

test('controls: no control cites a clause for something the template does not provide', () => {
  const notProvided = {
    'RM-03': ['gdpr:art35', 'eu-ai-act:art27', 'iso-iec-42001-2023:6.1.4', 'iso-iec-42001-2023:8.4'],
    'RM-02': ['iso-iec-42001-2023:6.1.4'],
    'AG-01': ['21-cfr-211:211.25', '21-cfr-11:11.10(i)', 'fda-data-integrity-2018:Q16', 'eu-ai-act:art4', 'eu-gmp-annex-11:2', 'nist-ai-rmf-1-0:GOVERN-2.2'],
    'ES-04': ['21-cfr-11:11.300'],
    'PR-01': ['21-cfr-211:211.180(e)'],
  }
  for (const [id, refs] of Object.entries(notProvided)) for (const ref of refs) assert.ok(!controlById(id).refs.includes(ref), `${id} cites ${ref}`)
  assert.match(flat(controlById('RM-03').statement), /no data protection impact assessment/i)
  assert.doesNotMatch(controlById('AG-01').title, /competent to sign/)
  assert.match(flat(controlById('AG-01').statement), /training of the humans who sign is not covered/)
  assert.match(flat(procedure('SOP-007')), /## Management review/)
  assert.match(flat(controlById('PR-03').statement), /SOP-007 lists its inputs, its outputs and its interval/)
})

test('controls: HO-01 and SOP-009 say any registered signer can attest, as the engine allows', async (t) => {
  const project = setup(t)
  const { record, statement } = seedStatement(project) // spoken by Ana Rivera
  await attestStatements(project.human('luis'), record, { ids: [statement], as: 'luis' })
  assert.equal(loadStatements(project.root).get(statement).attested, true, 'luis attested what Ana said')
  assert.doesNotMatch(controlById('HO-01').statement, /the person who said it attests/)
  assert.match(flat(controlById('HO-01').statement), /a registered signer attests/)
})

test('controls: CC-05, DV-01 and DI-06 claim only what the engine checks', (t) => {
  const project = setup(t)
  const dev = project.agent('implementer')
  const { id } = defineAndBuild(project)
  recordWork(dev, id, { summary: 'A second entry with no files listed.' })
  const deviation = recordDeviation(dev, id, { summary: 'Found wrong later', root_cause: 'No test for it' })
  assert.equal(deviation.event.data.corrective, null)
  const late = { ...dev, now: () => new Date('2020-01-01T00:00:00.000Z') }
  openChange(late, { title: 'Back-dated by a wrong clock', reason: 'The system clock was set to 2020.', scope: ['code/**'] })
  assert.deepEqual(verifyAll(dev).problems.filter((problem) => problem.level === 'error'), [], 'a back-dated real clock leaves no mark')
  assert.match(flat(controlById('CC-05').statement), /when given/)
  assert.match(flat(controlById('DV-01').statement), /when known/)
  assert.doesNotMatch(controlById('DI-06').statement, /cannot be quietly back-dated/)
  assert.match(flat(controlById('DI-06').statement), /does not check/)
})

test('controls: ES-04 says what SSH signing at T3 does not check', () => {
  const statement = flat(controlById('ES-04').statement)
  assert.match(statement, /passphrase/)
  assert.match(statement, /may still be typed/)
  assert.match(flat(procedure('SOP-003')), /no passphrase/)
})

test('procedures: SOP-002 says cutting lines from the end of a record passes verify', (t) => {
  const project = setup(t)
  const { id } = defineAndBuild(project)
  const file = streamFile(project.root, id)
  const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n')
  fs.writeFileSync(file, `${lines.slice(0, -1).join('\n')}\n`)
  assert.deepEqual(verifyAll(project.base).problems.filter((problem) => problem.where === id), [], 'a truncated record still verifies')
  const sop = flat(procedure('SOP-002'))
  assert.doesNotMatch(sop, /verify detects an edited, removed or reordered line/)
  assert.match(sop, /not lines cut from the end/)
  const map = flat(fs.readFileSync(path.join(REPO, 'qms/README.md'), 'utf8'))
  assert.doesNotMatch(map, /verify` proves every record is intact/)
  assert.match(map, /does not see lines cut from the end of a record/)
  // The control catalogue, which the control room shows to auditors, says the same and names the check that
  // catches it. No control says verify catches a removed event or proves a chain intact.
  const di01 = flat(controlById('DI-01').statement)
  assert.match(di01, /Events cut from the end of a record leave a shorter chain that still verifies/)
  assert.match(di01, /check:append-only/)
  assert.ok(controlById('DI-03').enforced_by.where === 'check:append-only', 'DI-03 is the append-only check DI-01 names')
  assert.match(flat(controlById('DI-04').statement), /does not see events cut from the end/)
  for (const control of controls()) {
    const text = flat(`${control.statement} ${control.evidence_of_operation}`)
    assert.doesNotMatch(text, /removed or reordered event breaks the chain|every chain intact|records? (are |is )?intact/, `${control.id} claims more than verify proves`)
  }
})

test('controls: DI-04 and ES-04 say an SSH signature goes unchecked where ssh-keygen is missing', () => {
  for (const id of ['DI-04', 'ES-04']) assert.match(flat(controlById(id).statement), /ssh-keygen/, `${id} names the ssh-keygen limit`)
})

test('library: no EU AI Act clause keeps a 2024 summary of an article the 2026 amendment replaced', () => {
  // Regulation (EU) 2026/1744 replaced Article 4 (AI literacy). No control cites it any more, so it is not in
  // the library; if it comes back, its summary must come from the amended text.
  const art4 = clauseIndex(loadReferences(REPO)).get('eu-ai-act:art4')
  if (art4) assert.match(`${art4.summary} ${art4.verification.method ?? art4.verification.reason ?? ''}`, /2026\/1744/)
  assert.doesNotMatch(JSON.stringify(referenceFiles().find(({ value }) => value.id === 'eu-ai-act').value), /understand them well enough/)
})

test('procedures: SOP-004 says a closed record accepts deviations and notes, and keeps one deviation per problem', () => {
  const sop = flat(procedure('SOP-004'))
  assert.doesNotMatch(sop, /nothing else can/)
  assert.match(sop, /A closed record accepts only deviations and notes/)
  assert.doesNotMatch(sop, /new deviation entry/)
})

test('procedures: SOP-009 says a withdrawn statement reopens the requirements that already cite it at T2', (t) => {
  const project = setup(t)
  const { record, statement } = seedStatement(project)
  const { id } = defineAndBuild(project, { statement })
  withdrawStatement(project.agent('implementer'), record, { id: statement, reason: 'Recorded wrongly.' })
  assert.equal(inspectChange(project.base, id).report.gates.find((gate) => gate.key === 'requirements').status, 'open')
  const sop = flat(procedure('SOP-009'))
  assert.match(sop, /At T2 and T3 a requirement that already cites it reopens the requirements gate/)
})

test('procedures: SOP-007 runs the review the way the reverify workflow does', () => {
  const workflow = JSON.parse(fs.readFileSync(path.join(REPO, 'workflows/reverify.json'), 'utf8'))
  const record = workflow.steps.find((step) => step.id === 'record')
  const decide = workflow.steps.find((step) => step.kind === 'human')
  assert.equal(record.raises, true, 'the workflow opens the decision change itself')
  const sop = flat(procedure('SOP-007'))
  assert.doesNotMatch(sop, /Open a change of kind `decision`/)
  assert.match(sop, /opens the decision change itself/)
  assert.match(sop, new RegExp(`--meaning ${decide.meaning}`))
  assert.doesNotMatch(sop, /The human with the quality role signs the review change/)
})

test('library: GAMP 5 Appendix O8 is checked against the ISPE table of contents, which lists the appendices', () => {
  const clause = clauseIndex(loadReferences(REPO)).get('gamp-5-2e:O8')
  assert.equal(clause.title, 'Appendix O8: Periodic Review')
  assert.equal(clause.verification.status, 'web-checked')
  assert.match(clause.verification.source_url, /^https:\/\/ispewebassets\.org\/.*GAMP5-Ed2_TOC\.pdf$/)
  assert.doesNotMatch(JSON.stringify(clause.verification), /covers only the main chapters/)
})
