---
id: SOP-008
title: Project classification
version: 0.1.0
status: draft
owner_role: owner
applies_to: [T0, T1, T2, T3]
---

# SOP-008 Project classification

## Purpose

Decide how much rigor a project needs, from what it is and what could go wrong, and write that decision down
once so every change, agent and gate reads the same answer.

## Applies to

Every project made from this template, from home automation to a GxP computerized system. The questions, the
project types and the tiers are defined in `qms/taxonomy.json`; this project's answers are in
`qms/project.json`.

## Roles

| Role | Who | Does |
|---|---|---|
| Owner | the human accountable for the project | Answers the questions and signs the classification |
| Quality director | `quality-director` | Prepares the classification and challenges answers that look too low |
| Chief of staff | `chief-of-staff` | Sets the stage and reads the allocation critique against it |

## Procedure

1. **Pick the type and answer the questions.** See them with their tiers:
   `./franken classify --type <type>`. The four questions are the outside rules, the most sensitive data, the
   worst credible outcome of a wrong change, and how much agents may do unattended. Change a default answer with
   `--answer`, for example `./franken classify --type home-automation --answer data=personal`.
2. **Read the tier.** The required tier is the highest of the type's own tier and every answer's floor. The output
   says which answer set it.
3. **Make a new project.** A new project starts from the template with its classification already written:
   `./franken init <dir> --name <name> --type <type> --answer data=personal --tier T2 --owner-from-git`.
   `--owner-from-git` registers the person running it as the owner who signs, so a human runs it at an interactive
   terminal; it refuses a process that declares an agent actor. At T3 add `--ssh-key ~/.ssh/id_ed25519.pub`.
   With `--commit`, init refuses the baseline commit while the signers cannot meet the tier's approval (SOP-003,
   step 1). Then follow the next steps it prints.
4. **Or classify an existing one.** Open a change of kind `governance` scoped to `qms/project.json`, then
   `./franken classify --type <type> --answer regime=iso-9001 --write`. A tier above the requirement is allowed
   with `--tier T3`; one below is refused. Changing the type or the answers can lower the tier; `classify --write`
   warns when it does. Like every change to `qms/project.json`, the new tier applies only once it is merged:
   until then `./franken check --base` judges the branch by the base's tier, and local `./franken check` and
   `./franken status` by the tier committed on the default branch. A change keeps the tier it was opened at, so the
   governance change that raises the tier is judged at the old tier and is never stranded by its own raise.
5. **Set the stage.** `stage` in `qms/project.json` is `build`, `launch` or `grow`. The control room compares effort
   per department with what that stage expects (`stages` in `qms/taxonomy.json`). Change it by a governance change
   when the project moves on.
6. **Review the classification** when the project's data, users, outside rules or agent autonomy change, and at
   every periodic review (SOP-007).

## The baseline a new project inherits

`./franken init` copies the engine, the taxonomy, the controls, the reference library, these procedures and
`qms/README.md`, the agent org, the workflows, the Claude Code settings and hooks, the GitHub rules and a sample
`code/` folder. It writes a fresh `qms/project.json` (type, classification, tier, stage `build`, the default
governed list) and empty record folders. No record of the template comes along. The baseline is version-stamped
in `template` inside `qms/project.json`.

## Tailoring

| You may | How | Guard |
|---|---|---|
| Raise the whole project's tier | `--tier` on `classify` or `init` | Never below the required tier: refused, and verify reports it. Once the raise is merged, open changes below the new tier cover nothing |
| Raise one change's tier | `./franken open --tier T3 ...` | A change can ask for more rigor, never less |
| Add or remove governed paths | Edit `governed` in `qms/project.json` by a governance change | Removing a path takes it out of change control: say why in the change |
| Add agents, workflows or procedures | SOP-006, a `workflow` change, or a `docs` change | The sync checks and docs check |
| Change a tier's gates or add a project type | Edit `qms/taxonomy.json` by a governance change | It changes every project made afterwards; T3 needs the quality signature |

## Tier summary

Source: `tiers` in `qms/taxonomy.json`.

| Tier | Name | Example |
|---|---|---|
| T0 | Sandbox | Running the lights at home |
| T1 | Standard | A personal site and its posts |
| T2 | Controlled | A product for clients, or an AI system in scope for an AI management standard |
| T3 | Regulated | A batch record review assistant at a GMP site |

## Records

| Step | Leaves behind |
|---|---|
| 3 | A new project with `qms/project.json` and, with `--commit`, a baseline git commit |
| 4, 5 | The new `qms/project.json` under a governance change |

## Enforced by the engine / Relies on people

| Enforced by the engine | Relies on people |
|---|---|
| The tier comes from the taxonomy; a tier below the requirement is refused by `classify` and by verify | Answering the questions truthfully |
| A change cannot ask for a lower tier than the project, and a change below the project's tier (the tier on the base it merges into) covers nothing (`check`, `check --base`); local `check` warns about each one and `status` lists it under Needs attention | Re-classifying when the project changes |
| `qms/project.json` and `qms/taxonomy.json` are governed files | Keeping the governed list complete |
| The gates of each tier are read from the taxonomy, not from code | Choosing a stage that matches reality |

## Limits

- The engine trusts the answers. A GxP project classified as home automation gets home automation rigor.
- A project has one tier. A change keeps the tier it was opened at, and a change below the project's tier
  covers nothing. The project's tier is the one on the base the change will merge into: `./franken check --base`
  reads it from the base; local `./franken check` and `./franken status` read it from the default branch's
  committed `qms/project.json` when there is one, else from HEAD, never from uncommitted edits. The default branch
  is the first of origin/HEAD, origin/main, origin/master, main, master and the branch `git config
  init.defaultBranch` names that exists. So a raise counts only once it is merged, and the change that raises it
  is not stranded. After the raise reaches the base, local
  `./franken check` warns about every open change below the new tier, whether or not it covers a changed file, and
  `./franken status` lists each under Needs attention; `./franken status CR-0042` on one names the next step: cancel
  it and open a new change at the project's tier.
- Tailoring the taxonomy in one project does not reach projects already made from the template.
