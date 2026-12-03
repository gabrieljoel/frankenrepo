// Fix round 4 (2026-12-03), fix4: C10's last ways around (check3 regressions 1 and 2) and renumber's branch names
// (check3 regression 3). The tests marked "regression" fail on the engine as it was before this round; the others
// prove the rest of C10 as the round-3 checker tried it (its scenarios S4 to S12) and passed before too.
//   RUN: node --test tools/franken/test/fix4.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { cancelChange, changeScope, inspectChange, openChange, recordReview, recordWork } from '../lib/changes.mjs'
import { governingTier } from '../lib/base-branch.mjs'
import { renumberChange } from '../lib/renumber.mjs'
import { OTHER_FIRST_EVENT, REPO, cli, commitAll, commitOnBranch, git, initGit, makeProject, templateOnly } from './helpers.mjs'

const setup = (t, options) => {
  const project = makeProject(options)
  t.after(project.cleanup)
  return project
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'))
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)

// ---------------------------------------------------------------------------------------------------------
// C10 as rewritten for round 4.

const REJECT = { verdict: 'reject', reasoning: 'The wiring is unsafe.', findings: [{ severity: 'major', claim: 'The wire is bare.' }] }
const APPROVE = { verdict: 'approve', reasoning: 'Insulated now.' }

// A T0 project with one change over `scope` that the skeptic rejected. `cancel()` cancels it.
function rejected(t, { scope = ['code/**'] } = {}) {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const skeptic = project.agent('skeptic')
  const open = (title, changeScope = ['code/**']) => openChange(dev, { title, reason: 'Testing the carry-over.', scope: changeScope }).id
  const origin = open('The rejected change', scope)
  project.write('code/a.txt', 'a\n')
  recordWork(dev, origin, { summary: 'Wired it.', files: ['code/a.txt'] })
  recordReview(skeptic, origin, REJECT)
  return { project, dev, skeptic, open, origin, cancel: () => cancelChange(dev, origin, { reason: 'Start over.' }) }
}
// Work on a change, in a file under `folder`, so a reviewer can review it.
let fileCount = 0
function worked(project, dev, id, file = `code/w${(fileCount += 1)}.txt`) {
  project.write(file, `${file} ${(fileCount += 1)}\n`)
  recordWork(dev, id, { summary: `Wrote ${file}.`, files: [file] })
  return id
}
const carried = (dev, id) => inspectChange(dev, id).agg.reviews.filter((review) => review.inherited_from)
const carries = (dev, id, from) => carried(dev, id).some((review) => review.inherited_from === from)
const status = (dev, id) => inspectChange(dev, id).report.status

test('C10 regression (fix4 item 1): widening an answered narrow decoy afterwards frees nobody', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejected(t)
  const decoy = open('Typo fix', ['code/typo.txt'])
  cancel()
  worked(project, dev, decoy, 'code/typo.txt')
  recordReview(skeptic, decoy, { verdict: 'approve', reasoning: 'The typo fix is fine.' })
  assert.notEqual(status(dev, decoy), 'rejected', 'the decoy itself was answered')
  const real = worked(project, dev, open('The real work, opened after the narrow answer'))
  recordReview(project.agent('peer'), real, { verdict: 'approve', reasoning: 'Looks fine.' })
  assert.equal(status(dev, real), 'rejected')

  changeScope(dev, decoy, { add: ['code/**'], reason: 'Widen it.' })
  assert.equal(status(dev, real), 'rejected', 'widening the answered decoy freed a change opened before it covered anything')
  assert.ok(carries(dev, open('Opened after the widening'), origin), 'widening the answered decoy stopped the carry-over')

  // An approve on the decoy recorded after the widening is on a scope that covers code/**: it stops the carry-over
  // into changes opened later, and frees nothing opened before it.
  recordReview(skeptic, decoy, { verdict: 'approve', reasoning: 'Checked all of code/** now.' })
  assert.ok(!carries(dev, open('Opened after a covering approve'), origin))
  assert.equal(status(dev, real), 'rejected')
})

test('C10 regression (fix4 item 2): a reject on a covering carrier stops nothing; a later approve there does', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejected(t)
  const big = open('Big change, same work again')
  cancel()
  worked(project, dev, big)
  recordReview(skeptic, big, { ...REJECT, reasoning: 'Still unsafe.' })
  assert.equal(status(dev, big), 'rejected')
  const afterReject = open('Opened after the reject, left open')
  assert.ok(carries(dev, afterReject, origin), 'a reject on a covering carrier stopped the carry-over')
  assert.equal(status(dev, afterReject), 'rejected')

  recordReview(skeptic, big, APPROVE)
  assert.notEqual(status(dev, big), 'rejected')
  assert.ok(!carries(dev, open('Opened after the covering approve'), origin), 'a covering approve after the cancel did not stop the carry-over')
  assert.equal(status(dev, afterReject), 'rejected', 'the approve on the big change freed another carrier')
})

test('C10 regression (fix4 item 2): a reject on a carrier stands as its own rejection and goes on when it is cancelled', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejected(t)
  const big = open('Big change')
  cancel()
  worked(project, dev, big)
  recordReview(skeptic, big, { ...REJECT, reasoning: 'Still unsafe.' })
  cancelChange(dev, big, { reason: 'Again from scratch.' })
  const next = open('Third try')
  assert.ok(carries(dev, next, big), "the carrier's own reject did not carry on when it was cancelled")
  assert.ok(carries(dev, next, origin), 'the rejection of the first change stopped though nobody approved')
})

test('C10 regression (fix4 item 2): an approve recorded before the cancel counts neither on that change nor for the stop', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejected(t)
  const big = worked(project, dev, open('Covering change, approved early'))
  recordReview(skeptic, big, APPROVE)
  cancel()
  assert.ok(carries(dev, big, origin))
  assert.equal(status(dev, big), 'rejected', 'an approve recorded before the cancel cleared the carried rejection')
  const later = open('Opened after the cancel')
  assert.ok(carries(dev, later, origin), 'an approve recorded before the cancel stopped the carry-over')

  recordReview(skeptic, big, { verdict: 'approve', reasoning: 'Rechecked after the cancel.' })
  assert.notEqual(status(dev, big), 'rejected')
  assert.ok(!carries(dev, open('Opened after the approve that counts'), origin))
  assert.equal(status(dev, later), 'rejected')
})

test('C10 regression (fix4 item 2): a carrier approved before the cancel still passes the rejection on when cancelled', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejected(t, { scope: ['code/a.txt'] })
  const carrier = worked(project, dev, open('Carrier over a and docs, approved early', ['code/a.txt', 'docs/**']), 'code/a.txt')
  recordReview(skeptic, carrier, APPROVE)
  cancel()
  cancelChange(dev, carrier, { reason: 'Not this way.' })
  assert.ok(carries(dev, open('Docs only', ['docs/**']), origin), 'an approve from before the cancel kept the carrier from passing it on')
})

test('C10 regression (fix4 item 3): a change reached by a later cancel needs an answer after that cancel', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejected(t, { scope: ['code/a.txt'] })
  const c1 = open('Carrier over a and docs, never answered', ['code/a.txt', 'docs/**'])
  const c2 = open('Carrier over a', ['code/a.txt'])
  cancel()
  worked(project, dev, c2, 'code/a.txt')
  recordReview(skeptic, c2, APPROVE)
  assert.notEqual(status(dev, c2), 'rejected')
  // c1 still carried the rejection, unanswered, when it was cancelled; c2 overlaps c1 and was open then.
  cancelChange(dev, c1, { reason: 'Not this way.' })
  assert.equal(status(dev, c2), 'rejected', 'an answer recorded before the later cancel counted for it')
  const [review] = carried(dev, c2)
  assert.equal(review.carried_via, c1)
  assert.match(review.reasoning, new RegExp(`through ${c1}`))
  recordReview(skeptic, c2, { verdict: 'approve', reasoning: 'Rechecked after the second cancel.' })
  assert.notEqual(status(dev, c2), 'rejected')
  assert.ok(carries(dev, open('Docs only', ['docs/**']), origin), 'c2 does not cover docs/**, so its approve does not stop it there')
})

test('C10 (fix4 item 3, S5 and S11): open before a covering approve keeps it, opened after is free; a cancelled carrier passes it on', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejected(t)
  const big = open('Big change')
  const other = open('Carrier over one file and docs', ['code/hello.txt', 'docs/**'])
  cancel()
  const before = open('Opened before the answer', ['code/hello.txt'])
  recordReview(skeptic, worked(project, dev, big), APPROVE)
  assert.ok(carries(dev, before, origin))
  assert.ok(!carries(dev, open('Opened after the covering answer', ['code/hello.txt']), origin))
  cancelChange(dev, other, { reason: 'Not this way.' })
  assert.ok(carries(dev, open('Docs only', ['docs/**']), origin), 'the cancelled carrier did not pass it on past the covering answer')
  assert.ok(!carries(dev, open('Another file', ['code/other.txt']), origin))
})

test('C10 (fix4 item 3, S6 and S7): each reviewer and each lens is answered on its own', (t) => {
  const project = setup(t, { tier: 'T0' })
  const dev = project.agent('implementer')
  const open = (title) => openChange(dev, { title, reason: 'Testing the carry-over.', scope: ['code/**'] }).id
  const origin = worked(project, dev, open('Rejected twice'))
  recordReview(project.agent('skeptic'), origin, { ...REJECT, lens: 'security' })
  recordReview(project.agent('skeptic'), origin, { ...REJECT, lens: 'privacy' })
  recordReview(project.agent('fact-checker'), origin, REJECT)
  const big = open('Big change')
  cancelChange(dev, origin, { reason: 'Start over.' })
  worked(project, dev, big)
  recordReview(project.agent('skeptic'), big, APPROVE)
  assert.equal(carried(dev, big).length, 3)
  assert.equal(status(dev, big), 'rejected', 'an approve with no lens answered the lensed rejections')
  recordReview(project.agent('skeptic'), big, { ...APPROVE, lens: 'security' })
  const later = open('Opened after the security answer')
  assert.deepEqual(carried(dev, later).map((review) => `${review.actor.id}/${review.lens ?? ''}`).sort(), ['fact-checker/', 'skeptic/privacy'])
  recordReview(project.agent('skeptic'), big, { ...APPROVE, lens: 'privacy' })
  assert.equal(status(dev, big), 'rejected', 'the fact-checker has not answered yet')
  recordReview(project.agent('fact-checker'), big, APPROVE)
  assert.notEqual(status(dev, big), 'rejected')
})

test('C10 (fix4 item 3, S4 and S10): a partly covering approve stops nothing; a chain of cancels still carries', (t) => {
  const { project, dev, skeptic, open, origin, cancel } = rejected(t, { scope: ['code/a.txt', 'code/b.txt'] })
  const partial = open('One file', ['code/a.txt'])
  const c1 = open('Chain one', ['code/b.txt'])
  cancel()
  recordReview(skeptic, worked(project, dev, partial, 'code/a.txt'), APPROVE)
  assert.ok(carries(dev, open('After a partial answer', ['code/b.txt']), origin))
  const c2 = open('Chain two', ['code/b.txt'])
  cancelChange(dev, c1, { reason: 'Again.' })
  cancelChange(dev, c2, { reason: 'Again.' })
  assert.ok(carries(dev, open('After the chain'), origin))
})

// ---------------------------------------------------------------------------------------------------------
// Item 4. renumber and C6 resolve the default branch by its full ref (check3 regression 3).

function branchProject(t) {
  const project = setup(t, { tier: 'T1' })
  initGit(project.root)
  project.write('code/base.txt', 'base\n')
  commitAll(project.root, 'baseline')
  git(project.root, 'checkout', '-q', '-b', 'feature')
  const dev = project.agent('implementer')
  const { id } = openChange(dev, { title: 'Branch-only change', reason: 'Never reached main.', scope: ['code/a.txt'] })
  commitAll(project.root, 'change on feature')
  return { project, dev, id }
}

test('renumber regression (fix4 item 4): a local branch named origin/main is not the default branch', (t) => {
  const { project, dev, id } = branchProject(t)
  git(project.root, 'branch', 'origin/main', 'main')
  commitOnBranch(project.root, 'origin/main', `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
  assert.throws(
    () => renumberChange(dev, id),
    (error) => error.code === 'no-collision' && /^main holds no/.test(error.message) && /--base takes only the default branch \(main\) or a remote-tracking branch such as origin\/main/.test(error.message),
  )
  assert.throws(() => renumberChange(dev, id, { base: 'origin/main' }), (error) => error.code === 'bad-base')
  const refused = cli(project, ['renumber', id], { actor: 'agent:chief-of-staff' })
  assert.equal(refused.status, 1)
  assert.ok(fs.existsSync(project.file(`qms/change-control/${id}.jsonl`)), 'the record was renumbered on a local branch named origin/main')
  assert.doesNotMatch(refused.stdout + refused.stderr, /name it: --base <branch>/)
})

test('renumber regression (fix4 item 4): a real remote-tracking origin/main is read by its full ref, past a local namesake', (t) => {
  const { project, dev, id } = branchProject(t)
  // The real remote-tracking branch holds a colliding record; a local branch with the same short name does not.
  git(project.root, 'branch', 'remote-copy', 'main')
  commitOnBranch(project.root, 'remote-copy', `qms/change-control/${id}.jsonl`, OTHER_FIRST_EVENT(id))
  git(project.root, 'update-ref', 'refs/remotes/origin/main', git(project.root, 'rev-parse', 'remote-copy'))
  git(project.root, 'branch', 'origin/main', 'main')
  const result = renumberChange(dev, id)
  assert.equal(result.to, 'CR-0002')
  assert.equal(result.base, 'origin/main')
})

test('C6 regression (fix4 item 4): the tier comes from main, not from a local branch named origin/main', (t) => {
  const project = setup(t, { tier: 'T1' })
  initGit(project.root)
  commitAll(project.root, 'baseline at T1')
  git(project.root, 'checkout', '-q', '-b', 'origin/main')
  writeJson(project.file('qms/project.json'), { ...readJson(project.file('qms/project.json')), tier: 'T2', type: 'business-software' })
  commitAll(project.root, 'a local branch that raises the tier')
  git(project.root, 'checkout', '-q', 'main')
  git(project.root, 'checkout', '-q', '-b', 'work')
  const governing = governingTier(project.root, { tier: 'T2' })
  assert.equal(governing.tier, 'T1', `the tier came from ${governing.from}`)
  assert.equal(governing.ref, 'main')
})

// ---------------------------------------------------------------------------------------------------------
// Items 4 and 5. The documents state C10 as it now reads, and the limit of a hand-made remote-tracking ref.

test('fix4 items 4 and 5: SOP-001, SOP-003, CLAUDE.md and the wiki state C10 as it reads; SOP-001 names the update-ref limit', templateOnly('the template\'s own documents and wiki'), () => {
  const read = (file) => fs.readFileSync(path.join(REPO, file), 'utf8').replace(/\s+/g, ' ')
  const sop1 = read('qms/procedures/SOP-001-change-control.md')
  assert.match(sop1, /git update-ref/)
  assert.match(sop1, /never make an unapproved change pass/)
  for (const file of ['qms/procedures/SOP-001-change-control.md', 'qms/procedures/SOP-003-signatures-and-approvals.md', 'CLAUDE.md', 'wiki/concepts/change-control.md']) {
    const text = read(file)
    assert.match(text, /after the cancel/, `${file} does not say the answer must come after the cancel`)
    assert.match(text, /approve/, file)
  }
})
