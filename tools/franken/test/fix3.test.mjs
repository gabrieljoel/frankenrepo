// Fix round 3 (2026-12-03), fix3: what the re-checkers found after round 2.
// Each test names the item of the round-3 brief it answers and fails on the engine as it was before this round.
//   RUN: node --test tools/franken/test/fix3.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import adminCommands from '../commands/admin.mjs'
import { addEvidenceRun, cancelChange, inspectChange, openChange, recordReview, recordWork } from '../lib/changes.mjs'
import { agentProblems, newAgent } from '../lib/agent-edit.mjs'
import { governingTier } from '../lib/base-branch.mjs'
import { renumberChange } from '../lib/renumber.mjs'
import { buildState } from '../lib/state.mjs'
import { planExport, readVaultFiles } from '../lib/wiki.mjs'
import { OTHER_FIRST_EVENT, PASSING, REPO, cli, commitAll, commitOnBranch, git, initGit, makeProject } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)

// ---------------------------------------------------------------------------------------------------------
// Item 1. C10 as rewritten for this round: each change that carries a rejection needs the reviewer's own answer
// on it; carrying into later changes stops once a carrier over the cancelled change's whole scope has that answer;
// a carrier cancelled before it was answered there passes it on (recheck_a regression 1).

const REJECT = { verdict: 'reject', reasoning: 'The wiring is unsafe.', findings: [{ severity: 'major', claim: 'The wire is bare.' }] }

// A T0 project with one change over `scope` that the skeptic rejected and that was then cancelled.
function rejectedAndCancelled(t, { scope = ['code/**'], before = [] } = {}) {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const skeptic = project.agent('skeptic')
  const open = (title, changeScope = ['code/**']) => openChange(dev, { title, reason: 'Testing the carry-over.', scope: changeScope }).id
  const early = before.map((changeScope, index) => open(`Opened before ${index + 1}`, changeScope))
  const origin = open('The rejected change', scope)
  project.write('code/a.txt', 'a\n')
  recordWork(dev, origin, { summary: 'Wired it.', files: ['code/a.txt'] })
  recordReview(skeptic, origin, REJECT)
  return { project, dev, skeptic, open, origin, early, cancel: () => cancelChange(dev, origin, { reason: 'Start over.' }) }
}
// Work recorded on a change, so a reviewer can review it.
let fileCount = 0
function worked(project, dev, id, folder = 'code') {
  const file = `${folder}/w${(fileCount += 1)}.txt`
  project.write(file, `${file}\n`)
  recordWork(dev, id, { summary: `Wrote ${file}.`, files: [file] })
  return id
}
const carries = (dev, id, from) => inspectChange(dev, id).agg.reviews.some((review) => review.inherited_from === from)
const status = (dev, id) => inspectChange(dev, id).report.status

for (const verdict of ['approve', 'reject']) {
  test(`C10 (fix3 item 1): the skeptic's ${verdict} on a small decoy does not free the big change that carries the rejection`, (t) => {
    const { project, dev, skeptic, open, origin, cancel } = rejectedAndCancelled(t)
    const big = open('Big change, same work again', ['code/**'])
    const decoy = open('Decoy typo fix', ['code/typo.txt'])
    cancel()
    project.write('code/typo.txt', 'typo\n')
    recordWork(dev, decoy, { summary: 'Fixed a typo.', files: ['code/typo.txt'] })
    project.write('code/a.txt', 'a again\n')
    recordWork(dev, big, { summary: 'Wired it again.', files: ['code/a.txt'] })
    addEvidenceRun(dev, big, { command: PASSING })
    recordReview(project.agent('peer'), big, { verdict: 'approve', reasoning: 'Looks fine.' })
    assert.equal(status(dev, big), 'rejected')
    assert.equal(status(dev, decoy), 'rejected')

    recordReview(skeptic, decoy, verdict === 'reject' ? { ...REJECT, reasoning: 'Still unsafe.' } : { verdict: 'approve', reasoning: 'The typo fix is fine.' })
    assert.equal(status(dev, big), 'rejected', 'an answer on the decoy freed the big change')
    assert.match(inspectChange(dev, big).report.gates.find((gate) => gate.key === 'review').missing.join(), new RegExp(`${origin}\\.V1 by agent:skeptic`))
    if (verdict === 'approve') assert.notEqual(status(dev, decoy), 'rejected', 'the decoy itself was answered')
    // The decoy does not cover code/**, so a change opened after its answer still carries the rejection.
    assert.ok(carries(dev, open('Opened after the decoy answer'), origin), 'an answer on a narrow carrier stopped the carry-over')

    // The skeptic's own answer on the big change frees it.
    recordReview(skeptic, big, { verdict: 'approve', reasoning: 'Insulated now.' })
    assert.notEqual(status(dev, big), 'rejected')
  })
}

test('C10 (fix3 item 1): a change open before the rejected one keeps carrying it after an answer on another carrier', (t) => {
  const { project, dev, skeptic, open, origin, early: [earlier], cancel } = rejectedAndCancelled(t, { before: [['code/**']] })
  cancel()
  const between = open('Opened after the cancel, before any answer')
  const covering = worked(project, dev, open('Covers the whole scope'))
  recordReview(skeptic, covering, { verdict: 'approve', reasoning: 'Insulated now.' })
  assert.notEqual(status(dev, covering), 'rejected')
  // Open at the cancel, or opened before the answer: each still needs its own answer.
  assert.equal(status(dev, earlier), 'rejected', 'the change open before the rejected one was freed by an answer elsewhere')
  assert.equal(status(dev, between), 'rejected', 'a change opened before the answer was freed by an answer elsewhere')
  // Opened after the answer on a carrier over the whole scope: it does not carry it any more.
  const after = open('Opened after the covering answer')
  assert.ok(!carries(dev, after, origin), 'the rejection kept going into new changes after a covering carrier answered it')
  worked(project, dev, earlier)
  recordReview(skeptic, earlier, { verdict: 'approve', reasoning: 'Rechecked here too.' })
  assert.notEqual(status(dev, earlier), 'rejected')
})

test('C10 (fix3 item 1): carrying stops only when the answering carrier covers the whole scope', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejectedAndCancelled(t, { scope: ['code/a.txt', 'code/b.txt'] })
  cancel()
  // code/** covers both paths and anything below them; code/a.txt alone does not. code/*.txt covers the two files but
  // not what a folder of the same name would hold, and a plain path in a scope may be a folder (fix6 item 1).
  const partial = open('One file only', ['code/a.txt'])
  project.write('code/a.txt', 'a fixed\n')
  recordWork(dev, partial, { summary: 'Fixed a.', files: ['code/a.txt'] })
  recordReview(skeptic, partial, { verdict: 'approve', reasoning: 'a is fine.' })
  assert.ok(carries(dev, open('After a partial answer', ['code/b.txt']), origin), 'an answer on a carrier over part of the scope stopped the carry-over')
  const files = worked(project, dev, open('Every text file', ['code/*.txt']))
  recordReview(skeptic, files, { verdict: 'approve', reasoning: 'Both are fine.' })
  assert.ok(carries(dev, open('After an answer over the files only', ['code/b.txt']), origin), 'code/*.txt does not cover a folder code/b.txt')
  const glob = worked(project, dev, open('Everything in code', ['code/**']))
  recordReview(skeptic, glob, { verdict: 'approve', reasoning: 'Both are fine.' })
  assert.ok(!carries(dev, open('After a covering answer', ['code/b.txt']), origin), 'an answer on a carrier over code/** did not stop the carry-over')
})

test('C10 (fix3 item 1): a carried rejection stands for its carrier, so cancelling the carrier passes it on; an answered one does not', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejectedAndCancelled(t, { scope: ['code/a.txt'] })
  cancel()
  const carrier = open('Carrier over a and docs', ['code/a.txt', 'docs/**'])
  assert.ok(carries(dev, carrier, origin))
  const passed = cancelChange(dev, carrier, { reason: 'Not this way.' })
  assert.deepEqual(passed.carried.map((item) => item.id), [`${origin}.V1`], 'cancel did not report the carried rejection as standing')
  // docs/** overlaps the cancelled carrier and not the origin: it carries the rejection through the carrier.
  const docs = open('Docs only', ['docs/**'])
  assert.ok(carries(dev, docs, origin), 'the cancelled carrier did not pass the rejection on')
  assert.equal(status(dev, docs), 'rejected')

  const answered = open('Carrier over lib, answered before it is cancelled', ['code/a.txt', 'lib/**'])
  assert.ok(carries(dev, answered, origin))
  worked(project, dev, answered, 'lib')
  recordReview(skeptic, answered, { verdict: 'approve', reasoning: 'Fine here.' })
  cancelChange(dev, answered, { reason: 'Dropped.' })
  assert.ok(!carries(dev, open('Lib only', ['lib/**']), origin), 'a carrier that answered the rejection passed it on')
})

test('C10 (fix3 item 1): an answer on one carrier does not stop another carrier, cancelled unanswered, from passing it on', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejectedAndCancelled(t, { scope: ['code/a.txt', 'code/b.txt'] })
  cancel()
  const decoy = open('Decoy over a', ['code/a.txt'])
  const carrier = open('Carrier over b and docs', ['code/b.txt', 'docs/**'])
  project.write('code/a.txt', 'a fixed\n')
  recordWork(dev, decoy, { summary: 'Fixed a.', files: ['code/a.txt'] })
  recordReview(skeptic, decoy, { verdict: 'approve', reasoning: 'a is fine.' })
  cancelChange(dev, carrier, { reason: 'Not this way.' })
  assert.ok(carries(dev, open('Docs only', ['docs/**']), origin), 'an answer on the decoy kept the cancelled carrier from passing the rejection on')
})

// ---------------------------------------------------------------------------------------------------------
// Items 2 and 3. Task is accepted as the older name of Agent; a verifier holds neither (recheck_b regressions 1, 2).

test('fix3 items 2 and 3: Task is accepted as a tool, and a verifier may hold neither Agent nor Task', () => {
  const codes = (agent) => agentProblems(agent).map((problem) => problem.code)
  const specialist = { ...newAgent({ id: 'helper', department: 'eng', reports_to: 'eng-director' }), tools: ['Read', 'Task'] }
  assert.ok(!codes(specialist).includes('unknown-tool'), 'Task was refused as a tool name')
  for (const tool of ['Agent', 'Task', 'Agent(worker)']) {
    const verifier = { ...newAgent({ id: 'checker', department: 'eng', role: 'verifier', reports_to: 'eng-director' }), tools: ['Read', tool] }
    const problems = agentProblems(verifier).filter((problem) => problem.code === 'verifier-edits')
    assert.equal(problems.length, 1, `a verifier was allowed ${tool}`)
    assert.match(problems[0].message, /hand the change to another agent/)
  }
  // No shipped verifier holds one, which is why the rule could be tightened (SOP-006 says so).
  for (const file of fs.readdirSync(path.join(REPO, 'org/agents'))) {
    const agent = readJson(path.join(REPO, 'org/agents', file))
    if (agent.role === 'verifier') assert.deepEqual(agentProblems(agent).filter((problem) => problem.code === 'verifier-edits'), [], agent.id)
  }
})

// ---------------------------------------------------------------------------------------------------------
// Item 4. Every `wiki export` run names the claude-obsidian core (recheck_b org#10, regression 3).

test('fix3 item 4: wiki export names the core on every exit, including up to date and --check', (t) => {
  const project = setup(t)
  const core = project.file('fake-core', 'claude-obsidian.py')
  project.write('fake-core/claude-obsidian.py', '# a stand-in; only its path is printed\n')
  project.write('wiki/index.md', '---\ntype: meta\ntitle: Wiki Index\nstatus: evergreen\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Wiki Index\n')
  project.write('wiki/log.md', '---\ntype: meta\ntitle: Wiki Log\nstatus: evergreen\ncreated: 2026-01-01\nupdated: 2026-01-01\n---\n\n# Wiki Log\n\nNewest completed operations appear first.\n')
  const env = { CLAUDE_OBSIDIAN_CORE: core }
  const line = `claude-obsidian core: ${core}`
  const planned = cli(project, ['wiki', 'export'], { actor: null, env })
  assert.equal(planned.status, 0, planned.stderr)
  assert.ok(planned.stdout.includes(line), planned.stdout)
  const checked = cli(project, ['wiki', 'export', '--check'], { actor: null, env })
  assert.equal(checked.status, 1)
  assert.ok(checked.stdout.includes(line), checked.stdout)
  // Bring the views up to date in this throwaway project (here by writing the plan, as the core would).
  for (const write of planExport(buildState(project.agent('chief-of-staff')), readVaultFiles(project.root)).bundle.writes) project.write(write.path, write.content)
  const upToDate = cli(project, ['wiki', 'export'], { actor: null, env })
  assert.equal(upToDate.status, 0, upToDate.stderr)
  assert.match(upToDate.stdout, /up to date/)
  assert.ok(upToDate.stdout.includes(line), `the up-to-date exit names no core:\n${upToDate.stdout}`)
  const json = cli(project, ['wiki', 'export', '--json'], { actor: null, env })
  assert.equal(json.json.core, core)
  const none = cli(project, ['wiki', 'export', '--check'], { actor: null, env: { CLAUDE_OBSIDIAN_CORE: project.file('missing.py'), HOME: project.file('no-home'), CLAUDE_CONFIG_DIR: '' } })
  assert.match(none.stdout, /claude-obsidian core: not found \(looked in: /)
  // The wiki-librarian is sent to that line.
  const librarian = readJson(path.join(REPO, 'org/agents/wiki-librarian.json'))
  assert.match(librarian.instructions, /`claude-obsidian core:` line that every `\.\/franken wiki export` run prints/)
})

// ---------------------------------------------------------------------------------------------------------
// Item 5. renumber --base takes the default branch or a remote-tracking branch, never any local branch
// (recheck_a A6 note).

test('fix3 item 5: renumber refuses a local branch that is not the default, and takes a remote-tracking one', (t) => {
  const project = setup(t, { tier: 'T0' })
  initGit(project.root)
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'baseline')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Branch-only change', reason: 'Never reached main.', scope: ['code/a.txt'] })
  commitAll(project.root, 'change on feature')
  // A branch of one's own holding a forged record under the same id.
  git(project.root, 'branch', 'fake', 'main')
  commitOnBranch(project.root, 'fake', `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
  assert.throws(() => renumberChange(dev, id, { base: 'fake' }), (error) => error.code === 'bad-base' && /"fake" is the local branch refs\/heads\/fake\. It is neither the default branch \(main\) nor a remote-tracking branch/.test(error.message))
  const refused = cli(project, ['renumber', id, '--base', 'fake'], { actor: 'agent:chief-of-staff' })
  assert.equal(refused.status, 1)
  assert.match(refused.stdout + refused.stderr, /neither the default branch/)
  assert.ok(fs.existsSync(project.file(`qms/change-control/${id}.jsonl`)), 'the record was renumbered on a made-up base')
  // The same commit fetched from a remote is a base a pull request can merge into.
  git(project.root, 'update-ref', 'refs/remotes/upstream/main', git(project.root, 'rev-parse', 'fake'))
  assert.equal(renumberChange(dev, id, { base: 'upstream/main' }).to, 'CR-0002')
})

// ---------------------------------------------------------------------------------------------------------
// Item 6. signer add checks the email with the same text check as the name (recheck_a A7 note).

test('fix3 item 6: signer add refuses an email with a control or bidi character', (t) => {
  const project = setup(t, { tier: 'T1', signers: [] })
  const signerAdd = adminCommands.find((command) => command.name === 'signer add')
  const human = project.human('ana-rivera')
  assert.throws(() => signerAdd.run(human, { opts: { name: 'Ana Rivera', email: 'ana⁦@example.test', role: ['owner'] } }), /signer email contains U\+2066 .* at character 4/)
  assert.throws(() => signerAdd.run(human, { opts: { name: 'Ana Rivera', email: 'ana@example.test\u001b[2K', role: ['owner'] } }), /signer email contains U\+001B/)
  assert.equal(readJson(project.file('qms/signers.json')).signers.length, 0)
  assert.equal(signerAdd.run(human, { opts: { name: 'Ana Rivera', email: 'ana@example.test', role: ['owner'] } }).data.id, 'ana-rivera')
})

// ---------------------------------------------------------------------------------------------------------
// Item 7. The CI job leaves room for the nested test's limit (recheck_a regression 4).

test('fix3 item 7: the tests job allows more time than the nested npm test inside it', () => {
  const workflow = fs.readFileSync(path.join(REPO, '.github/workflows/tests.yml'), 'utf8')
  const job = workflow.slice(workflow.indexOf('\n  node:'), workflow.indexOf('\n  self-check:'))
  const minutes = Number(/timeout-minutes: (\d+)/.exec(job)[1])
  const nested = Number(/const NESTED_TEST_TIMEOUT_MS = (\d+) \* MS_PER_MINUTE/.exec(fs.readFileSync(path.join(REPO, 'tools/franken/test/init.test.mjs'), 'utf8'))[1])
  assert.ok(minutes >= nested * 2, `the node job allows ${minutes} minutes for a suite whose nested test alone may take ${nested}`)
})

// ---------------------------------------------------------------------------------------------------------
// Item 8. C6's default branch: git config init.defaultBranch, when that branch exists, comes before HEAD
// (recheck_a regression 2).

test('fix3 item 8: a default branch named by init.defaultBranch sets the tier before HEAD does', (t) => {
  const project = setup(t, { tier: 'T1' })
  initGit(project.root)
  git(project.root, 'branch', '-m', 'main', 'trunk')
  commitAll(project.root, 'baseline at T1')
  git(project.root, 'checkout', '-q', '-b', 'raise')
  writeJson(project.file('qms/project.json'), { ...readJson(project.file('qms/project.json')), tier: 'T2', type: 'business-software' })
  commitAll(project.root, 'raise to T2')
  git(project.root, 'config', 'init.defaultBranch', 'trunk')
  const governing = governingTier(project.root, { tier: 'T2' })
  assert.equal(governing.tier, 'T1', `the tier came from ${governing.from}`)
  assert.equal(governing.ref, 'trunk')
  // A name that is no branch here is ignored, and HEAD is the fallback as before.
  git(project.root, 'config', 'init.defaultBranch', 'nowhere')
  assert.equal(governingTier(project.root, { tier: 'T2' }).ref, 'HEAD')
})

// ---------------------------------------------------------------------------------------------------------
// Item 9. org#7 at T3: the marketing and CRM directors stop for the requirements approval (recheck_b not_checked).

test('fix3 item 9: the content directors name the T3 requirements-approval stop', () => {
  for (const id of ['marketing-director', 'crm-director']) {
    const agent = readJson(path.join(REPO, 'org/agents', `${id}.json`))
    assert.match(agent.instructions, /At T3 a human signs the requirements first: stop/, id)
    assert.match(agent.instructions, /\.\/franken sign <change> --meaning requirements-approval/, id)
  }
})
