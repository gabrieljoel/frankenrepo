// Workflow commands: compile workflows/*.json to Claude Code workflow scripts, check they match, list them,
// draft a new definition, and dry-run a compiled script against stub agents.
import fs from 'node:fs'
import { DIRS, at } from '../lib/paths.mjs'
import { fail, writeJson } from '../lib/util.mjs'
import { buildWorkflows, compareWorkflows, dryRun, newWorkflow, readEmbedded, syncProblems } from '../lib/workflows.mjs'

const GROUP = 'Workflows'
const NAME_COLUMN = 26
const STEPS_COLUMN = 10
const STATE_COLUMN = 10
// A dry run passes when the script gets as far as a person, or to the end of a workflow with no human step.
const PASSING_DRY_RUN = ['awaiting-human', 'done']

const problemLines = (problems) => problems.map((problem) => `  ${problem.level === 'error' ? 'ERROR' : 'warn '}  ${problem.where}: ${problem.message}`)
const GOVERNED_NOTE = `${DIRS.workflows}/ and ${DIRS.claudeWorkflows}/ are governed: the edit that led here needs a change record.`

const build = {
  name: 'workflows build',
  group: GROUP,
  summary: 'Compile workflows/*.json to .claude/workflows/*.js',
  usage: './franken workflows build [--dry-run]',
  detail: `Writes one Claude Code workflow script per definition and removes generated scripts whose definition is gone.\nA script in ${DIRS.claudeWorkflows}/ that was not generated is reported and left alone. Nothing is written while a\ndefinition has an error. ${GOVERNED_NOTE}`,
  options: { 'dry-run': { type: 'boolean', help: 'say what would change without writing' } },
  run(ctx, { opts }) {
    const result = buildWorkflows(ctx.root, { dryRun: Boolean(opts.dry_run) })
    if (!result.ok) return { text: ['Nothing was built. Fix these definitions first:', ...problemLines(result.problems)], data: result, exitCode: 1 }
    const verb = opts.dry_run ? 'Would write' : 'Wrote'
    const lines = [
      `${verb} ${result.written.length} workflow script(s); ${result.unchanged.length} already up to date; ${opts.dry_run ? 'would remove' : 'removed'} ${result.removed.length} stale script(s).`,
      ...result.written.map((file) => `  write   ${file}`),
      ...result.removed.map((file) => `  remove  ${file}`),
      ...result.unmanaged.map((file) => `  left    ${file} (not generated from ${DIRS.workflows}/: write it as a definition there)`),
      ...problemLines(result.problems.filter((problem) => problem.code !== 'workflow-unmanaged')),
    ]
    if (result.written.length || result.removed.length) lines.push('', GOVERNED_NOTE)
    return { text: lines, data: result }
  },
}

const check = {
  name: 'workflows check',
  group: GROUP,
  summary: 'Check that .claude/workflows matches workflows/ and that every definition compiles',
  usage: './franken workflows check',
  detail: 'Reports a definition that does not compile, a script that is missing, edited by hand or stale, and a script\nnobody generated. ./franken check runs the same comparison as the workflows-sync check.',
  options: {},
  run(ctx) {
    const problems = syncProblems(ctx.root)
    const inSync = compareWorkflows(ctx.root).filter((entry) => entry.state === 'in-sync').length
    const errors = problems.filter((problem) => problem.level === 'error')
    const text = errors.length ? [`FAILED: ${errors.length} problem(s).`, ...problemLines(problems)] : [`OK: ${inSync} workflow script(s) match their definitions.`, ...problemLines(problems)]
    return { text, data: { ok: !errors.length, problems }, exitCode: errors.length ? 1 : 0 }
  },
}

const list = {
  name: 'workflows list',
  group: GROUP,
  summary: 'The workflows, their steps and whether each is compiled',
  usage: './franken workflows list',
  options: {},
  run(ctx) {
    const entries = compareWorkflows(ctx.root)
    if (!entries.length) return { text: `No workflows yet. Draft one: ./franken workflows new --name <name> --title "<what it does>"`, data: [] }
    const rows = entries.map((entry) => {
      const steps = entry.definition?.steps ?? []
      const kinds = ['task', 'gate', 'review', 'human'].map((kind) => [kind, steps.filter((step) => step.kind === kind).length])
      return { name: entry.name, title: entry.definition?.title ?? '', steps: steps.length, kinds: Object.fromEntries(kinds), state: entry.state, args: (entry.definition?.args ?? []).map((arg) => arg.name) }
    })
    const lines = rows.map((row) => `${row.name.padEnd(NAME_COLUMN)}${`${row.steps} steps`.padEnd(STEPS_COLUMN)}${row.state.padEnd(STATE_COLUMN)}${row.title}`)
    return { text: [...lines, '', 'Run one in Claude Code by its name; ./franken workflows dry-run <name> runs it against stub agents.'], data: rows }
  },
}

const create = {
  name: 'workflows new',
  group: GROUP,
  summary: 'Write a minimal workflow definition to start from',
  usage: './franken workflows new --name <name> --title "<what it does>" [--description "<one sentence>"]',
  detail: `Writes ${DIRS.workflows}/<name>.json with one task and a human step. It validates as written. Fill in the steps\n(or use the workflow builder in the control room), then run ./franken workflows build. ${GOVERNED_NOTE}`,
  options: {
    name: { type: 'string', required: true, help: 'the workflow name, lowercase with dashes' },
    title: { type: 'string', required: true, help: 'what it does, in a few words' },
    description: { type: 'string', help: 'one sentence, shown when the workflow is offered' },
  },
  run(ctx, { opts }) {
    const definition = newWorkflow({ name: opts.name, title: opts.title, description: opts.description })
    const file = `${DIRS.workflows}/${definition.name}.json`
    if (fs.existsSync(at(ctx.root, file))) fail('exists', `${file} already exists. Edit it, or pick another --name.`)
    writeJson(at(ctx.root, file), definition)
    return { text: [`Wrote ${file}. Fill in its steps, then run ./franken workflows build.`, GOVERNED_NOTE], data: { ok: true, file, definition } }
  },
}

const dry = {
  name: 'workflows dry-run',
  group: GROUP,
  summary: 'Run a compiled workflow script against stub agents and show each step',
  usage: './franken workflows dry-run <name> [--args \'{"change":"CR-0001"}\']',
  detail: `Loads ${DIRS.claudeWorkflows}/<name>.js, the file Claude Code runs, and runs it with stand-in agents that\napprove everything. No agent starts and nothing is recorded. It passes when the script reaches its human step.\nIt is not a sandbox: the script runs inside this Node process. So it runs only a script that matches its\ndefinition (./franken workflows check), never one edited by hand or saved there without a definition.`,
  options: { args: { type: 'string', help: 'the workflow arguments, as a JSON object' } },
  async run(ctx, { opts, positionals }) {
    const name = positionals[0]
    if (!name) fail('usage', `Name the workflow. Usage: ${dry.usage}`)
    const file = at(ctx.root, DIRS.claudeWorkflows, `${name}.js`)
    if (!fs.existsSync(file)) fail('missing-file', `${DIRS.claudeWorkflows}/${name}.js does not exist. Run ./franken workflows build first.`)
    refuseUnbuilt(ctx.root, `${DIRS.claudeWorkflows}/${name}.js`)
    let args = {}
    if (opts.args) {
      try {
        args = JSON.parse(opts.args)
      } catch (error) {
        fail('usage', `--args is not valid JSON: ${error.message}`)
      }
    }
    const { result, calls } = await dryRun(fs.readFileSync(file, 'utf8'), { args: fillRequired(file, args) })
    const passed = PASSING_DRY_RUN.includes(result.status)
    const lines = [
      ...calls.map((item) => `  ${String(item.phase ?? '').padEnd(NAME_COLUMN)}${item.label.padEnd(NAME_COLUMN)}${item.kind.padEnd(STATE_COLUMN)}${item.agentType ?? '(gate runner)'}${item.effort ? `, effort ${item.effort}` : ''}`),
      '',
      `${passed ? 'PASSED' : 'FAILED'}: ${result.status}${result.step ? ` at ${result.step}` : ''}${result.command ? `; the person runs ${result.command}` : ''}${result.blockers ? `; ${result.blockers.join('; ')}` : ''}`,
    ]
    return { text: lines, data: { ok: passed, status: result.status, step: result.step ?? null, calls: calls.map(({ prompt, ...rest }) => rest), result: { ...result, outputs: undefined } }, exitCode: passed ? 0 : 1 }
  },
}

// The dry run executes the script's code in this process, so it runs only what the compiler wrote from a
// definition that still compiles to the same bytes. Anything else could be any code at all.
const UNBUILT_REASONS = {
  edited: 'does not match its definition: it was edited by hand or not rebuilt. Run ./franken workflows build',
  invalid: 'comes from a definition that does not compile. Fix it (./franken workflows check names the problems), then run ./franken workflows build',
  stale: 'was generated from a definition that no longer exists. Run ./franken workflows build to remove it',
  unmanaged: `was not generated from ${DIRS.workflows}/. Write it as a definition there and run ./franken workflows build`,
}
function refuseUnbuilt(root, target) {
  const entry = compareWorkflows(root).find((item) => item.target === target)
  const state = entry?.state ?? 'unmanaged'
  if (state !== 'in-sync') fail('not-built', `${target} ${UNBUILT_REASONS[state] ?? UNBUILT_REASONS.unmanaged}. The dry run is not a sandbox, so it only runs a script that matches its definition.`)
}

// A dry run answers every required argument the caller left out with a placeholder, so it reaches the steps.
function fillRequired(file, args) {
  const declared = readEmbedded(fs.readFileSync(file, 'utf8'))?.args ?? []
  return { ...Object.fromEntries(declared.filter((arg) => arg.required).map((arg) => [arg.name, `dry run: ${arg.name}`])), ...args }
}

export default [build, check, list, create, dry]
