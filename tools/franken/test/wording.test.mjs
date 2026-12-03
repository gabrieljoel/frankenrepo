// Wording that must match what the engine does: the README walkthrough, the docs that describe verify, the
// tier tables, signatures and qualification; the attestation wording in the control room and the wiki; the
// advice `agents new` gives; the deviation order in the quality director's instructions; the change-control
// workflow when it runs again on an existing change; what the hooks catch and what the real gate is; a
// rejection that belongs to a reviewer and a lens; and a fix loop that goes back to the same lenses.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import agentCommands from '../commands/agents.mjs'
import { parseArgs } from '../lib/args.mjs'
import { agentProblems, newAgent } from '../lib/agent-edit.mjs'
import { readOrg } from '../lib/agents.mjs'
import { requiredTier } from '../lib/config.mjs'
import { initProject } from '../lib/init.mjs'
import { QMS_PAGES, WIKI, exportPaths, planExport } from '../lib/wiki.mjs'
import { dryRun } from '../lib/workflows.mjs'
import { IS_TEMPLATE, REPO, hermeticEnv, makeProject, templateOnly } from './helpers.mjs'

const read = (relative) => fs.readFileSync(path.join(REPO, relative), 'utf8')
const json = (relative) => JSON.parse(read(relative))
// How far after "summary of" the sentence saying the file wins may come: the next two sentences.
const SUMMARY_WINDOW = 300
const SAMPLE_STATE = path.join(REPO, 'tools/franken/test/fixtures/state.sample.json')

// ./franken init writes a new project's README.md from tools/franken/scaffold/README.project.md and does not copy
// the template's wiki/concepts pages, so a test of those files runs only in the template itself (helpers.mjs).
const TEMPLATE_ONLY = templateOnly('this checks the template\'s own README.md or wiki pages, which ./franken init does not copy')

// Prose wraps at any space, so phrases are matched on text with its whitespace folded to single spaces.
const folded = (relative) => read(relative).replace(/\s+/g, ' ')
// Decision 5: the guard is a backstop that reads commands as text; check in CI and the signature are the gate.
const BACKSTOP = /backstop\b[^.]*\bas text\b/
const COMMON_SPELLINGS = /common spellings/
const REAL_GATE = /The gate that cannot be talked around is `\.\/franken check` in CI[^.]*and the human signature/
// The arguments every shipped workflow's dry run is given (as in workflows.test.mjs).
const DRY_ARGS = { request: 'r', need: 'n', session: 's', model: 'm', brief: 'b' }

// The fenced bash blocks of a Markdown file, each as a list of lines.
const bashBlocks = (text) => [...text.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1].split('\n'))

// ---------------------------------------------------------------------------------------------------------
// README.md

test('README walkthrough: the human signs in a shell where no agent actor is set', TEMPLATE_ONLY, () => {
  const block = bashBlocks(read('README.md')).find((lines) => lines.some((line) => line.startsWith('./franken sign ')))
  assert.ok(block, 'the README has a walkthrough that signs')
  let actor = null
  for (const line of block) {
    const exported = /^export FRANKEN_ACTOR=(\S+)/.exec(line)
    if (exported) actor = exported[1]
    if (/^unset\b.*\bFRANKEN_ACTOR\b/.test(line)) actor = null
    // lib/sign.mjs refuses a process that declares an agent actor (requireHumanSigner).
    if (line.startsWith('./franken sign ')) assert.equal(actor, null, `"${line}" runs while FRANKEN_ACTOR=${actor} is exported`)
  }
})

test('README: a T3 init example that registers the owner passes --ssh-key, as init requires there', TEMPLATE_ONLY, () => {
  const taxonomy = json('qms/taxonomy.json')
  const inits = bashBlocks(read('README.md')).flat().filter((line) => line.startsWith('./franken init '))
  assert.ok(inits.length, 'the README shows init')
  let sawT3 = false
  for (const line of inits) {
    const type = /--type (\S+)/.exec(line)?.[1]
    const tier = /--tier (T\d)/.exec(line)?.[1] ?? requiredTier(taxonomy, type).tier
    if (taxonomy.tiers[tier]?.enforcement?.signature_method !== 'ssh' || !line.includes('--owner-from-git')) continue
    sawT3 = true
    assert.match(line, /--ssh-key \S+/, `"${line}" is refused without --ssh-key`)
  }
  assert.ok(sawT3, 'the README shows a T3 init that registers the owner')
})

test('README and qms/README: verify catches what it catches, and entries cut from the end need check --base', TEMPLATE_ONLY, () => {
  const readme = read('README.md')
  assert.doesNotMatch(readme, /finds an edited, removed or reordered entry/)
  assert.match(readme, /edited or reordered entry and one removed from the middle/)
  assert.match(readme, /Entries cut from the end of a record leave a shorter chain that still verifies: only `\.\/franken check --base origin\/main` catches them/)
})

test('README and qms/README: each tier table says it is a summary of qms/taxonomy.json, which wins', () => {
  for (const file of IS_TEMPLATE ? ['README.md', 'qms/README.md'] : ['qms/README.md']) {
    const text = read(file)
    const at = text.indexOf('summary of `qms/taxonomy.json`')
    assert.ok(at > 0, `${file} says its tier table is a summary of qms/taxonomy.json`)
    assert.match(text.slice(at, at + SUMMARY_WINDOW), /the file is right/, `${file} says the file wins`)
  }
})

test('README: the hooks sentence names what they do not see, and no T0 binding is claimed', () => {
  if (IS_TEMPLATE) {
    const readme = read('README.md')
    assert.match(readme, /It cannot catch all: a write made by an interpreter or a script file/)
    assert.match(readme, /At T0 nothing is bound/)
  }
  assert.match(read('qms/README.md'), /At T0 nothing is bound to file content/)
})

// ---------------------------------------------------------------------------------------------------------
// Procedures

test('SOP-003: the ruleset requires code owner review of the gate, which one person cannot meet', () => {
  const sop = folded('qms/procedures/SOP-003-signatures-and-approvals.md')
  assert.equal(json('.github/rulesets/main.json').rules.find((rule) => rule.type === 'pull_request').parameters.require_code_owner_review, true)
  assert.doesNotMatch(sop, /the owners named in `\.github\/CODEOWNERS`/)
  assert.match(sop, /GitHub does not count an author's approval of their own pull request/)
})

test('SOP-006: the verifier walks the scenarios through the generated file, as the agent-build workflow does', () => {
  const sop = read('qms/procedures/SOP-006-agent-management.md')
  assert.doesNotMatch(sop, /The verifier gives the agent each scenario/)
  assert.match(sop, /walks each scenario through the generated `\.claude\/agents\/<id>\.md`/)
  const qualify = json('workflows/agent-build.json').steps.find((step) => step.id === 'qualify')
  assert.match(qualify.instructions, /walk each scenario through the generated \.claude\/agents\/<id>\.md/)
})

// ---------------------------------------------------------------------------------------------------------
// Attestation wording: a registered signer attests; the engine does not check that it is the speaker.

test('control room and wiki: an attestation is by a registered signer, not checked to be the speaker', () => {
  const app = read('tools/franken/ui/app.js')
  assert.doesNotMatch(app, /Only the person who said them can sign/)
  assert.doesNotMatch(app, /only after that person signs for it/)
  assert.doesNotMatch(app, /role: 'speaker'/)
  assert.match(app, /the engine does not check that the signer is the speaker/)

  const state = JSON.parse(fs.readFileSync(SAMPLE_STATE, 'utf8'))
  const files = Object.fromEntries(exportPaths().map((file) => [file, null]))
  files[WIKI.index] = '# Index\n'
  files[WIKI.log] = '# Log\n'
  const page = QMS_PAGES.find((item) => item.slug === 'human-record-index')
  const written = planExport(state, files).bundle.writes.find((write) => write.path.endsWith(`${page.slug}.md`))
  assert.ok(written, 'the export writes the human record index')
  assert.doesNotMatch(written.content, /attested by the person who said them/)
  assert.match(written.content, /attested by a registered signer\. The engine does not check that the signer is the person who said it/)
})

// ---------------------------------------------------------------------------------------------------------
// The new-agent form in the control room: its problems match ./franken agents check, warnings included.

// The form's own function, lifted from app.js and run with the state it closes over.
function formProblems({ agents, departments, form }) {
  const app = read('tools/franken/ui/app.js')
  const start = app.indexOf('  const isBlocking = ')
  const end = app.indexOf('\n  }\n', app.indexOf('  function agentFormProblems(draft) {', start))
  assert.ok(start > 0 && end > start, 'app.js defines isBlocking and agentFormProblems together')
  const source = `${app.slice(start, end)}\n  }\n  return { isBlocking, agentFormProblems }`
  const IX = { agents: new Map(agents.map((agent) => [agent.id, agent])), agentIds: agents.map((agent) => agent.id), departmentIds: departments.map((department) => department.id) }
  const AG = { agentProblems }
  return new Function('agentForm', 'IX', 'AG', source)(form, IX, AG)
}

test('new-agent form: passes the roster, so a specialist reporting to a specialist warns, and a warning does not block the save', () => {
  const org = readOrg(REPO)
  const agents = org.agents.map(({ value }) => value)
  const form = { name: 'Probe', id: 'probe', department: 'quality' }
  const { isBlocking, agentFormProblems } = formProblems({ agents, departments: org.departments, form })
  const draft = newAgent({ id: 'probe', name: 'Probe', department: 'quality', role: 'specialist', reports_to: 'risk-analyst' })
  const problems = agentFormProblems(draft)
  const expected = agentProblems(draft, { departmentIds: org.departments.map((department) => department.id), agentIds: agents.map((agent) => agent.id), agents })
  assert.deepEqual(problems.map((problem) => problem.code).sort(), expected.map((problem) => problem.code).sort())
  assert.ok(problems.some((problem) => problem.code === 'manager-not-director' && problem.level === 'warn'))
  assert.equal(problems.filter(isBlocking).length, 0, 'a warning alone leaves the save enabled')

  const across = agentFormProblems(newAgent({ id: 'probe', name: 'Probe', department: 'marketing', role: 'specialist', reports_to: 'quality-director' }))
  assert.ok(across.some((problem) => problem.code === 'cross-department' && problem.level === 'warn'))
})

// ---------------------------------------------------------------------------------------------------------
// agents new: the scope it suggests covers the file agents build writes from the draft.

test('agents new: the suggested scope includes .claude/agents/<id>.md when that file is governed', (t) => {
  const org = readOrg(REPO)
  const project = makeProject({ governed: ['org/**', '.claude/**'], agents: structuredClone(org.agents.map(({ value }) => value)), departments: structuredClone(org.departments) })
  t.after(project.cleanup)
  const spec = agentCommands.find((item) => item.name === 'agents new')
  const argv = ['--id', 'probe-agent', '--name', 'Probe', '--department', 'quality', '--role', 'specialist', '--reports-to', 'quality-director']
  const result = spec.run({ ...project.base, json: false }, parseArgs(argv, spec))
  assert.match(result.data.warning, /--scope org\/agents\/probe-agent\.json --scope \.claude\/agents\/probe-agent\.md/)
})

// ---------------------------------------------------------------------------------------------------------
// org/ and workflows/

test('quality-director: opens the corrective change before recording the deviation, as SOP-004 says', () => {
  const { instructions } = json('org/agents/quality-director.json')
  const opens = instructions.indexOf('./franken open --title "<fix>"')
  const records = instructions.indexOf('./franken deviation <change>')
  assert.ok(opens > 0 && records > 0, 'both commands are in the instructions')
  assert.ok(opens < records, 'the corrective change is opened first')
  assert.match(instructions.slice(records), /^[^`]*--corrective <new change>`/)
  const sop = read('qms/procedures/SOP-004-deviations-and-corrective-action.md')
  assert.ok(sop.indexOf('Open the corrective change') < sop.indexOf('./franken deviation CR-0042'), 'SOP-004 has the same order')
})

test('change-control: run again on an existing change, the requirements and risk steps keep what is recorded', () => {
  const steps = json('workflows/change-control.json').steps
  const requirements = steps.find((step) => step.id === 'requirements')
  const risk = steps.find((step) => step.id === 'risk')
  assert.equal(requirements.when, undefined, 'the step still runs on an existing change')
  assert.match(requirements.instructions, /keep what is already recorded/)
  assert.match(requirements.instructions, /Never add one again/)
  assert.match(risk.instructions, /keep the assessment already recorded: record nothing/)
  const compiled = read('.claude/workflows/change-control.js')
  assert.ok(compiled.includes('keep what is already recorded'), 'the compiled script carries it (./franken workflows build)')
})

// ---------------------------------------------------------------------------------------------------------
// Decision 5: what the hooks catch, what they cannot, and the gate that cannot be talked around.

test('the docs that describe the guard call it a backstop that reads text, and name check in CI and the signature as the gate', () => {
  for (const file of [...(IS_TEMPLATE ? ['README.md'] : []), 'tools/franken/scaffold/README.project.md', 'qms/README.md', 'qms/procedures/SOP-001-change-control.md', 'qms/procedures/SOP-002-records-and-data-integrity.md', 'qms/procedures/SOP-003-signatures-and-approvals.md']) {
    const text = folded(file)
    assert.match(text, BACKSTOP, `${file} calls the guard a backstop that reads commands as text`)
    assert.match(text, COMMON_SPELLINGS, `${file} says it catches the common spellings, not all`)
    assert.match(text, REAL_GATE, `${file} names ./franken check in CI and the human signature as the gate`)
  }
  if (!IS_TEMPLATE) return
  const readme = folded('README.md')
  // The old sentence claimed the hooks see every command that deletes, moves or overwrites a governed folder.
  assert.doesNotMatch(readme, /The hooks see the edit tools and the shell commands Claude Code runs, including/)
  assert.match(readme, /It cannot catch all/)
  assert.match(readme, /`\.\/franken signer add` and `\.\/franken signer key` are run by a person at their own terminal/)
  // Decision 12: with --base, check reads its rules from the base branch, so a branch cannot loosen them for itself.
  assert.match(readme, /With `--base`, the check takes its rules from the base branch/)
  assert.match(readme, /a pull request cannot lower its own tier, un-govern a path or be approved by a signer it adds/)
})

test('scaffold README: signer add is a person at a terminal, and verify is not said to prove every record intact', () => {
  const text = folded('tools/franken/scaffold/README.project.md')
  assert.match(text, /A person runs `\.\/franken signer add` and `\.\/franken signer key` at their own terminal/)
  assert.match(text, /Agents never edit `qms\/signers\.json`/)
  assert.doesNotMatch(text, /every record intact/)
  assert.match(text, /lines cut from the end need check --base/)
})

// ---------------------------------------------------------------------------------------------------------
// Decisions 1, 2 and 9 in the README and the reviewers' instructions.

test('README: a rejection belongs to a reviewer and a lens, blocks approval at every tier, and decision 2 is worded exactly', TEMPLATE_ONLY, () => {
  const readme = folded('README.md')
  assert.doesNotMatch(readme, /stands until the same reviewer records a later verdict/)
  assert.match(readme, /stands until that reviewer records a later approve or reject in the same lens/)
  assert.match(readme, /the same reviewer's verdict in another lens does not clear it/)
  assert.match(readme, /A standing rejection blocks approval at every tier/)
  assert.doesNotMatch(readme, /only work, evidence and reviews recorded after it count/)
  assert.match(readme, /only evidence and reviews recorded after the first work entry that follows the rejection count/)
})

test('reviewer agents: a rejection is cleared only in the same lens, and attestation is by any registered signer', () => {
  for (const id of ['skeptic', 'fact-checker', 'quality-director']) {
    const { instructions } = json(`org/agents/${id}.json`)
    assert.doesNotMatch(instructions, /records a later verdict/, `${id} still says any later verdict clears a rejection`)
    assert.match(instructions, /later approve or reject in the same lens/, `${id} says the same lens`)
  }
  assert.doesNotMatch(json('org/agents/fact-checker.json').instructions, /until that person signs for it/)
  // lib/changes.mjs refuses work from a reviewer whose rejection stands, so the rejection is never stuck.
  const skeptic = json('org/agents/skeptic.json').instructions
  assert.doesNotMatch(skeptic, /standing for good/)
  assert.match(skeptic, /While a rejection of yours stands, the engine refuses your work entry/)
})

// ---------------------------------------------------------------------------------------------------------
// Review steps: the fix loop sends the change back to the same reviewers in the same lenses.

test('every shipped review step with a fix loop sends the change back to the same reviewer and lens', async () => {
  const names = fs.readdirSync(path.join(REPO, 'workflows')).filter((name) => name.endsWith('.json')).map((name) => name.replace(/\.json$/, ''))
  let seen = 0
  for (const name of names) {
    const step = json(`workflows/${name}.json`).steps.find((item) => item.kind === 'review' && item.fix)
    if (!step) continue
    seen += 1
    assert.match(step.instructions, /comes back to you in the same lens/, `${name}: the reviewer is told to review again in the same lens`)
    for (const member of step.panel ?? []) assert.match(member.instructions ?? step.instructions, /comes back to you in the same lens/, `${name}: panel ${member.agent}`)
    const source = read(`.claude/workflows/${name}.js`)
    const { calls } = await dryRun(source, { args: DRY_ARGS, scenario: { reject: { [step.id]: 1 } } })
    const round = (n) =>
      calls
        .filter((call) => call.kind === 'review' && call.label.startsWith(`${step.id}:r${n}:`))
        .map((call) => {
          const lens = /Lens: ([^.\s]+)\./.exec(call.prompt)?.[1]
          // Each reviewer records its own verdict as itself, in its own lens, so the engine keys it by both.
          assert.ok(call.prompt.includes(`FRANKEN_ACTOR=agent:${call.agentType} ./franken review`), `${name}: ${call.label} records as itself`)
          assert.ok(call.prompt.includes(`--lens ${lens} `), `${name}: ${call.label} records in lens ${lens}`)
          return `${call.agentType}/${lens}`
        })
    const first = round(1)
    assert.equal(new Set(first).size, first.length, `${name}: no two reviewers share an actor and a lens, or one verdict would replace the other`)
    assert.deepEqual(round(2).sort(), [...first].sort(), `${name}: round two asks the same reviewers in the same lenses`)
  }
  assert.ok(seen >= 1, 'at least one shipped workflow has a review with a fix loop')
})

// ---------------------------------------------------------------------------------------------------------
// Control room labels and the wiki: nothing claims more than the engine checks.

test('control room: the integrity seal and the references lede claim only what verify and refs verify do', () => {
  const app = read('tools/franken/ui/app.js')
  assert.doesNotMatch(app, /'Records intact'/)
  assert.match(app, /Lines cut from the end of a record show only in check --base/)
  assert.doesNotMatch(app, /Only a person can mark a clause human-verified/)
  assert.match(app, /not a signature, and verify does not check it \(SOP-007\)/)
})

test('wiki: signature log and concept pages match the engine on typed signatures, attestation, deviations, T0 and verify', TEMPLATE_ONLY, () => {
  const state = JSON.parse(fs.readFileSync(SAMPLE_STATE, 'utf8'))
  const files = Object.fromEntries(exportPaths().map((file) => [file, null]))
  files[WIKI.index] = '# Index\n'
  files[WIKI.log] = '# Log\n'
  const log = planExport(state, files).bundle.writes.find((write) => write.path.endsWith('signature-log.md'))
  assert.doesNotMatch(log.content, /attestation by the person who typed it/)
  assert.match(log.content, /someone at a terminal claimed to be the signer/)

  const page = (slug) => folded(`wiki/concepts/${slug}.md`)
  assert.doesNotMatch(page('human-record'), /until that person reads it and signs for it/)
  assert.match(page('human-record'), /until a registered signer attests it/)
  assert.match(page('change-control'), /when there is one, names the change that corrects it/)
  for (const slug of ['evidence-and-manifests', 'signatures']) assert.match(page(slug), /At T0 nothing is bound to file content|at T0 nothing is bound to file content/, `${slug} names the T0 exception`)
  assert.doesNotMatch(page('signatures'), /is an attestation: a process/)
  assert.doesNotMatch(page('hash-chained-records'), /Change, remove or reorder a line/)
  assert.match(page('hash-chained-records'), /Lines cut from the end leave a shorter chain that still verifies/)
  assert.doesNotMatch(page('reference-library'), /only a human checking the licensed text can mark/)
})

// ---------------------------------------------------------------------------------------------------------
// A project made with ./franken init runs these tests too (its CI runs npm test), so they must pass there.

test('a project made with ./franken init passes this file: the template-only tests skip themselves there', TEMPLATE_ONLY, (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-wording-')))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  // One project of a regulated type, and one of the template's own type, which only its name tells apart.
  for (const [name, type] of [['batch', 'gxp-system'], ['fork', 'governance-template']]) {
    const target = path.join(dir, name)
    initProject({ target, name, type, git: false, vault: 'scaffold' })
    // In the new project this test skips itself (IS_TEMPLATE is false there), so the nested run starts no other.
    // NODE_TEST_CONTEXT is removed so the nested runner reports to stdout as a run of its own.
    const env = hermeticEnv()
    delete env.NODE_TEST_CONTEXT
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=spec', 'tools/franken/test/wording.test.mjs'], { cwd: target, env, encoding: 'utf8' })
    assert.equal(run.status, 0, `${type}: ${run.stdout}${run.stderr}`)
    assert.match(run.stdout, /ℹ skipped [1-9]/, `${type}: the template-only tests are reported as skipped`)
  }
})
