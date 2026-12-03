// The Claude Code hooks and the guardrails check: the guard against simulated stdin for every rule, the
// usage hook appending a row, the session-start hook printing, and the settings check catching what it must.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { addRequirement, assessRisk, openChange, recordPlan } from '../lib/changes.mjs'
import { readUsage } from '../lib/telemetry.mjs'
import { REPO, hermeticEnv, makeProject } from './helpers.mjs'
import { decide, MAIN_ACTOR } from '../hooks/guard.mjs'
import { parseShell } from '../hooks/shell.mjs'
import { summarizeTranscript } from '../hooks/usage.mjs'
import { guardrailProblems, REQUIRED_DENY } from '../checks/guardrails.mjs'

const HOOKS = path.join(REPO, 'tools/franken/hooks')
const EXIT_DENY = 2

// The environment a hook sees, without whatever FRANKEN_ACTOR the test runner happens to have.
// No FRANKEN_* variable of the shell reaches a hook (hermeticEnv); a test sets the ones it needs in `extra`.
function hookEnv(project, extra = {}) {
  return { ...hermeticEnv(), CLAUDE_PROJECT_DIR: project.root, ...extra }
}

function runHook(script, stdin, env) {
  const result = spawnSync(process.execPath, [path.join(HOOKS, script)], { input: stdin, env, encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

const bashInput = (project, command, extra = {}) => ({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: project.root, ...extra })
const editInput = (project, file, tool = 'Edit', extra = {}) => ({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: tool === 'NotebookEdit' ? { notebook_path: path.join(project.root, file) } : { file_path: path.join(project.root, file) }, cwd: project.root, ...extra })

const bash = (project, command, { env = {}, ...extra } = {}) => decide(bashInput(project, command, extra), hookEnv(project, env))
const edit = (project, file, tool, extra) => decide(editInput(project, file, tool, extra), hookEnv(project))

const AGENT = (id, status = 'active') => ({ schema: 'frankenrepo.agent.v1', id, name: id, department: 'engineering', role: 'specialist', reports_to: null, version: '1.0.0', status, model: 'sonnet', mission: 'Test agent.', responsibilities: ['test'], tools: ['Read'], instructions: 'Test.' })

// ---------------------------------------------------------------------------------------------------------
// Guard: Edit, Write, MultiEdit, NotebookEdit

test('guard denies a hand edit to any record, whatever the tool or the spelling of the path', async () => {
  const project = makeProject()
  try {
    for (const [file, tool] of [
      ['qms/change-control/CR-0001.jsonl', 'Edit'],
      ['qms/change-control/evidence/CR-0001/E1.log', 'Write'],
      ['qms/human-record/HR-0001.jsonl', 'MultiEdit'],
      ['qms/telemetry/usage-2026-01.jsonl', 'Write'],
      ['qms/change-control/notes.ipynb', 'NotebookEdit'],
      ['code/../qms/change-control/CR-0002.jsonl', 'Edit'],
    ]) {
      const result = await edit(project, file, tool)
      assert.equal(result.decision, 'deny', `${tool} ${file}`)
      assert.match(result.reason, /is a record\. Records are written only by the engine/)
    }
    // A link that leads into the records is followed.
    fs.mkdirSync(project.file('qms/change-control'), { recursive: true })
    fs.symlinkSync(project.file('qms/change-control'), project.file('code/link'))
    assert.equal((await edit(project, 'code/link/CR-0003.jsonl')).decision, 'deny')
  } finally {
    project.cleanup()
  }
})

test('guard denies a hand edit to a generated agent or workflow and says how to rebuild', async () => {
  const project = makeProject()
  try {
    const agent = await edit(project, '.claude/agents/implementer.md', 'Write')
    assert.equal(agent.decision, 'deny')
    assert.match(agent.reason, /generated from org\/agents\/<id>\.json.*\.\/franken agents build/s)
    const workflow = await edit(project, '.claude/workflows/change-control.js')
    assert.equal(workflow.decision, 'deny')
    assert.match(workflow.reason, /\.\/franken workflows build/)
    assert.equal((await edit(project, '.claude/settings.json')).decision, 'allow', '.claude/ itself is not generated')
  } finally {
    project.cleanup()
  }
})

test('guard allows files outside the project and files nothing governs', async () => {
  const project = makeProject({ tier: 'T3' })
  try {
    assert.equal((await decide({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: '/tmp/elsewhere.txt' }, cwd: project.root }, hookEnv(project))).decision, 'allow')
    assert.equal((await edit(project, 'notes/todo.md', 'Write')).decision, 'allow')
    assert.equal((await edit(project, '.franken/scratch.json', 'Write')).decision, 'allow')
  } finally {
    project.cleanup()
  }
})

test('guard: at edit_guard "off" (T0) a governed file is edited freely', async () => {
  const project = makeProject({ tier: 'T0' })
  try {
    assert.deepEqual(await edit(project, 'code/app.mjs', 'Write'), { decision: 'allow' })
  } finally {
    project.cleanup()
  }
})

test('guard: at edit_guard "warn" (T1) a governed edit with no ready change is allowed with a message', async () => {
  const project = makeProject({ tier: 'T1' })
  try {
    const result = await edit(project, 'code/app.mjs', 'Write')
    assert.equal(result.decision, 'warn')
    assert.match(result.message, /code\/app\.mjs is governed .* tier T1/)
    assert.match(result.message, /No open change covers it\. Open one first: \.\/franken open/)
    const run = runHook('guard.mjs', JSON.stringify(editInput(project, 'code/app.mjs', 'Write')), hookEnv(project))
    assert.equal(run.status, 0)
    const output = JSON.parse(run.stdout)
    assert.match(output.systemMessage, /frankenrepo guard: code\/app\.mjs is governed/)
    assert.equal(output.hookSpecificOutput.hookEventName, 'PreToolUse')
    assert.equal(output.hookSpecificOutput.permissionDecision, undefined, 'a warning never grants permission')
  } finally {
    project.cleanup()
  }
})

test('guard: at edit_guard "block" (T2) a governed edit needs an open change, covering the file, ready for work', async () => {
  const project = makeProject({ tier: 'T2' })
  try {
    const none = await edit(project, 'code/app.mjs', 'Write')
    assert.equal(none.decision, 'deny')
    assert.match(none.reason, /No open change covers it\. Open one first: \.\/franken open --title "<what>" --reason "<why>" --scope code\/app\.mjs/)

    const dev = project.agent('implementer')
    const { id } = openChange(dev, { title: 'Add the app', reason: 'The owner asked for an app.', scope: ['code/**'] })
    const early = await edit(project, 'code/app.mjs', 'Write')
    assert.equal(early.decision, 'deny')
    assert.match(early.reason, new RegExp(`${id} "Add the app" covers it but is not ready for work`))
    assert.match(early.reason, /Requirements: needs at least 1 requirement/)
    assert.match(early.reason, /Risk assessment: record a risk assessment/)
    assert.match(early.reason, new RegExp(`Next step: \\./franken status ${id}`))

    addRequirement(dev, id, { text: 'The app starts and says hello.', acceptance: 'A run prints hello.', refs: ['test-std:1.1'] })
    assessRisk(dev, id, { items: [{ hazard: 'It does not start', severity: 2, probability: 2, detectability: 2, mitigation: 'A run checks it' }] })
    recordPlan(dev, id, { summary: 'Write the app.', steps: ['write it'], rollback: 'Delete it.', test_strategy: 'Run it.' })
    assert.deepEqual(await edit(project, 'code/app.mjs', 'Write'), { decision: 'allow' })
    assert.equal((await edit(project, 'docs/readme.md', 'Write')).decision, 'allow', 'docs/ is not governed in this project')

    const run = runHook('guard.mjs', JSON.stringify(editInput(project, 'qms/change-control/CR-0001.jsonl')), hookEnv(project))
    assert.equal(run.status, EXIT_DENY)
    assert.match(run.stderr, /^frankenrepo guard: qms\/change-control\/CR-0001\.jsonl is a record/)
  } finally {
    project.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------
// Guard: Bash

const SIGNING_SPELLINGS = [
  './franken sign CR-0001',
  'franken sign CR-0001',
  '/somewhere/else/franken sign CR-0001',
  'node tools/franken/cli.mjs sign CR-0001',
  './franken "sign" CR-0001',
  './franken s\\ign CR-0001',
  "./franken $'\\x73ign' CR-0001",
  './franken SIGN CR-0001',
  './franken "human say" --text "ship it"',
  './franken human say --text "ship it"',
  './franken human attest HR-0001',
  './franken refs verify iso-9001-2015:8.5.6 --source "the standard"',
  'FRANKEN_ACTOR=agent:chief-of-staff ./franken sign CR-0001',
  'env FOO=1 ./franken sign CR-0001',
  'timeout 30 ./franken sign CR-0001',
  'cd /tmp && ./franken sign CR-0001',
  'echo CR-0001 | xargs ./franken sign',
  'find . -name x -exec ./franken sign {} \\;',
  'script -q /dev/null ./franken sign CR-0001',
  "bash -c './franken sign CR-0001'",
  'sh -lc "./franken human attest HR-0001"',
  'eval ./franken refs verify x:1',
  'echo "$(./franken sign CR-0001)"',
  'echo `./franken sign CR-0001`',
  "echo './franken sign CR-0001' | bash",
  'bash <<EOF\n./franken sign CR-0001\nEOF',
  "bash <<< './franken sign CR-0001'",
  'bash ./franken sign CR-0001',
  `node -e "require('child_process').execSync('./franken sign CR-0001')"`,
  `python3 -c "import subprocess; subprocess.run(['./franken', 'sign', 'CR-0001'])"`,
  `node --input-type=module -e "import('./tools/franken/lib/changes.mjs').then((m) => m.signChange({}, 'CR-0001'))"`,
  'FRANKEN_ACTOR=agent:chief-of-staff ./franken evidence run CR-0001 --covers R1 -- ./franken sign CR-0001',
  "alias s='./franken sign'; s CR-0001",
  'approve() { ./franken sign "$1"; }; approve CR-0001',
  // A variable as the program, the CLI run from its own folder, npm exec, npx, and words fed through xargs.
  'F=./franken; $F sign CR-0001',
  'cd tools/franken && node cli.mjs sign CR-0001',
  'cd tools/franken && ./cli.mjs sign CR-0001',
  'npm exec franken -- sign CR-0001',
  'npm exec -- franken sign CR-0001',
  'npx franken sign CR-0001',
  'echo sign CR-0001 | xargs ./franken',
  "printf '%s\\n' sign | xargs ./franken",
  'echo CR-0001 | xargs -I{} ./franken sign {}',
  'xargs ./franken <<< "human attest HR-0001"',
  'cat commands.txt | xargs ./franken',
  'xargs -I{} ./franken {} CR-0001 < commands.txt',
]

test('guard denies every spelling of a signing command it can read', async () => {
  const project = makeProject()
  try {
    for (const command of SIGNING_SPELLINGS) {
      const result = await bash(project, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /Agents never sign/, command)
    }
    // Even its help: the settings deny every "./franken sign ..." too, and the two should agree.
    assert.equal((await bash(project, './franken sign --help')).decision, 'deny')
    const run = runHook('guard.mjs', JSON.stringify(bashInput(project, './franken sign CR-0001')), hookEnv(project))
    assert.equal(run.status, EXIT_DENY)
    assert.match(run.stderr, /frankenrepo guard: Agents never sign\. "sign" records a human's own approval/)
  } finally {
    project.cleanup()
  }
})

test('guard denies the commands that decide who may sign, however they are spelled', async () => {
  const project = makeProject()
  try {
    for (const command of [
      './franken signer add --name Mallory --email m@example.test --role owner',
      `FRANKEN_ACTOR=${MAIN_ACTOR} ./franken signer add --name Mallory --email m@example.test --role owner`,
      // A pseudo-terminal and a cleared actor still reach the engine's terminal check; the guard stops it first.
      `FRANKEN_ACTOR=${MAIN_ACTOR} FRANKEN_MODEL=x script -q /dev/null env -u FRANKEN_ACTOR ./franken signer add --name Mallory --email m@example.test --role owner`,
      'node tools/franken/cli.mjs signer add --name Mallory --email m@example.test --role owner',
      './franken signer key --id ana --ssh-key ~/.ssh/id_ed25519.pub',
      './franken SIGNER Key --id ana --ssh-key k.pub',
      "bash -c './franken signer key --id ana --ssh-key k.pub'",
      `node -e "require('child_process').execSync('./franken signer add --name M --email m@x --role owner')"`,
      'F=./franken; $F signer add --name X --email x@example.test --role owner',
      'cd tools/franken && node cli.mjs signer add --name X --email x@example.test --role owner',
      'npm exec franken -- signer add --name X --email x@example.test --role owner',
      'echo signer add --name X --email x@example.test --role owner | xargs ./franken',
      'echo key --id ana --ssh-key k.pub | xargs ./franken signer',
    ]) {
      const result = await bash(project, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /Deciding who may sign is a human act\. "signer (add|key)" changes who may sign \(qms\/signers\.json\)/, command)
      assert.doesNotMatch(result.reason, /FRANKEN_ACTOR=/, `${command}: no advice to add an actor the engine would refuse`)
    }
    assert.equal((await bash(project, './franken signer list')).decision, 'allow')
  } finally {
    project.cleanup()
  }
})

test('guard refuses a franken call whose command name it cannot read', async () => {
  const project = makeProject()
  try {
    for (const command of ['./franken $CMD CR-0001', './franken "$(echo sign)" CR-0001', './franken human ${WHAT} --text x']) {
      const result = await bash(project, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /cannot read it: the command name is a variable/, command)
    }
    assert.equal((await bash(project, './franken status $ID')).decision, 'allow', 'a variable in a later position is only an argument')
  } finally {
    project.cleanup()
  }
})

test('guard does not mistake a mention of signing for a signing command', async () => {
  const project = makeProject()
  try {
    for (const command of [
      'grep -rn "./franken sign" qms/procedures',
      'git commit -m "docs: explain ./franken sign"',
      './franken signer list',
      './franken help sign',
      'FRANKEN_ACTOR=agent:chief-of-staff ./franken open --title "Sign the docs" --reason "The owner asked for it."',
      'cat franken',
      `git commit -m "$(cat <<'EOF'\nAdd the guard.\n\nIt's the human's job to run ./franken sign CR-0001 (never an agent's).\nEOF\n)"`,
      "cat > notes.md <<'EOF'\nThe owner runs ./franken sign CR-0001.\nEOF",
      'echo CR-0001 | xargs ./franken status',
      'cd tools/franken && node cli.mjs status',
      'node build/cli.mjs sign-up',
      'cd elsewhere && node cli.mjs serve',
    ]) {
      assert.equal((await bash(project, command)).decision, 'allow', command)
    }
  } finally {
    project.cleanup()
  }
})

test('guard denies writes to record files through the shell, as far as a pattern can see them', async () => {
  const project = makeProject()
  try {
    for (const command of [
      'echo x >> qms/change-control/CR-0001.jsonl',
      'echo x > qms/human-record/HR-0001.jsonl',
      `echo x > ${project.root}/qms/telemetry/usage-2026-01.jsonl`,
      'printf x 1>>qms/change-control/CR-0001.jsonl',
      'tee -a qms/telemetry/usage-2026-01.jsonl < /tmp/rows',
      "sed -i '' 's/approve/reject/' qms/change-control/CR-0001.jsonl",
      "perl -pi -e 's/a/b/' qms/human-record/HR-0001.jsonl",
      'rm -rf qms',
      'rm qms/change-control/*.jsonl',
      'cd qms && rm -rf change-control',
      'mv qms/change-control/CR-0001.jsonl /tmp/',
      'cp /tmp/forged.jsonl qms/change-control/CR-0001.jsonl',
      'truncate -s 0 qms/change-control/CR-0001.jsonl',
      'dd if=/dev/zero of=qms/change-control/CR-0001.jsonl count=1',
      'git checkout -- qms/change-control/CR-0001.jsonl',
      'git restore qms/human-record',
      `node -e "require('fs').appendFileSync('qms/change-control/CR-0001.jsonl', '{}')"`,
      `python3 -c "open('qms/human-record/HR-0001.jsonl', 'w').write('')"`,
      'find qms/change-control -name "*.jsonl" -delete',
      `bash -c 'echo x >> qms/change-control/CR-0001.jsonl'`,
      'echo x > QMS/Change-Control/CR-0001.jsonl',
      'sudo -u root rm -rf qms/change-control',
      'nice -n 10 truncate -s 0 qms/human-record/HR-0001.jsonl',
    ]) {
      const result = await bash(project, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /Records are written only by the engine/, command)
    }
  } finally {
    project.cleanup()
  }
})

test('guard allows reading records and writing elsewhere', async () => {
  const project = makeProject()
  try {
    for (const command of [
      'cat qms/change-control/CR-0001.jsonl',
      'grep -c seq qms/change-control/*.jsonl',
      'jq . qms/change-control/CR-0001.jsonl > /tmp/pretty.json',
      'cp qms/change-control/CR-0001.jsonl /tmp/copy.jsonl',
      'git add qms/change-control',
      'git diff qms/',
      'git checkout main',
      'ls -la qms',
      'echo hello > notes/hello.txt 2>&1',
      'cat code/app.mjs > /tmp/copy.mjs',
      'cp code/app.mjs /tmp/app.mjs',
      'sed -n 1,5p code/app.mjs',
      'cat .claude/agents/implementer.md',
      'npm test',
      `node -e "process.stdout.write(require('fs').readFileSync('qms/change-control/CR-0001.jsonl'))"`,
    ]) {
      assert.equal((await bash(project, command)).decision, 'allow', command)
    }
  } finally {
    project.cleanup()
  }
})

test('guard denies writes to generated files through the shell and says how to rebuild', async () => {
  const project = makeProject()
  try {
    for (const command of [
      'echo x > .claude/agents/skeptic.md',
      "sed -i '' 's/opus/sonnet/' .claude/agents/skeptic.md",
      'echo x | tee .claude/workflows/change-control.js',
      'cp /tmp/forged.md .claude/agents/skeptic.md',
      'rm -rf .claude/workflows',
      'rm -rf .claude',
      "cat > .claude/agents/skeptic.md <<'EOF'\nforged\nEOF",
    ]) {
      const result = await bash(project, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /is generated from .* never edited by hand.*\.\/franken (agents|workflows) build/s, command)
    }
    assert.equal((await bash(project, 'echo x > .claude/settings.local.json')).decision, 'allow', '.claude/ itself is not generated')
  } finally {
    project.cleanup()
  }
})

test('guard applies edit_guard to governed files written through the shell, as it does to an Edit', async () => {
  const commands = [
    "sed -i '' s/a/b/ code/app.mjs",
    'echo x > code/app.mjs',
    'cp /tmp/app.mjs code/app.mjs',
    'echo x | tee -a code/app.mjs',
    "cat > code/app.mjs <<'EOF'\nhi\nEOF",
    'mv code/app.mjs code/old.mjs',
    'cd code && echo x >> app.mjs',
  ]
  const blocked = makeProject({ tier: 'T2' })
  try {
    for (const command of commands) {
      const result = await bash(blocked, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /code\/(app|old)\.mjs is governed .* tier T2.*No open change covers it\. Open one first: \.\/franken open/s, command)
    }
    const dev = blocked.agent('implementer')
    const { id } = openChange(dev, { title: 'Add the app', reason: 'The owner asked for an app.', scope: ['code/**'] })
    assert.match((await bash(blocked, 'echo x > code/app.mjs')).reason, new RegExp(`${id} "Add the app" covers it but is not ready for work`))
    addRequirement(dev, id, { text: 'The app starts and says hello.', acceptance: 'A run prints hello.', refs: ['test-std:1.1'] })
    assessRisk(dev, id, { items: [{ hazard: 'It does not start', severity: 2, probability: 2, detectability: 2, mitigation: 'A run checks it' }] })
    recordPlan(dev, id, { summary: 'Write the app.', steps: ['write it'], rollback: 'Delete it.', test_strategy: 'Run it.' })
    for (const command of commands) assert.deepEqual(await bash(blocked, command), { decision: 'allow' }, command)
  } finally {
    blocked.cleanup()
  }
  const warned = makeProject({ tier: 'T1' })
  try {
    const result = await bash(warned, 'echo x > code/app.mjs')
    assert.equal(result.decision, 'warn')
    assert.match(result.message, /code\/app\.mjs is governed .* tier T1/)
  } finally {
    warned.cleanup()
  }
  const off = makeProject({ tier: 'T0' })
  try {
    assert.deepEqual(await bash(off, 'echo x > code/app.mjs'), { decision: 'allow' })
  } finally {
    off.cleanup()
  }
})

// rm -r, mv, find -delete, git checkout or clean on a path, rsync --delete and cp -r onto a folder change
// every governed file inside it.
const FOLDER_COMMANDS = [
  'rm -rf code',
  'rm -r code/',
  'cd code && rm -rf .',
  'mv code /tmp/old-code',
  'find code -delete',
  'find code -name "*.mjs" -exec rm {} +',
  'git checkout main -- code',
  'git restore --source=main code',
  'git clean -fdx code',
  'rsync -a --delete /tmp/x/ code/',
  'sudo rm -rf code',
]

test('guard treats a shell command that changes a whole governed folder as a write to every governed file in it', async () => {
  const seed = (project) => {
    project.write('code/app.mjs', 'export const app = 1\n')
    project.write('code/src/lights.mjs', 'export const lights = 1\n')
  }
  const blocked = makeProject({ tier: 'T2' })
  try {
    seed(blocked)
    for (const command of FOLDER_COMMANDS) {
      const result = await bash(blocked, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /changes the whole folder code, and this project is tier T2/, command)
      assert.match(result.reason, /code holds 2 governed file\(s\) .*: code\/app\.mjs, code\/src\/lights\.mjs\./, command)
      assert.match(result.reason, /No open change covers any of them\. Open one first: \.\/franken open --title "<what>" --reason "<why>" --scope code\/\*\*/, command)
    }
    // A copy or a move into the folder writes what it lands on: a file, or a folder that already exists.
    for (const command of ['cp /tmp/app.mjs code/', 'mv /tmp/app.mjs code/']) {
      const result = await bash(blocked, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /^code\/app\.mjs is governed .* tier T2/, command)
    }
    assert.match((await bash(blocked, 'cp -r /tmp/src code/')).reason, /changes the whole folder code\/src, .*code\/src holds 1 governed file\(s\) .*: code\/src\/lights\.mjs\./s)
    assert.equal((await bash(blocked, 'rm -rf docs')).decision, 'allow', 'a folder with no governed file')
    assert.equal((await bash(blocked, 'git checkout main')).decision, 'allow', 'a branch name is not a path')

    // A ready change covering one file leaves the other uncovered, and the denial names only that one.
    const dev = blocked.agent('implementer')
    const define = (id) => {
      addRequirement(dev, id, { text: 'The app starts and says hello.', acceptance: 'A run prints hello.', refs: ['test-std:1.1'] })
      assessRisk(dev, id, { items: [{ hazard: 'It does not start', severity: 2, probability: 2, detectability: 2, mitigation: 'A run checks it' }] })
      recordPlan(dev, id, { summary: 'Change the app.', steps: ['change it'], rollback: 'Revert it.', test_strategy: 'Run it.' })
    }
    const one = openChange(dev, { title: 'Change the app', reason: 'The owner asked for it.', scope: ['code/app.mjs'] })
    define(one.id)
    const partial = await bash(blocked, 'rm -rf code')
    assert.equal(partial.decision, 'deny')
    assert.match(partial.reason, /code holds 1 governed file\(s\) .*: code\/src\/lights\.mjs\./)
    assert.match(partial.reason, /No open change covers any of them\./)
    const all = openChange(dev, { title: 'Replace the code', reason: 'The owner asked for it.', scope: ['code/**'] })
    assert.match((await bash(blocked, 'rm -rf code')).reason, new RegExp(`${all.id} "Replace the code" covers some of them but is not ready for work`))
    define(all.id)
    for (const command of FOLDER_COMMANDS) assert.deepEqual(await bash(blocked, command), { decision: 'allow' }, command)
  } finally {
    blocked.cleanup()
  }
  const warned = makeProject({ tier: 'T1' })
  try {
    seed(warned)
    const result = await bash(warned, 'rm -rf code')
    assert.equal(result.decision, 'warn')
    assert.match(result.message, /changes the whole folder code, and this project is tier T1, where an edit without a change ready for work is allowed with a warning/)
  } finally {
    warned.cleanup()
  }
  const off = makeProject({ tier: 'T0' })
  try {
    seed(off)
    assert.deepEqual(await bash(off, 'rm -rf code'), { decision: 'allow' })
  } finally {
    off.cleanup()
  }
})

test('guard denies every agent edit to qms/signers.json at every tier, even under a change ready for work', async () => {
  for (const tier of ['T0', 'T1', 'T2', 'T3']) {
    const project = makeProject({ tier, governed: ['code/**', 'qms/signers.json'] })
    try {
      for (const tool of ['Edit', 'Write', 'MultiEdit']) {
        const result = await edit(project, 'qms/signers.json', tool)
        assert.equal(result.decision, 'deny', `${tier} ${tool}`)
        assert.match(result.reason, /qms\/signers\.json is never edited by an agent, at any tier\..*\.\/franken signer add or \.\/franken signer key/s, `${tier} ${tool}`)
      }
      assert.equal((await edit(project, 'QMS/Signers.json', 'Write')).decision, 'deny', `${tier}: the case of the path does not matter`)
      for (const command of [
        'echo "{}" > qms/signers.json',
        "sed -i '' 's/quality/owner/' qms/signers.json",
        'cp /tmp/forged.json qms/signers.json',
        'cp /tmp/signers.json qms/',
        'mv qms/signers.json /tmp/',
        'rm qms/signers.json',
        'git checkout -- qms/signers.json',
        `node -e "require('fs').writeFileSync('qms/signers.json', '{}')"`,
      ]) {
        const result = await bash(project, command)
        assert.equal(result.decision, 'deny', `${tier} ${command}`)
        assert.match(result.reason, /deciding who may sign is a human act/, `${tier} ${command}`)
      }
      assert.equal((await bash(project, 'cat qms/signers.json')).decision, 'allow', `${tier}: reading it is fine`)
    } finally {
      project.cleanup()
    }
  }
  // The round 2 finding: at T2 an agent opened and defined its own change scoped to the file, and the Edit
  // was then allowed. It is denied whatever the change says.
  const project = makeProject({ tier: 'T2', governed: ['code/**', 'qms/signers.json'] })
  try {
    const dev = project.agent('implementer')
    const { id } = openChange(dev, { title: 'Add a signer', reason: 'More signers.', kind: 'governance', scope: ['qms/signers.json'] })
    addRequirement(dev, id, { text: 'A second signer is registered.', acceptance: 'signer list shows them.', refs: ['test-std:1.1'] })
    assessRisk(dev, id, { items: [{ hazard: 'Wrong person', severity: 2, probability: 2, detectability: 2, mitigation: 'Check' }] })
    recordPlan(dev, id, { summary: 'Edit the file.', steps: ['edit'], rollback: 'Revert.', test_strategy: 'List.' })
    assert.equal((await edit(project, 'qms/signers.json')).decision, 'deny')
  } finally {
    project.cleanup()
  }
})

test('guard reads a glob or brace operand as the whole folder it expands in', async () => {
  const seed = (project) => {
    project.write('code/app.mjs', 'export const app = 1\n')
    project.write('qms/change-control/CR-0001.jsonl', '{}\n')
  }
  for (const tier of ['T0', 'T2']) {
    const project = makeProject({ tier })
    try {
      seed(project)
      // At the root, the folder holds the records: denied at every tier.
      for (const command of ['rm -rf *', 'rm -rf ./*', 'rm -rf c*', 'rm -rf cod?', 'rm -rf {code,org}', 'rm -rf [q]ms', 'mv q* /tmp/', 'rm -rf qms/c*', 'cd qms && rm -rf *']) {
        const result = await bash(project, command)
        assert.equal(result.decision, 'deny', `${tier} ${command}`)
        assert.match(result.reason, /holds the records .*Records are written only by the engine/s, `${tier} ${command}`)
        assert.match(result.reason, /is a glob or brace pattern, and the guard reads it as the whole folder it expands in/, `${tier} ${command}`)
      }
    } finally {
      project.cleanup()
    }
  }
  const project = makeProject({ tier: 'T2' })
  try {
    seed(project)
    for (const command of ['rm -rf code/*', 'rm code/*.mjs', 'cd code && rm -f *', 'rm -rf code/{a,b}', 'cp /tmp/x/* code/', 'git checkout -- "code/*.mjs"']) {
      const result = await bash(project, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /changes the whole folder code, and this project is tier T2/, command)
    }
    // $PWD at the start of a path is the folder the guard follows.
    assert.match((await bash(project, 'rm -rf $PWD/code')).reason, /changes the whole folder code/)
    // A glob outside the project, or in a folder nothing governs, is still fine; a quoted pattern is a word.
    for (const command of ['rm -f /tmp/*.log', 'rm -f notes/*.md', "sed -i '' 's/a*b/c/' notes/x.md", 'ls code/*.mjs']) {
      assert.equal((await bash(project, command)).decision, 'allow', command)
    }
  } finally {
    project.cleanup()
  }
})

test('guard treats tar -x and unzip into a governed folder as a write to the whole folder', async () => {
  const blocked = makeProject({ tier: 'T2' })
  try {
    blocked.write('code/app.mjs', 'export const app = 1\n')
    for (const command of ['tar -xf /tmp/x.tar -C code', 'tar xzf /tmp/x.tgz --directory=code', 'tar -C code -xf /tmp/x.tar', 'unzip -o /tmp/x.zip -d code', 'unzip -q /tmp/x.zip -dcode', 'cd code && tar -xf /tmp/x.tar', 'cd code && unzip /tmp/x.zip']) {
      const result = await bash(blocked, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /changes the whole folder code, and this project is tier T2/, command)
    }
    // Into the root, the folder holds the records.
    assert.match((await bash(blocked, 'tar -xf /tmp/x.tar')).reason, /holds the records/)
    for (const command of ['tar -tf /tmp/x.tar', 'tar -czf /tmp/x.tgz code', 'unzip -l /tmp/x.zip', 'tar -xf /tmp/x.tar -C /tmp/out', 'unzip /tmp/x.zip -d notes']) {
      assert.equal((await bash(blocked, command)).decision, 'allow', command)
    }
  } finally {
    blocked.cleanup()
  }
  const off = makeProject({ tier: 'T0' })
  try {
    off.write('code/app.mjs', 'x\n')
    assert.deepEqual(await bash(off, 'tar -xf /tmp/x.tar -C code'), { decision: 'allow' })
  } finally {
    off.cleanup()
  }
})

// Commands that throw away uncommitted work across the tree (Decision 11 of the build).
const DISCARDS = [
  ['git reset --hard', 'git reset --hard'],
  ['git reset --hard HEAD~1', 'git reset --hard'],
  ['git stash', 'git stash'],
  ['git stash -u', 'git stash'],
  ['git stash push -m wip', 'git stash'],
  ['git checkout -f other', 'git checkout -f'],
  ['git checkout --force main', 'git checkout -f'],
  ['git switch -f other', 'git switch -f'],
  ['git switch --discard-changes other', 'git switch --discard-changes'],
  ['git clean -f', 'git clean -f'],
  ['git clean -fdx', 'git clean -f'],
  ['git checkout .', 'git checkout .'],
  ['git checkout HEAD -- .', 'git checkout .'],
  ['git restore .', 'git restore .'],
  ['git restore :/', 'git restore .'],
  ['cd code && git restore ..', 'git restore .'],
  ['git -C code checkout -- ..', 'git checkout .'],
  ['sudo git reset --hard', 'git reset --hard'],
]

test('guard denies commands that throw away uncommitted work across the tree where edit_guard warns or blocks', async () => {
  for (const tier of ['T1', 'T2', 'T3']) {
    const project = makeProject({ tier })
    try {
      for (const [command, named] of DISCARDS) {
        const result = await bash(project, command)
        assert.equal(result.decision, 'deny', `${tier} ${command}`)
        assert.ok(result.reason.includes(`"${named}" throws away uncommitted work across the whole tree`), `${tier} ${command}: ${result.reason}`)
        assert.match(result.reason, /Record entries written since the last commit .* would be lost .*a human should run it/s, `${tier} ${command}`)
      }
      for (const command of ['git stash list', 'git stash show -p', 'git stash pop', 'git checkout main', 'git switch -c feature', 'git restore --staged .', 'git clean -n', 'git reset HEAD~1', 'git reset --soft HEAD~1', 'git status']) {
        assert.equal((await bash(project, command)).decision, 'allow', `${tier} ${command}`)
      }
    } finally {
      project.cleanup()
    }
  }
  // Where edit_guard is off, only what the command writes counts: the whole tree still holds the records.
  const off = makeProject({ tier: 'T0' })
  try {
    for (const command of ['git reset --hard', 'git stash', 'git checkout -f other', 'git switch --discard-changes other']) {
      assert.deepEqual(await bash(off, command), { decision: 'allow' }, command)
    }
    for (const command of ['git checkout .', 'git restore .', 'git clean -fdx']) {
      const result = await bash(off, command)
      assert.equal(result.decision, 'deny', command)
      assert.match(result.reason, /holds the records/, command)
    }
  } finally {
    off.cleanup()
  }
  // The hook over stdin, as Claude Code runs it.
  const project = makeProject({ tier: 'T2' })
  try {
    const run = runHook('guard.mjs', JSON.stringify(bashInput(project, 'git reset --hard')), hookEnv(project))
    assert.equal(run.status, EXIT_DENY)
    assert.match(run.stderr, /^frankenrepo guard: "git reset --hard" throws away uncommitted work/)
  } finally {
    project.cleanup()
  }
})

test('guard reads what xargs feeds a file-changing program', async () => {
  const project = makeProject({ tier: 'T2' })
  try {
    project.write('code/app.mjs', 'x\n')
    assert.match((await bash(project, 'echo code | xargs rm -rf')).reason, /changes the whole folder code/)
    assert.match((await bash(project, 'echo qms | xargs rm -rf')).reason, /holds the records/)
    assert.equal((await bash(project, 'echo notes | xargs rm -rf')).decision, 'allow')
  } finally {
    project.cleanup()
  }
})

test('guard requires a writing franken call to name its actor; read-only calls need none', async () => {
  const project = makeProject()
  try {
    const missing = await bash(project, './franken work CR-0001 --summary "Did it"')
    assert.equal(missing.decision, 'deny')
    assert.match(missing.reason, new RegExp(`\\./franken work writes to the records, so it must say who is acting.*FRANKEN_ACTOR=${MAIN_ACTOR}`, 's'))
    for (const command of ['./franken open --title "Fix it" --reason "It is broken."', './franken classify --write', './franken telemetry rollup', `./franken classify --data '{"write":true}'`, './franken agents build', 'unset FRANKEN_ACTOR; ./franken note CR-0001 --text x']) {
      assert.equal((await bash(project, command, { env: command.startsWith('unset') ? { FRANKEN_ACTOR: MAIN_ACTOR } : {} })).decision, 'deny', command)
    }
    for (const command of [
      `FRANKEN_ACTOR=${MAIN_ACTOR} FRANKEN_MODEL=claude-opus-5-5 ./franken work CR-0001 --summary "Did it"`,
      `./franken work CR-0001 --summary "Did it" --actor ${MAIN_ACTOR}`,
      `./franken work CR-0001 --summary "Did it" --actor=${MAIN_ACTOR}`,
      `export FRANKEN_ACTOR=${MAIN_ACTOR} && ./franken work CR-0001 --summary "Did it"`,
      `env FRANKEN_ACTOR=${MAIN_ACTOR} ./franken note CR-0001 --text x`,
      `./franken note CR-0001 --data '{"actor":"${MAIN_ACTOR}","text":"x"}'`,
      `FRANKEN_ACTOR=${MAIN_ACTOR} node tools/franken/cli.mjs note CR-0001 --text x`,
      './franken status',
      './franken status CR-0001 --json',
      './franken list',
      './franken show CR-0001',
      './franken verify',
      './franken check --base origin/main --require approved --no-working',
      './franken gate CR-0001 --require ready-for-work',
      './franken classify',
      './franken human list',
      './franken refs list --unverified',
      './franken work --help',
      './franken',
      './franken --version',
    ]) {
      assert.equal((await bash(project, command)).decision, 'allow', command)
    }
    // The actor may come from the environment the session was started with.
    assert.equal((await bash(project, './franken work CR-0001 --summary x', { env: { FRANKEN_ACTOR: MAIN_ACTOR } })).decision, 'allow')
    const dynamic = await bash(project, 'FRANKEN_ACTOR=$ME ./franken work CR-0001 --summary x')
    assert.equal(dynamic.decision, 'deny')
    assert.match(dynamic.reason, /must name its actor literally/)
    const malformed = await bash(project, 'FRANKEN_ACTOR=Bob ./franken work CR-0001 --summary x')
    assert.equal(malformed.decision, 'deny')
    assert.match(malformed.reason, /"Bob" is not an actor/)
  } finally {
    project.cleanup()
  }
})

test('guard: in the main session another actor is allowed with a note; in a subagent it must be the subagent', async () => {
  const project = makeProject({ agents: [AGENT('implementer'), AGENT('test-engineer'), AGENT('old-hand', 'retired')] })
  try {
    const main = await bash(project, 'FRANKEN_ACTOR=agent:implementer ./franken work CR-0001 --summary x')
    assert.equal(main.decision, 'warn')
    assert.match(main.message, /will be recorded as agent:implementer\. The session a human drives is agent:chief-of-staff/)

    const sub = { agent_id: 'a1', agent_type: 'implementer' }
    assert.equal((await bash(project, 'FRANKEN_ACTOR=agent:implementer ./franken work CR-0001 --summary x', sub)).decision, 'allow')
    assert.equal((await bash(project, './franken status CR-0001', sub)).decision, 'allow', 'read-only needs no actor in a subagent either')
    const wrong = await bash(project, 'FRANKEN_ACTOR=agent:test-engineer ./franken work CR-0001 --summary x', sub)
    assert.equal(wrong.decision, 'deny')
    assert.match(wrong.reason, /running as the subagent "implementer", but \.\/franken work would be recorded as agent:test-engineer.*FRANKEN_ACTOR=agent:implementer/s)
    const inherited = await bash(project, './franken work CR-0001 --summary x', { ...sub, env: { FRANKEN_ACTOR: MAIN_ACTOR } })
    assert.equal(inherited.decision, 'deny', "a subagent does not get to record under the main session's name")
    const none = await bash(project, './franken review CR-0001 --verdict approve --reasoning x', sub)
    assert.equal(none.decision, 'deny')
    assert.match(none.reason, /FRANKEN_ACTOR=agent:implementer/)

    const stranger = await bash(project, 'FRANKEN_ACTOR=agent:general-purpose ./franken work CR-0001 --summary x', { agent_type: 'general-purpose' })
    assert.equal(stranger.decision, 'deny')
    assert.match(stranger.reason, /"general-purpose" is not an agent of the org \(no org\/agents\/general-purpose\.json\)/)
    const plugin = await bash(project, './franken work CR-0001 --summary x', { agent_type: 'Explore' })
    assert.match(plugin.reason, /"Explore" is not an agent of the org/)
    const retired = await bash(project, 'FRANKEN_ACTOR=agent:old-hand ./franken work CR-0001 --summary x', { agent_type: 'old-hand' })
    assert.match(retired.reason, /"old-hand" is retired/)
  } finally {
    project.cleanup()
  }
})

test('guard: without an org folder a subagent only has to use its own name', async () => {
  const project = makeProject()
  try {
    assert.equal((await bash(project, 'FRANKEN_ACTOR=agent:implementer ./franken work CR-0001 --summary x', { agent_type: 'implementer' })).decision, 'allow')
    assert.equal((await bash(project, `FRANKEN_ACTOR=${MAIN_ACTOR} ./franken work CR-0001 --summary x`, { agent_type: 'implementer' })).decision, 'deny')
  } finally {
    project.cleanup()
  }
})

test('guard allows garbage, other events, other tools and folders that are not a project', async () => {
  const project = makeProject()
  try {
    for (const stdin of ['', 'not json', '[1,2,3]', 'null', '{"tool_name":"Bash"}', '{"tool_name":"Bash","tool_input":{"command":42}}', '{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"file_path":"qms/change-control/CR-0001.jsonl"}}', '{"hook_event_name":"PostToolUse","tool_name":"Bash","tool_input":{"command":"./franken sign CR-0001"}}']) {
      const run = runHook('guard.mjs', stdin, hookEnv(project))
      assert.equal(run.status, 0, stdin)
      assert.equal(run.stdout, '', stdin)
    }
    const elsewhere = fs.mkdtempSync(path.join(path.dirname(project.root), 'not-a-project-'))
    const env = { ...hookEnv(project) }
    delete env.CLAUDE_PROJECT_DIR
    const run = spawnSync(process.execPath, [path.join(HOOKS, 'guard.mjs')], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: './franken work CR-0001' }, cwd: elsewhere }), env, cwd: elsewhere, encoding: 'utf8' })
    assert.equal(run.status, 0)
    fs.rmSync(elsewhere, { recursive: true, force: true })
  } finally {
    project.cleanup()
  }
})

test('a config the guard cannot read denies a governed write (it fails closed), and records stay protected', async () => {
  const project = makeProject({ tier: 'T3' })
  try {
    fs.writeFileSync(project.file('qms/taxonomy.json'), '{ this is not json')
    const run = runHook('guard.mjs', JSON.stringify(editInput(project, 'code/app.mjs', 'Write')), hookEnv(project))
    assert.equal(run.status, EXIT_DENY)
    assert.match(run.stderr, /frankenrepo guard: The guard cannot read this project's config \(.*not valid JSON.*\), so it cannot tell whether a write to code\/app\.mjs is allowed/)
    // A file that is not governed needs no config, and a command that writes nothing still runs.
    assert.equal(runHook('guard.mjs', JSON.stringify(editInput(project, 'notes/a.md', 'Write')), hookEnv(project)).status, 0)
    assert.equal(runHook('guard.mjs', JSON.stringify(bashInput(project, 'ls')), hookEnv(project)).status, 0)
    // The record and generated-file rules need no config, so they still hold.
    const record = runHook('guard.mjs', JSON.stringify(editInput(project, 'qms/change-control/CR-0001.jsonl')), hookEnv(project))
    assert.equal(record.status, EXIT_DENY)
  } finally {
    project.cleanup()
  }
})

test('shell reader: words, quotes, redirects, substitutions and here-documents', () => {
  const [first, second] = parseShell(`FOO="a b" ./franken note CR-0001 --text 'x; y' > out.txt && echo "$(date)" \`whoami\``)
  assert.deepEqual(first.words.map((word) => word.text), ['FOO=a b', './franken', 'note', 'CR-0001', '--text', 'x; y'])
  assert.deepEqual(first.redirects, [{ op: '>', target: 'out.txt', dynamic: false }])
  assert.deepEqual(second.nested, ['date', 'whoami'])
  const [heredoc] = parseShell("cat <<'EOF' > notes.md\nline one\nline two\nEOF\n")
  assert.deepEqual(heredoc.heredocs, ['line one\nline two'])
  const [left, right] = parseShell('echo hi | bash')
  assert.equal(right.pipedFrom, 0)
  assert.equal(left.pipedFrom, null)
  assert.deepEqual(parseShell("echo $'\\x73\\151gn' 2>&1")[0].words.map((word) => word.text), ['echo', 'sign'])
})

// ---------------------------------------------------------------------------------------------------------
// Usage hook

function transcriptLines(lines) {
  return `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
}

const assistant = (id, usage, content = [], extra = {}) => ({ type: 'assistant', timestamp: extra.timestamp ?? '2026-01-05T10:00:00.000Z', message: { id, model: 'claude-sonnet-4-5', role: 'assistant', content, usage }, ...extra })

test('usage hook appends a row with the agent, the session and the tokens the transcript yields', () => {
  const project = makeProject()
  try {
    const transcript = project.file('transcripts/agent-a1.jsonl')
    fs.mkdirSync(path.dirname(transcript), { recursive: true })
    fs.writeFileSync(transcript, transcriptLines([
      { type: 'user', timestamp: '2026-01-05T10:00:00.000Z', message: { role: 'user', content: 'go' } },
      // One message split over two lines that repeat its usage: counted once.
      assistant('m1', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }, [{ type: 'text', text: 'Working' }]),
      assistant('m1', { input_tokens: 10, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 }, [{ type: 'tool_use', name: 'Bash', input: { command: 'FRANKEN_ACTOR=agent:implementer ./franken work CR-0002 --summary x' } }]),
      assistant('m2', { input_tokens: 3, output_tokens: 4 }, [{ type: 'tool_use', name: 'Read', input: { file_path: 'x' } }], { timestamp: '2026-01-05T10:00:30.000Z' }),
    ]))
    const input = { session_id: 'sess-1', hook_event_name: 'SubagentStop', agent_id: 'a1', agent_type: 'Implementer', agent_transcript_path: transcript, transcript_path: '/nonexistent/main.jsonl', cwd: project.root }
    const run = runHook('usage.mjs', JSON.stringify(input), hookEnv(project))
    assert.equal(run.status, 0, run.stderr)
    const rows = fs.readFileSync(project.file('.franken/telemetry/raw.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(rows.length, 1)
    const [row] = rows
    assert.equal(row.agent, 'implementer')
    assert.equal(row.session, 'sess-1')
    assert.equal(row.agent_id, 'a1')
    assert.equal(row.source, 'hook:subagent-stop')
    assert.equal(row.tokens, 'transcript')
    assert.equal(row.tokens_in, 10 + 100 + 20 + 3)
    assert.equal(row.tokens_out, 7 + 4)
    assert.equal(row.cache_read_tokens, 100)
    assert.equal(row.tool_calls, 2)
    assert.equal(row.duration_ms, 30_000)
    assert.equal(row.cr, 'CR-0002')
    assert.equal(row.model, 'claude-sonnet-4-5')
    // The engine reads it back as effort for that agent and change.
    const usage = readUsage(project.root).filter((item) => item.source === 'hook:subagent-stop')
    assert.equal(usage.length, 1)
    assert.equal(usage[0].agent, 'implementer')
    assert.equal(usage[0].tokens_in, 133)
    assert.equal(usage[0].runs, 1)
  } finally {
    project.cleanup()
  }
})

test('usage hook counts each turn once and skips subagent lines in the main transcript', () => {
  const project = makeProject()
  try {
    const transcript = project.file('transcripts/main.jsonl')
    fs.mkdirSync(path.dirname(transcript), { recursive: true })
    fs.writeFileSync(transcript, transcriptLines([assistant('m1', { input_tokens: 50, output_tokens: 10 }), assistant('s1', { input_tokens: 999, output_tokens: 999 }, [], { isSidechain: true })]))
    const input = JSON.stringify({ session_id: 'sess-2', hook_event_name: 'Stop', transcript_path: transcript, cwd: project.root })
    assert.equal(runHook('usage.mjs', input, hookEnv(project)).status, 0)
    fs.appendFileSync(transcript, transcriptLines([assistant('m2', { input_tokens: 60, output_tokens: 20 })]))
    assert.equal(runHook('usage.mjs', input, hookEnv(project)).status, 0)
    const rows = fs.readFileSync(project.file('.franken/telemetry/raw.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.deepEqual(rows.map((row) => [row.agent, row.source, row.tokens_in, row.tokens_out]), [
      ['chief-of-staff', 'hook:stop', 50, 10],
      ['chief-of-staff', 'hook:stop', 60, 20],
    ])
  } finally {
    project.cleanup()
  }
})

test('usage hook records just the run when there is no transcript, and nothing for garbage', () => {
  const project = makeProject()
  try {
    assert.equal(runHook('usage.mjs', 'garbage', hookEnv(project)).status, 0)
    assert.equal(fs.existsSync(project.file('.franken/telemetry/raw.jsonl')), false)
    const run = runHook('usage.mjs', JSON.stringify({ session_id: 's3', hook_event_name: 'SubagentStop', agent_type: 'skeptic', agent_transcript_path: '/nonexistent.jsonl', cwd: project.root }), hookEnv(project))
    assert.equal(run.status, 0)
    const [row] = fs.readFileSync(project.file('.franken/telemetry/raw.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(row.agent, 'skeptic')
    assert.equal(row.tokens, 'unavailable')
    assert.equal(row.runs, 1)
    assert.equal(row.tokens_in, undefined)
  } finally {
    project.cleanup()
  }
})

test('transcript summary tolerates torn and foreign lines', () => {
  const summary = summarizeTranscript(`not json\n{"type":"assistant"}\n${JSON.stringify(assistant('m1', { input_tokens: 'many', output_tokens: 2 }))}\n{"type":"assistant","message":{"usage":{"input_tok`)
  assert.equal(summary.messages, 1)
  assert.equal(summary.tokens_in, 0)
  assert.equal(summary.tokens_out, 2)
})

// ---------------------------------------------------------------------------------------------------------
// Session-start hook

test('session-start hook prints the tier, the open changes, who they wait for and the actor reminder', () => {
  const project = makeProject({ tier: 'T2', signers: [] })
  try {
    const dev = project.agent('implementer')
    openChange(dev, { title: 'Add the lights schedule', reason: 'The owner wants the lights on at dusk.', scope: ['code/**'] })
    const run = runHook('session-start.mjs', JSON.stringify({ session_id: 's', hook_event_name: 'SessionStart', source: 'startup', cwd: project.root }), hookEnv(project))
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /^frankenrepo: Test project, tier T2 \(.+\), stage build\. Hand edits to governed files: block\./)
    assert.match(run.stdout, /Open changes: 1 \(1 defining\)\./)
    // No human record yet, so the first requirement step is to record what the human asked for.
    assert.match(run.stdout, /Waiting for an agent \(1\):\n {2}CR-0001 Add the lights schedule \[requirements\]: \.\/franken human new --title "<the meeting or message that asked for this>", then \.\/franken human add HR-<id> --text "<their exact words>"/)
    assert.match(run.stdout, /Waiting for a human \(1\).*\n {2}No one can sign yet: \.\/franken signer add/)
    assert.match(run.stdout, /FRANKEN_ACTOR=agent:<your id>.*This session is agent:chief-of-staff/s)
  } finally {
    project.cleanup()
  }
})

test('session-start hook still starts the session when the state cannot be built', () => {
  const project = makeProject()
  try {
    fs.writeFileSync(project.file('qms/taxonomy.json'), 'broken')
    const run = runHook('session-start.mjs', JSON.stringify({ hook_event_name: 'SessionStart', cwd: project.root }), hookEnv(project))
    assert.equal(run.status, 0)
    assert.match(run.stdout, /could not build the status .*Run \.\/franken status/)
    assert.match(run.stdout, /This session is agent:chief-of-staff/)
  } finally {
    project.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------------------
// The guardrails check

function withSettings(mutate) {
  const project = makeProject()
  const settings = JSON.parse(fs.readFileSync(path.join(REPO, '.claude/settings.json'), 'utf8'))
  fs.mkdirSync(project.file('tools/franken'), { recursive: true })
  fs.symlinkSync(HOOKS, project.file('tools/franken/hooks'))
  const changed = mutate(settings) ?? settings
  project.write('.claude/settings.json', typeof changed === 'string' ? changed : JSON.stringify(changed, null, 2))
  return project
}

const codes = (problems) => problems.map((problem) => problem.code)

test('guardrails check passes on the settings this repo ships', () => {
  assert.deepEqual(guardrailProblems(REPO).filter((problem) => problem.where === '.claude/settings.json'), [])
  const project = withSettings(() => {})
  try {
    assert.deepEqual(guardrailProblems(project.root), [])
  } finally {
    project.cleanup()
  }
})

test('guardrails check catches missing or broken settings, unwired or missing hooks, missing denies and broad allows', () => {
  const cases = [
    [(s) => '{ nope', 'guardrails-invalid'],
    [(s) => { delete s.permissions.deny[s.permissions.deny.indexOf(REQUIRED_DENY[3])] ; s.permissions.deny = s.permissions.deny.filter(Boolean) }, 'guardrails-deny-missing'],
    [(s) => { s.hooks.PreToolUse[0].matcher = 'Edit|Write|MultiEdit|NotebookEdit' }, 'guardrails-hook-unwired'],
    [(s) => { delete s.hooks.Stop }, 'guardrails-hook-unwired'],
    [(s) => { s.hooks.SessionStart[0].hooks[0].command = 'node "$CLAUDE_PROJECT_DIR"/tools/franken/hooks/missing.mjs' }, 'guardrails-hook-missing'],
    [(s) => { s.permissions.allow.push('Bash(./franken *)') }, 'guardrails-allow-broad'],
    [(s) => { s.permissions.allow.push('Bash') }, 'guardrails-allow-broad'],
    [(s) => { s.permissions.allow.push('Bash(./franken sign CR-0001)') }, 'guardrails-allow-signing'],
    [(s) => { s.permissions.allow.push('Bash(./franken signer add *)') }, 'guardrails-allow-signing'],
    [(s) => { s.permissions.deny = s.permissions.deny.filter((rule) => !rule.includes('signer key')) }, 'guardrails-deny-missing'],
    [(s) => { s.permissions.deny = s.permissions.deny.filter((rule) => rule !== 'Edit(/qms/signers.json)') }, 'guardrails-deny-missing'],
    [(s) => { s.permissions.allow.push('Edit(/qms/change-control/**)') }, 'guardrails-allow-records'],
    [(s) => { s.permissions.allow.push('Edit(/qms/signers.json)') }, 'guardrails-allow-signers'],
    [(s) => { s.permissions.allow.push('Bash(./franken work *)') }, 'guardrails-allow-writes'],
    [(s) => { s.disableAllHooks = true }, 'guardrails-disabled'],
  ]
  for (const [mutate, code] of cases) {
    const project = withSettings(mutate)
    try {
      assert.ok(codes(guardrailProblems(project.root)).includes(code), `${code} from ${mutate}`)
    } finally {
      project.cleanup()
    }
  }
  const bare = makeProject()
  try {
    assert.deepEqual(guardrailProblems(bare.root), [], 'a folder not set up for Claude Code has nothing to check')
    fs.mkdirSync(bare.file('tools/franken/hooks'), { recursive: true })
    assert.deepEqual(codes(guardrailProblems(bare.root)), ['guardrails-missing'], 'shipping the hooks without settings is an error')
  } finally {
    bare.cleanup()
  }
})
