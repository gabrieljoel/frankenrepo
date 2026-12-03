---
type: meta
title: "Trace matrix"
created: 2026-12-02
updated: 2026-12-02
status: evergreen
tags:
  - meta
  - qms
  - generated
---

# Trace matrix

Generated from the records by `./franken wiki export`. The next export replaces this page: correct the records, not this page. It shows each requirement, the human statements it traces to, and its evidence.

Navigation: [[index|Wiki index]] · [[meta/qms/change-register|Change register]] · [[meta/qms/signature-log|Signature log]] · [[meta/qms/human-record-index|Human record index]] · [[meta/qms/agent-scorecards|Agent scorecards]]

## Summary

- Requirements: 18, of which 0 complete (passing current evidence on an approved or released change).
- Human statements: 43. Directives nothing addresses: 0.

## Requirements

| Requirement | Change | Status | What must be true | Sources | Clauses | Evidence | Complete |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CR-0001.R1 | CR-0001 | rejected | A change needs a record with a reason before anything else, and work is refused until the change is defined as far as its tier demands (requirements, then risk and plan, then signed requirements at the top tier). | HS-0016 (not attested), HS-0039 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R2 | CR-0001 | rejected | One skeleton serves every kind of project: four tiers, from a sandbox with no approvals to a regulated tier, are defined once in qms/taxonomy.json, and the engine reads its gates from there. | HS-0015 (not attested), HS-0017 (not attested), HS-0020 (not attested), HS-0021 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R3 | CR-0001 | rejected | Every change leaves an append-only record of what was done, why, and how it was verified. A changed, removed or reordered entry is detected, and a mistake found later is recorded against the change together with the change that corrects it. | HS-0018 (not attested), HS-0019 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R4 | CR-0001 | rejected | Only a human signs. A signature names the signer, the role and the meaning, covers the exact files and record it was made on, and goes stale when either changes. Agents are refused. | HS-0023 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R5 | CR-0001 | rejected | What a human said is kept word for word in its own record, marked unattested until the human signs for it. Requirements trace to those statements, and a workflow exists to re-check the repo against them with a newer model. | HS-0028 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R6 | CR-0001 | rejected | A reference library holds clause-level pointers into the standards (standard, locator, title, a paraphrase, a link) with a verification status per clause. Requirements and controls cite clauses by id, and a citation of a clause that is not in the library is rejected. | HS-0024 (not attested), HS-0025 (not attested), HS-0027 (not attested) |  | pass (CR-0001.E10) | no |
| CR-0001.R7 | CR-0001 | rejected | A QMS module, qms/, holds the change control records, the approvals and the written procedures. The procedures describe what the engine actually does, and say which parts are enforced and which rest on people. | HS-0039 (not attested) |  | pass (CR-0001.E11) | no |
| CR-0001.R8 | CR-0001 | rejected | Agents are defined as an organization: departments, directors, specialists and verifiers with reporting lines, in JSON that is the source of truth and compiles to Claude Code agents. Directors hand work to a human for approval. | HS-0008 (not attested), HS-0030 (not attested), HS-0033 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R9 | CR-0001 | rejected | Workflows are defined as steps (who does it, what they are told, what gate follows), with an independent skeptic step and a human step, and compile to runnable Claude Code workflow scripts. One workflow builds a new agent; one turns a finished session into a workflow. | HS-0001 (not attested), HS-0003 (not attested), HS-0004 (not attested), HS-0005 (not attested), HS-0013 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R10 | CR-0001 | rejected | A control room page lets a human check the project at a glance: what waits for them, the gates of each change, the trace from statement to evidence, and the taxonomy. It is visual, self-contained and short on prose. | HS-0022 (not attested), HS-0014 (not attested) |  | pass (CR-0001.E13) | no |
| CR-0001.R11 | CR-0001 | rejected | The control room has a workflow builder where a plus button inserts a step between two others, and a form that drafts a new agent. What they produce is a definition file that still goes through change control. | HS-0026 (not attested), HS-0014 (not attested), HS-0013 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R12 | CR-0001 | rejected | Audit views answer: who signed what, in what role, and how long it waited; which agents had work approved or rejected and how often; which deviations trace to which agent. Reviews by agents and by humans both count as participants. | HS-0029 (not attested), HS-0030 (not attested), HS-0031 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R13 | CR-0001 | rejected | Effort is shown per department and per agent over time, so the path of the project is visible, with a critique of whether the effort is going where the stage of the project needs it. | HS-0032 (not attested), HS-0034 (not attested), HS-0035 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R14 | CR-0001 | rejected | The documentation layer is an LLM wiki in the claude-obsidian format, created with the commands of that tool, and the compliance trace can be exported into it. | HS-0006 (not attested), HS-0007 (not attested), HS-0011 (not attested), HS-0012 (not attested) |  | pass (CR-0001.E14) | no |
| CR-0001.R15 | CR-0001 | rejected | One top-level folder, where Claude starts, holds QMS, wiki, agents, workflows and code as separate folders with their own owners. Basic GitHub rules ship with it: changes arrive by pull request, CI runs the check of the engine, and owners are named per folder. | HS-0010 (not attested), HS-0013 (not attested), HS-0040 (not attested), HS-0043 (not attested) |  | pass (CR-0001.E11) | no |
| CR-0001.R16 | CR-0001 | rejected | The template is replicable: one command makes a new project of a chosen type with clean records, and a demo project can be generated and run from start to finish. | HS-0012 (not attested), HS-0006 (not attested), HS-0036 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R17 | CR-0001 | rejected | Inside Claude Code the rules are enforced as the work happens: records and generated files cannot be edited by hand, governed files cannot be edited without a change that is ready for work, and an agent cannot run the signing commands. | HS-0016 (not attested), HS-0023 (not attested) |  | pass (CR-0001.E16) | no |
| CR-0001.R18 | CR-0001 | rejected | The build follows the choices of the owner (questions asked where the call left a decision open, curated quotes, the full fleet) and is verified before hand-over by tests, the checks of the engine and reviewers who did not write the code, with the results stated plainly. | HS-0037 (not attested), HS-0038 (not attested), HS-0041 (not attested), HS-0042 (not attested) |  | pass (CR-0001.E8) | no |

## Directives nothing addresses

None. Every directive is cited by a change or a requirement.
