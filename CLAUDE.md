# frankenrepo

A repo skeleton for work that agents do and humans sign for. One folder holds a QMS (change control, approvals, procedures), an LLM wiki, an org of agents, workflows and the code. The engine in `tools/franken/` enforces the rules. `./franken help` lists every command; `./franken status` says what needs attention now.

## The rules

1. **Every change to a governed file goes through a change record.** Open one before editing: `./franken open --title "<what>" --reason "<why>" --scope <path>`. Which files are governed is in `qms/project.json` (`governed`). What a change must show before work, before approval and before it closes depends on the tier, defined once in `qms/taxonomy.json` (`tiers`). `./franken status CR-0001` shows what a change still needs and the next command. On a pull request, `./franken check --base` judges the branch by the rules on the base branch: a change to `qms/project.json`, `qms/taxonomy.json` or `qms/signers.json` applies only once it is merged.
2. **Agents never sign.** Approvals, rejections and attestations are made by a human at a terminal (`./franken sign CR-0001`, `./franken human attest HR-0001`). Prepare the record, say it is ready, and stop.
3. **Say who you are.** A `./franken` command that writes runs as `FRANKEN_ACTOR=agent:<your id> FRANKEN_MODEL=<model id>`. Your id is your agent name in `org/agents/`. The session a human is driving is `chief-of-staff`.
4. **The engine writes the records.** Nothing under `qms/change-control/`, `qms/human-record/` or `qms/telemetry/` is edited by hand. Records only grow: a mistake is corrected by a new entry, never by changing an old one. `./franken check --base` protects the change records and the human record; it does not compare telemetry with the base.
5. **Generated files are not edited.** `.claude/agents/` is built from `org/agents/*.json` and `.claude/workflows/` from `workflows/*.json`. Change the JSON, then rebuild with `./franken agents build` or `./franken workflows build`.
6. **Evidence is run, not claimed.** `./franken evidence run CR-0001 --covers R1 -- <command>` runs the command and keeps its output and exit code. Evidence, reviews and signatures describe the files as they were at that moment. From T1 (`manifest_binding` in `qms/taxonomy.json`), editing a file in scope afterwards puts them out of date. At T0 nothing is bound to file content.
7. **Scope narrowly.** A change names the files it touches. Two open changes that share a broad scope such as `code/**` put each other's evidence out of date.
8. **Review is independent.** Whoever recorded work on a change cannot review it. A rejection carries at least one finding: what is wrong and how you know. A rejection stands until the same reviewer records a later approve or reject in the same lens (no lens is its own lens). A standing rejection blocks approval at every tier, including tiers where a review is not required. Cancelling the change does not clear it: every change over the same files that is open at the cancel or opened later inherits it until that reviewer records a verdict in that lens on that change after the cancel (an approve clears it, a reject stands as that change's own). Changes opened later stop inheriting it only after such an approve on a change whose scope covered the whole cancelled scope at the time (SOP-001).
9. **What a human said goes in the human record, word for word.** `./franken human add HR-0001 --text "<their exact words>"` records it as not attested; a registered signer attests it at a terminal (the engine does not check that the signer is the person who said it, so the speaker should be the one who attests). Requirements cite those statements (`--source HS-0001`), so the repo can be checked again later against what was actually said.
10. **The wiki is written through claude-obsidian.** Use its skills and transactions for anything under `wiki/`, never a plain file edit. The vault root is the repo root.

## Which file owns what

A rule or a fact lives in one file. Other files point to it and do not restate it.

| File | Owns |
|---|---|
| `CLAUDE.md` | How to work here: the rules above and this table |
| `README.md` | What frankenrepo is, the layout, the quick start, making a new project from it |
| `qms/README.md` | The map of the QMS: how a change moves and where each kind of record lives |
| `qms/taxonomy.json` | Project types, the classification questions, the four tiers with their gates, the stages. The engine reads it |
| `qms/project.json` | This project's type, tier, stage and governed paths |
| `qms/signers.json` | Who may sign and in which roles |
| `qms/controls.json` | The control catalogue: what each tier requires, the clause it answers, and what enforces it |
| `qms/references/*.json` | Clause-level pointers into standards, each with a verification status |
| `qms/procedures/SOP-*.md` | The written procedures, one subject each |
| `qms/change-control/` | Change records and their evidence (written by the engine) |
| `qms/human-record/` | What humans said (written by the engine) |
| `qms/telemetry/` | Agent effort per day (written by the engine) |
| `org/departments.json`, `org/agents/*.json` | The org: departments, agents, their instructions |
| `workflows/*.json` | Workflow definitions |
| `wiki/` | The LLM wiki |
| `code/` | The product code |
| `tools/franken/` | The engine: `lib/` (the rules), `commands/` (the CLI), `checks/` (extra checks for `./franken check`), `hooks/` (Claude Code hooks), `ui/` (the control room), `test/` |
| `.claude/settings.json` | Hooks and permissions for Claude Code sessions in this repo |
| `.github/` | Pull request rules, CI and owners |

## Working on the engine

- **No dependencies.** The engine runs on a bare Node 20 or later. ES modules, `.mjs`.
- **A new command is a new file** in `tools/franken/commands/` that default-exports `{ name, group, summary, usage, options, run }`. A new check for `./franken check` is a new file in `tools/franken/checks/` that default-exports `{ name, kind, run }`: `kind` is `'engine'` when it compares the tree with its own engine (skipped when the tree carries a different engine, as in CI under the base branch's engine) or `'data'` when it checks data rules (always run). Nothing else has to change.
- **The shapes are owned by the engine.** Event shapes are in `lib/events.mjs`; config shapes are in `lib/config.mjs`; the rules for a workflow step and for an agent are in `lib/workflow-edit.mjs` and `lib/agent-edit.mjs`, which the control room loads unchanged in the browser.
- **Tests** live in `tools/franken/test/` and run with `npm test` (Node's own test runner). `helpers.mjs` makes a throwaway project; `scenario.mjs` builds a small simulated company whose state is kept as `fixtures/state.sample.json`.
- **`./franken check` must pass before work is handed over.** It verifies every record, checks that each changed governed file is covered by a change, and fails on any `./franken` command or option written anywhere in the repo that does not exist.
- **No magic numbers.** Name the constant and say where the value comes from.
- **An error says what to do next.** "CR-0001 is not ready to record work" is followed by the list of what is missing.
- **Plain words.** Short sentences, no filler, no em dashes in prose. Say what the thing does.
