// The wiki export: the bundle as a pure function of the state and the vault files, and applying it to a
// real claude-obsidian vault with the plugin's own core (skipped when the core or python3 is missing).
//   RUN: node --test tools/franken/test/wiki.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { findProblems } from '../checks/docs-commands.mjs'
import verifyCommands from '../commands/verify.mjs'
import wikiCommands from '../commands/wiki.mjs'
import { buildState } from '../lib/state.mjs'
import { FrankenError } from '../lib/util.mjs'
import { BUNDLE_SCHEMA, INDEX_END, INDEX_START, OPERATION_TYPE, QMS_PAGES, WIKI, applyBundle, exportPaths, findCore, inline, lintVault, planExport, prependLogEntry, pythonAvailable, readVaultFiles, splitFrontmatter, upsertIndexSection, writeBundle } from '../lib/wiki.mjs'
import { cli, makeProject } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SAMPLE = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures/state.sample.json'), 'utf8'))
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex')
const clone = (value) => JSON.parse(JSON.stringify(value))
const OPERATION_ID_MAX = 128 // the core's limit (claude_obsidian/transaction.py, safe_operation_id)
const PAGE_PATHS = QMS_PAGES.map((page) => `${WIKI.qms}/${page.slug}.md`)

// The index and log as the plugin's init writes them, with one earlier log entry to keep.
const INDEX = `---
type: meta
title: Wiki Index
status: evergreen
created: 2026-01-01
updated: 2026-01-01
tags:
  - meta
  - index
---

# Wiki Index

Start with [[overview|Vault overview]].

## Concepts

- No concepts indexed yet.
`
const LOG = `---
type: meta
title: Wiki Log
status: evergreen
created: 2026-01-01
updated: 2026-01-01
tags:
  - meta
  - log
---

# Wiki Log

Newest completed operations appear first.

## [2026-01-01] save | An earlier operation

- Kept as it was.
`
const freshFiles = () => Object.fromEntries(exportPaths().map((file) => [file, file === WIKI.index ? INDEX : file === WIKI.log ? LOG : null]))
// The vault after a bundle is applied: what each write put there.
const afterApply = (files, bundle) => ({ ...files, ...Object.fromEntries(bundle.writes.map((write) => [write.path, write.content])) })
const commands = [...[].concat(wikiCommands), ...[].concat(verifyCommands)]
const throwsCode = (fn, code) => assert.throws(fn, (error) => error instanceof FrankenError && error.code === code)

test('planning the export over the sample state', async (t) => {
  const plan = planExport(SAMPLE, freshFiles())
  const { bundle } = plan
  const content = (file) => bundle.writes.find((write) => write.path === file)?.content

  await t.test('is deterministic, byte for byte', () => {
    assert.equal(JSON.stringify(planExport(clone(SAMPLE), freshFiles())), JSON.stringify(plan))
  })

  await t.test('is one claude-obsidian bundle that creates the five pages and updates the index and log', () => {
    assert.equal(bundle.schema, BUNDLE_SCHEMA)
    assert.equal(bundle.operation_type, OPERATION_TYPE)
    assert.deepEqual(bundle.writes.map((write) => write.path), [WIKI.index, WIKI.log, ...[...PAGE_PATHS].sort()])
    for (const file of PAGE_PATHS) {
      assert.equal(bundle.writes.find((write) => write.path === file).mode, 'create')
      assert.equal(bundle.expected_hashes[file], null, `${file} must be absent`)
    }
    assert.equal(bundle.expected_hashes[WIKI.index], sha256(INDEX))
    assert.equal(bundle.expected_hashes[WIKI.log], sha256(LOG))
    for (const write of bundle.writes) {
      assert.equal(write.sha256, sha256(write.content), `${write.path} declares the hash of its content`)
      assert.ok(write.path.startsWith('wiki/'), 'a generic bundle may write only under wiki/')
    }
    assert.match(bundle.operation_id, /^franken-wiki-export-20260316-[0-9a-f]{12}$/)
    assert.ok(bundle.operation_id.length <= OPERATION_ID_MAX)
  })

  await t.test('each page carries the flat frontmatter the plugin lint expects', () => {
    for (const file of PAGE_PATHS) {
      const { front, body } = splitFrontmatter(content(file))
      for (const field of ['type: meta', 'created: 2026-03-16', 'updated: 2026-03-16', 'status: evergreen', 'tags:']) assert.ok(front.includes(field), `${file} has ${field}`)
      assert.match(front, /^title: "/m)
      assert.match(body, /^\n# /, `${file} starts its body with a blank line and the title`)
      assert.ok(!body.includes('## \n'), 'no empty heading')
    }
  })

  await t.test('the pages show what the records say', () => {
    const register = content(`${WIKI.qms}/change-register.md`)
    assert.match(register, /\| CR-0006 \| Release time in UTC, not local time \| code \| T3 \| in-review \| approval \| human \|/)
    assert.match(register, /\| CR-0003\.D1 \| CR-0003 \| major \|.*\| CR-0006 \|/)
    const trace = content(`${WIKI.qms}/trace-matrix.md`)
    assert.match(trace, /\| CR-0001\.R1 \| CR-0001 \| released \|.*HS-0001 \(attested\).*pass \(CR-0001\.E1\) \| yes \|/)
    assert.match(trace, /- HS-0006 \(HR-0001, attested\): Every reviewer gets a one-page guide/)
    const signatures = content(`${WIKI.qms}/signature-log.md`)
    assert.match(signatures, /\| 2026-01-05 09:13 \| CR-0001\.S1 \| CR-0001 \| Ana Rivera \| owner \| requirements-approval \| simulated \|/)
    assert.match(signatures, /made by a demo generator/)
    const human = content(`${WIKI.qms}/human-record-index.md`)
    assert.match(human, /\*\*HS-0001\*\* · 02:10 · Ana Rivera · directive · attested by ana on 2026-01-05 · cited by CR-0001\.R1, CR-0010\.R1: The reviewer must see/)
    const cards = content(`${WIKI.qms}/agent-scorecards.md`)
    assert.match(cards, /\| implementer \| engineering \| .* \| 5 \| 66\.7% \| 4 \| 2 \| 0 \|/)
    assert.match(cards, /\| implementer \| 1\.0\.0 \| 5 \| 3 \| 2 \| 2 \|/)
  })

  await t.test('the index gains one marked section that links every page', () => {
    const index = content(WIKI.index)
    assert.equal(index.split(INDEX_START).length, 2)
    for (const page of QMS_PAGES) assert.ok(index.includes(`[[meta/qms/${page.slug}|${page.title}]]`))
    assert.ok(index.includes('- No concepts indexed yet.'), 'the rest of the index is kept')
    assert.match(index, /^updated: 2026-03-16$/m)
  })

  await t.test('the log gets a new entry above the earlier ones, which stay unchanged', () => {
    const log = content(WIKI.log)
    const entries = log.split('\n').filter((line) => line.startsWith('## '))
    assert.match(entries[0], /^## \[2026-03-16\] generic \| /)
    assert.equal(entries[1], '## [2026-01-01] save | An earlier operation')
    assert.ok(log.endsWith('## [2026-01-01] save | An earlier operation\n\n- Kept as it was.\n'))
  })

  await t.test('every wikilink points at a page that exists after the apply', () => {
    const targets = new Set(['index', 'overview', ...QMS_PAGES.map((page) => `meta/qms/${page.slug}`)])
    for (const write of bundle.writes) {
      for (const match of write.content.matchAll(/(?<!\\)\[\[([^\]|#]+)/g)) assert.ok(targets.has(match[1]), `${write.path} links to ${match[1]}`)
    }
  })

  await t.test('names only real commands, so ./franken check passes on the pages', () => {
    for (const write of bundle.writes) assert.deepEqual(findProblems(write.content, commands), [], write.path)
  })

  await t.test('a second plan over the applied files has nothing to do', () => {
    const again = planExport(SAMPLE, afterApply(freshFiles(), bundle))
    assert.equal(again.bundle, null)
    assert.equal(again.unchanged.length, QMS_PAGES.length)
  })

  await t.test('a later state replaces only the pages that changed, keeps created, and leaves the index alone', () => {
    const applied = afterApply(freshFiles(), bundle)
    const later = clone(SAMPLE)
    later.generated_at = '2026-03-20T08:00:00.000Z'
    later.changes.find((change) => change.id === 'CR-0006').title = 'Release time in UTC everywhere'
    const next = planExport(later, applied)
    const paths = next.bundle.writes.map((write) => write.path)
    assert.ok(paths.includes(`${WIKI.qms}/change-register.md`))
    assert.ok(!paths.includes(WIKI.index), 'the index already lists every page')
    assert.ok(!paths.includes(`${WIKI.qms}/agent-scorecards.md`), 'unchanged page is not rewritten')
    const register = next.bundle.writes.find((write) => write.path === `${WIKI.qms}/change-register.md`)
    assert.equal(register.mode, 'replace')
    assert.match(register.content, /^created: 2026-03-16$/m)
    assert.match(register.content, /^updated: 2026-03-20$/m)
    assert.equal(next.bundle.expected_hashes[register.path], sha256(applied[register.path]))
    assert.notEqual(next.operationId, plan.operationId)
  })
})

test('record text cannot break the page or the checks', () => {
  const nasty = 'See [[Secret page]] #123 a|b <script>x</script> `code` %%hidden%% ==mark== $x$ and run ./franken frobnicate --now'
  assert.equal(inline(nasty).includes('[['), false)
  const state = clone(SAMPLE)
  state.human.records[0].statements[0].text = nasty
  state.changes[0].title = nasty
  state.trace.rows[0].text = nasty
  const { bundle } = planExport(state, freshFiles())
  for (const write of bundle.writes) {
    assert.deepEqual(findProblems(write.content, commands), [], `${write.path}: quoted record text is not read as a command`)
    assert.ok(!/(?<!\\)\[\[Secret/.test(write.content), 'no wikilink comes from record text')
    assert.ok(!write.content.includes('<script>'), 'no HTML comes from record text')
    assert.ok(!/(?<!\\)#123/.test(write.content), 'no tag comes from record text')
    assert.ok(!/(?<!\\)%%/.test(write.content), 'no Obsidian comment comes from record text')
  }
  const register = bundle.writes.find((write) => write.path === `${WIKI.qms}/change-register.md`).content
  const row = register.split('\n').find((line) => line.startsWith('| CR-0001 |'))
  assert.equal(row.split(/(?<!\\)\|/).length, 10, 'the pipe in the title does not add a column')
})

test('the index section and the log entry', async (t) => {
  await t.test('an existing section is replaced in place', () => {
    const once = upsertIndexSection(INDEX)
    assert.equal(upsertIndexSection(once), once)
    const edited = once.replace('## QMS views', '## QMS views (edited by hand)')
    assert.equal(upsertIndexSection(edited), once)
  })
  await t.test('a lone marker is refused with what to do', () => {
    throwsCode(() => upsertIndexSection(`${INDEX}\n${INDEX_START}\n`), 'wiki-index')
    throwsCode(() => upsertIndexSection(`${INDEX}\n${INDEX_END}\n`), 'wiki-index')
  })
  await t.test('a log with no entries gets the entry after its introduction', () => {
    const empty = LOG.slice(0, LOG.indexOf('## ['))
    const result = prependLogEntry(empty, '## [2026-03-16] generic | First')
    assert.ok(result.startsWith(empty.trimEnd()))
    assert.ok(result.endsWith('## [2026-03-16] generic | First\n'))
  })
  await t.test('a folder that is not a vault is refused', () => {
    throwsCode(() => planExport(SAMPLE, { ...freshFiles(), [WIKI.index]: null }), 'wiki-missing')
    throwsCode(() => planExport({ ...SAMPLE, generated_at: undefined }, freshFiles()), 'wiki-state')
  })
})

test('an empty project exports pages that say so', (t) => {
  const project = makeProject()
  t.after(project.cleanup)
  const state = buildState(project.agent('reader'))
  const { bundle } = planExport(state, freshFiles())
  assert.equal(bundle.writes.length, QMS_PAGES.length + 2)
  const page = (slug) => bundle.writes.find((write) => write.path === `${WIKI.qms}/${slug}.md`).content
  assert.match(page('change-register'), /Changes: none yet\./)
  assert.match(page('human-record-index'), /## Records\n\nNone yet\./)
  assert.match(page('agent-scorecards'), /No agents are defined in `org\/agents\/`\./)
  for (const write of bundle.writes) assert.ok(!/^## .*\n\n## /m.test(write.content), `${write.path} has no empty section`)
})

test('finding the plugin core', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'franken-core-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const cache = path.join(dir, 'plugins/cache/agricidaniel-claude-obsidian/claude-obsidian')
  for (const version of ['2.9.0', '3.0.1', '10.0.0']) {
    fs.mkdirSync(path.join(cache, version, 'scripts'), { recursive: true })
    fs.writeFileSync(path.join(cache, version, 'scripts/claude-obsidian.py'), '')
  }
  fs.mkdirSync(path.join(cache, 'not-a-version'))
  assert.equal(findCore({ CLAUDE_CONFIG_DIR: dir }).core, path.join(cache, '10.0.0/scripts/claude-obsidian.py'), 'the newest version wins, compared as numbers')
  assert.equal(findCore({ CLAUDE_OBSIDIAN_CORE: path.join(cache, '2.9.0'), CLAUDE_CONFIG_DIR: dir }).core, path.join(cache, '2.9.0/scripts/claude-obsidian.py'), 'the env var wins and may name the plugin folder')
  const missing = findCore({ CLAUDE_OBSIDIAN_CORE: path.join(dir, 'nope.py'), HOME: path.join(dir, 'no-home') })
  assert.equal(missing.core, null)
  assert.equal(missing.looked.length, 2, 'says where it looked')
})

test('without the core, --apply says so and leaves the bundle', (t) => {
  const project = makeProject()
  t.after(project.cleanup)
  project.write(WIKI.index, INDEX)
  project.write(WIKI.log, LOG)
  const env = { CLAUDE_OBSIDIAN_CORE: path.join(project.root, 'missing.py'), HOME: path.join(project.root, 'no-home'), CLAUDE_CONFIG_DIR: '' }
  const planned = cli(project, ['wiki', 'export', '--json'], { actor: null, env })
  assert.equal(planned.status, 0, planned.stderr)
  assert.equal(planned.json.applied, false)
  assert.ok(fs.existsSync(path.join(project.root, planned.json.bundle)))
  const applied = cli(project, ['wiki', 'export', '--apply'], { actor: null, env })
  assert.equal(applied.status, 1)
  assert.match(applied.stdout, /Not applied: the claude-obsidian core was not found/)
  assert.ok(!fs.existsSync(path.join(project.root, WIKI.qms)), 'nothing was written to the wiki')
})

// ---------------------------------------------------------------------------------------------------------
// Against the real plugin core.

const { core: CORE } = findCore(process.env)
const SKIP = !CORE ? 'the claude-obsidian core is not installed' : !pythonAvailable() ? 'python3 is not on the PATH' : false
const INIT_AT = '2026-03-16T00:00:00Z'

function runCore(args) {
  const result = spawnSync('python3', [CORE, ...args], { encoding: 'utf8' })
  return { ...result, json: result.stdout.trim().startsWith('{') ? JSON.parse(result.stdout) : null }
}

// A vault made the way the plugin makes one: its own init, reviewed (dry run) and then applied.
function initVault(dir) {
  const args = ['init', dir, '--generated-at', INIT_AT, '--operation-id', 'init-test-vault']
  const dry = runCore(args)
  assert.equal(dry.status, 0, dry.stderr)
  const applied = runCore([...args, '--approved-plan-sha256', dry.json.approved_plan_sha256, '--apply'])
  assert.equal(applied.status, 0, applied.stderr)
}

const lintStrict = (vault) => runCore(['lint', '--vault', vault, '--strict', '--frontmatter-policy', 'generated', '--format', 'json'])

test('applying the export to a real vault', { skip: SKIP }, async (t) => {
  const vault = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'franken-vault-')))
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }))
  initVault(vault)
  const exportOnce = (state) => {
    const plan = planExport(state, readVaultFiles(vault))
    if (!plan.bundle) return plan
    return { ...plan, result: applyBundle({ core: CORE, vault, bundleFile: writeBundle(vault, plan), planned: exportPaths() }) }
  }

  await t.test('the core inspects and applies the bundle, and its strict lint finds nothing', () => {
    const first = exportOnce(SAMPLE)
    assert.deepEqual([...first.result.changed].sort(), first.writes.map((write) => write.path).sort())
    for (const file of PAGE_PATHS) assert.ok(fs.existsSync(path.join(vault, file)))
    const lint = lintStrict(vault)
    assert.equal(lint.status, 0, JSON.stringify(lint.json?.summary?.category_counts ?? lint.stderr))
    assert.equal(lintVault({ core: CORE, vault }).ok, true)
    assert.ok(fs.existsSync(path.join(vault, '.vault-meta/transactions', first.operationId)), 'the core journaled the operation')
  })

  await t.test('exporting the same state again changes nothing', () => {
    assert.equal(exportOnce(SAMPLE).bundle, null)
  })

  await t.test('a later state replaces what changed, and the log keeps both entries', () => {
    const later = clone(SAMPLE)
    later.generated_at = '2026-03-20T08:00:00.000Z'
    later.changes.find((change) => change.id === 'CR-0008').status = 'in-progress'
    const second = exportOnce(later)
    assert.ok(second.result.changed.includes(`${WIKI.qms}/change-register.md`))
    const log = fs.readFileSync(path.join(vault, WIKI.log), 'utf8')
    assert.equal((log.match(/^## \[\d{4}-\d{2}-\d{2}\] generic \|/gm) ?? []).length, 2)
    assert.equal(lintStrict(vault).status, 0)
  })

  await t.test('a bundle drafted before the vault changed is refused and nothing is written', () => {
    const later = clone(SAMPLE)
    later.generated_at = '2026-03-21T08:00:00.000Z'
    later.changes[0].title = 'Changed again'
    const plan = planExport(later, readVaultFiles(vault))
    const bundleFile = writeBundle(vault, plan)
    const register = path.join(vault, WIKI.qms, 'change-register.md')
    const before = fs.readFileSync(register, 'utf8')
    fs.appendFileSync(path.join(vault, WIKI.log), '\nA hand edit after the plan.\n')
    assert.throws(() => applyBundle({ core: CORE, vault, bundleFile, planned: exportPaths() }), (error) => error instanceof FrankenError && error.code === 'wiki-conflict')
    assert.equal(fs.readFileSync(register, 'utf8'), before)
  })
})

test('./franken wiki export --apply in a project with a vault', { skip: SKIP }, (t) => {
  const project = makeProject()
  t.after(project.cleanup)
  initVault(project.root)
  const env = { CLAUDE_OBSIDIAN_CORE: CORE }
  const planned = cli(project, ['wiki', 'export'], { actor: null, env })
  assert.equal(planned.status, 0, planned.stderr)
  assert.match(planned.stdout, /transaction inspect/)
  const applied = cli(project, ['wiki', 'export', '--apply', '--json'], { actor: null, env })
  assert.equal(applied.status, 0, applied.stderr || applied.stdout)
  assert.equal(applied.json.applied, true)
  assert.equal(applied.json.lint.ok, true, JSON.stringify(applied.json.lint))
  const again = cli(project, ['wiki', 'export', '--apply'], { actor: null, env })
  assert.equal(again.status, 0)
  assert.match(again.stdout, /up to date/)
})
