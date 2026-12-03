// Fix round 2026-12-02, wiki: the signature log lists registered signers (wiki#6), a hand-edited or stale QMS
// view is detected (wiki#7), and old export bundles are pruned (wiki#10).
//   RUN: node --test tools/franken/test/fix-wiki.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildState } from '../lib/state.mjs'
import { BUNDLES_KEPT, QMS_PAGES, WIKI, exportPaths, planExport, viewDrift, writeBundle } from '../lib/wiki.mjs'
import { cli, makeProject } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SAMPLE = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/state.sample.json'), 'utf8'))
const clone = (value) => JSON.parse(JSON.stringify(value))
const INDEX = '---\ntype: meta\ntitle: Wiki Index\nstatus: evergreen\ncreated: 2026-01-01\nupdated: 2026-01-01\ntags:\n  - meta\n---\n\n# Wiki Index\n'
const LOG = '---\ntype: meta\ntitle: Wiki Log\nstatus: evergreen\ncreated: 2026-01-01\nupdated: 2026-01-01\ntags:\n  - meta\n---\n\n# Wiki Log\n'
const freshFiles = () => Object.fromEntries(exportPaths().map((file) => [file, file === WIKI.index ? INDEX : file === WIKI.log ? LOG : null]))
const signatureLog = (state) => planExport(state, freshFiles()).bundle.writes.find((write) => write.path === `${WIKI.qms}/signature-log.md`).content
const signersSection = (page) => page.split('## Signers')[1].split('\n## ')[0]

test('wiki#6: the signature log lists every registered signer, signed or not', () => {
  const section = signersSection(signatureLog(SAMPLE))
  assert.match(section, /\| eva \| Eva Soto \| owner, quality \| active \| 0 \|/, 'a registered signer with no signature still has a row')
  assert.match(section, /\| ana \| Ana Rivera \| owner \| active \| 15 \|/)

  const unsigned = clone(SAMPLE)
  unsigned.scorecards.humans = []
  assert.doesNotMatch(signersSection(signatureLog(unsigned)), /None\./, 'an active signer on file is not reported as no one')

  const nobody = clone(SAMPLE)
  nobody.signers = []
  nobody.scorecards.humans = [{ id: 'old', name: 'Old Signer', signatures: 1, by_meaning: { approval: 1 }, attestations: 0, changes: 1, median_hours_to_sign: 2 }]
  assert.match(signersSection(signatureLog(nobody)), /\| old \| Old Signer \|  \| not in qms\/signers\.json \| 1 \|/, 'a past signer no longer on file is kept and marked')
})

test('wiki#7: a hand-edited or stale QMS view is detected', async (t) => {
  const plan = planExport(SAMPLE, freshFiles())
  const applied = { ...freshFiles(), ...Object.fromEntries(plan.bundle.writes.map((write) => [write.path, write.content])) }
  assert.deepEqual(viewDrift(SAMPLE, applied), [])
  assert.deepEqual(viewDrift(SAMPLE, freshFiles()).filter((page) => page.why === 'missing').length, QMS_PAGES.length, 'missing pages are reported')
  // An index with no QMS views section is drift too (fix round 2, docs #3).
  assert.ok(viewDrift(SAMPLE, freshFiles()).some((page) => page.path === WIKI.index))

  const log = `${WIKI.qms}/signature-log.md`
  const edited = { ...applied, [log]: applied[log].replace(/- Signatures: \d+\./, '- Signatures: 999.') }
  assert.deepEqual(viewDrift(SAMPLE, edited), [{ path: log, why: 'differs from the records' }])

  const later = clone(SAMPLE)
  later.changes[0].title = 'A title the records gained later'
  assert.ok(viewDrift(later, applied).some((page) => page.path === `${WIKI.qms}/change-register.md`), 'a view behind the records is reported')

  await t.test('./franken wiki export --check exits 1 on a falsified page and 0 on a matching one', () => {
    const project = makeProject()
    t.after(project.cleanup)
    project.write(WIKI.index, INDEX)
    project.write(WIKI.log, LOG)
    const state = buildState(project.agent('reader'))
    // The throwaway stands in for an applied export: write what the bundle would write.
    for (const write of planExport(state, freshFiles()).bundle.writes) project.write(write.path, write.content)
    const clean = cli(project, ['wiki', 'export', '--check'], { actor: null })
    assert.equal(clean.status, 0, clean.stdout + clean.stderr)
    const file = path.join(project.root, WIKI.qms, 'signature-log.md')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/- Signatures: 0\./, '- Signatures: 1.'))
    const falsified = cli(project, ['wiki', 'export', '--check'], { actor: null })
    assert.equal(falsified.status, 1)
    assert.match(falsified.stdout, /wiki\/meta\/qms\/signature-log\.md: differs from the records/)
    assert.ok(!fs.existsSync(path.join(project.root, WIKI.bundles)), '--check writes no bundle')
  })
})

test('wiki#10: only the newest export bundles are kept', (t) => {
  const project = makeProject()
  t.after(project.cleanup)
  const ids = []
  for (let i = 0; i < BUNDLES_KEPT + 4; i += 1) {
    const state = clone(SAMPLE)
    state.changes[0].title = `Title ${i}`
    const plan = planExport(state, freshFiles())
    writeBundle(project.root, plan)
    // Spread the folders' times so "newest" is unambiguous.
    const when = new Date(Date.UTC(2026, 0, 1, 0, i))
    fs.utimesSync(path.join(project.root, WIKI.bundles, plan.operationId), when, when)
    ids.push(plan.operationId)
  }
  fs.mkdirSync(path.join(project.root, WIKI.bundles, 'not-ours'))
  const last = clone(SAMPLE)
  last.changes[0].title = 'Last'
  writeBundle(project.root, planExport(last, freshFiles()))
  const left = fs.readdirSync(path.join(project.root, WIKI.bundles)).sort()
  assert.equal(left.filter((name) => name.startsWith('franken-wiki-export-')).length, BUNDLES_KEPT)
  assert.ok(left.includes('not-ours'), 'folders the export did not name are left alone')
  assert.ok(left.includes(ids.at(-1)), 'the newest earlier bundle is kept')
})
