---
id: SOP-006
title: Agent management
version: 0.1.0
status: draft
owner_role: owner
applies_to: [T0, T1, T2, T3]
---

# SOP-006 Agent management

## Purpose

Treat each agent like a role in an organization: defined in writing, qualified before it works, put into service
by a change record, measured, improved when its work is rejected, and taken out of service on the record.

## Applies to

Every agent in `org/agents/*.json` and the Claude Code subagents built from them in `.claude/agents/`. The
JSON is the source of truth; the built files are never edited (CLAUDE.md, rule 5). Both folders are governed.

## Roles

| Role | Who | Does |
|---|---|---|
| Agent owner | the director of the agent's department (`reports_to`) | Proposes, refines, suspends and retires the agent |
| Chief of staff | `chief-of-staff`: the session a human drives, which gets this definition from the session-start hook; a workflow may also start it as a subagent for one step, and then it cannot start another agent | Routes work, runs the `agent-build` and `agent-performance-review` workflows |
| Verifier | `skeptic` | Walks each qualification scenario through the generated file and reviews the change |
| Owner | a human signer | Approves activation and every refinement |

## Life cycle

`draft` → `active` → (`suspended` → `active`) → `retired`. The status lives in the agent's JSON; only `active`
agents are built into `.claude/agents/`.

## Procedure

1. **Define.** Open a change of kind `agent`:
   `./franken open --kind agent --title "Add agent <id>" --reason "<the need>" --scope "org/agents/<id>.json" --scope ".claude/agents/<id>.md"`.
   Write the draft:
   `./franken agents new --id <id> --name "<name>" --department <dept> --role specialist --reports-to <director id>`.
   The draft is valid as written and has status `draft`, version `0.1.0`. Fill in the mission, responsibilities,
   inputs, outputs, tools and instructions. Verifiers get no Edit, Write, MultiEdit or NotebookEdit tool, and no
   Agent or Task tool, which would let them hand an edit to another agent. No agent gets `*`; the engine refuses
   these, and any tool name Claude Code does not have (`Task` is accepted as the older name of `Agent`).
   The `agent-build` workflow walks these steps.
2. **Qualify.** Write two or three `qualification` scenarios in the JSON: a task and what a good result looks like.
   Include one where the right answer is to stop and ask. A verifier (the `skeptic` in the `agent-build` workflow)
   walks each scenario through the generated `.claude/agents/<id>.md`: what would an agent that follows these
   instructions, and nothing else, do? A verifier runs as a subagent and cannot start the new agent, so this is a
   reading, not a run, and the note says so:
   `./franken evidence note CR-0042 --text "<scenario, what the instructions lead to, verdict; a walk-through>" --result pass --covers R1`.
   A human who wants to see the agent act starts it in their own Claude Code session after the build and records
   what it did the same way. Where a scenario can be run as a command, run it with `./franken evidence run` instead.
   From T2 every requirement needs a passing run: give each requirement an acceptance criterion a command proves
   (`./franken agents check`, `./franken verify`, or a field check of the JSON), for example
   `./franken evidence run CR-0042 --covers R1 -- ./franken agents check`. The verifier's walk-through is recorded as
   a note that adds to that run, never replaces it, and the scenario itself is judged in the review.
3. **Activate by change record.** Set `status` to `active` and `version` to `1.0.0`, then build and check:
   `./franken agents build`, then `./franken agents check`. Record the work, get the review, and a human signs
   (SOP-001, SOP-003). The agent is in service once the change is approved and merged.
4. **Monitor.** Every event an agent writes records its id, its model and its version. The control room
   (`./franken dashboard`) shows a scorecard per agent and per version: first-pass yield, rejections, deviations
   attributed to it, reviews it gave. `./franken agents list` shows the roster.
5. **Refine after rejections.** When an agent's work is rejected or a deviation is attributed to it (SOP-004),
   its owner opens a change of kind `agent` for that one file, edits the instructions or scenarios, and bumps the
   version: patch for wording, minor for new behavior, major for a new job. Re-run the qualification scenarios
   as evidence, rebuild with `./franken agents build`, and get the change approved. The scorecard then compares
   the old and new versions. The `agent-performance-review` workflow finds the candidates.
6. **Suspend.** If an agent must stop now (repeated deviations, a model problem), set `status` to `suspended` in a
   change of kind `agent` and run `./franken agents build`, which removes its built file so Claude Code can no
   longer start it. Reactivate by the same route with new qualification evidence.
7. **Retire.** Set `status` to `retired` and rebuild. Keep the JSON: past records name the agent, and
   `./franken verify` warns about records written by an agent that is not in `org/agents/`.

## Records

| Step | Leaves behind |
|---|---|
| 1 | The change record; `org/agents/<id>.json` at status `draft` |
| 2 | Evidence items with the scenario outcomes |
| 3 | The JSON at `active`, the built `.claude/agents/<id>.md`, the approval signature |
| 4 | The actor block (id, model, agent version) in every event the agent writes; telemetry under `qms/telemetry/` |
| 5, 6, 7 | A change record per refinement, suspension or retirement, and the new version of the JSON in git |

## Enforced by the engine / Relies on people

| Enforced by the engine | Relies on people |
|---|---|
| Every agent JSON is validated: shape, department, manager, no self-reporting, specialists report to someone | Writing instructions that are specific and testable |
| A verifier holding Edit, Write, MultiEdit, NotebookEdit, Agent or Task is an error, and so is `*` or an unknown tool name | Walking the scenarios honestly, and a human running the agent when a reading is not enough |
| `./franken check` fails when `.claude/agents/` does not match the JSON (the agents sync check) | Bumping the version on every refinement |
| Only `active` agents are built | Reading the scorecards and acting on them |
| Each event records the agent id, model and version it ran under | Agents setting `FRANKEN_ACTOR` to their own id |
| Edits to `org/` need a covering change (check, and the edit guard at T2 and T3) | Suspending quickly when an agent misbehaves |

## Limits

- Qualification is judged by people. The engine stores the scenarios and the evidence; it does not run an agent
  against them. The verifier's walk-through reads the instructions; it does not watch the agent act.
- The version in an event comes from the JSON at the time of writing, read from `FRANKEN_ACTOR`. An agent that
  claims another id gets that agent's version.
- Suspension removes the built subagent file. A session can still run commands with any `FRANKEN_ACTOR`; the guard
  hook checks that a subagent names itself, not that it is active.
- Scorecards count recorded events. Work done without a record does not show.
