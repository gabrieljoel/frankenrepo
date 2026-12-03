# The QMS

This folder holds the quality system: how a change is controlled, who signs, the written procedures, and the
records the engine writes. The engine in `tools/franken/` enforces the gates; the procedures say how people and
agents work with it and which parts rest on people.

## How a change moves

Each box is a gate. Which gates a change must pass depends on its tier; `qms/taxonomy.json` (`tiers`) is the only
place that says so. Work is refused until the gates before it are done, and an approval is refused until every
gate before approval is done. Two signatures come earlier: a requirements approval (T3) needs only the
requirements, and a rejection is accepted as soon as work is recorded. A reviewer's rejection blocks approval at
every tier until the same reviewer records a later approve or reject in the same lens (SOP-001, step 9).

```mermaid
flowchart LR
  A["Change record<br/>./franken open"] --> B["Requirements<br/>./franken req add"]
  B --> C["Requirements approval<br/>T3, human signs"]
  C --> D["Risk assessment<br/>./franken risk"]
  D --> E["Plan with rollback<br/>./franken plan"]
  E --> F["Implementation<br/>./franken work"]
  F --> G["Evidence<br/>./franken evidence run"]
  G --> H["Independent review<br/>./franken review"]
  H --> I["Human approval<br/>./franken sign"]
  I --> J["Closed<br/>./franken close"]
  H -- "rejected" --> F
  I -- "rejected" --> F
  F -. "a file in scope changes" .-> G
  J -. "found wrong later" .-> K["Deviation and corrective change<br/>./franken deviation"]
```

From T1, evidence, reviews and signatures record a hash of the files in scope. Edit one of those files and they
go out of date, so the change goes back to evidence. At T0 nothing is bound to file content. A signature also
goes out of date when certain entries are added to the record after it; the trust model of SOP-003 lists them.

This table is a summary of `qms/taxonomy.json` (`tiers`). If the two disagree, the file is right.

| Tier | Gates it adds over the one before |
|---|---|
| T0 Sandbox | A record and one piece of evidence |
| T1 Standard | Requirements with acceptance, evidence for each, an owner's approval |
| T2 Controlled | Traced requirements, risk, plan with rollback, a passing run by the engine for every requirement, an independent review |
| T3 Regulated | Cited statements attested, signed requirements, FMEA-style risk, two SSH signers who are not authors |

## Where each kind of record lives

| Record | Where | Written by | Procedure |
|---|---|---|---|
| Change records | `qms/change-control/CR-NNNN.jsonl` | the engine | SOP-001 |
| Evidence logs and files | `qms/change-control/evidence/CR-NNNN/` | the engine | SOP-001, SOP-002 |
| Signatures and approvals | inside each change record | the engine, from a human at a terminal | SOP-003 |
| Deviations | inside the change that was wrong | the engine | SOP-004 |
| Risk assessments and plans | inside each change record | the engine | SOP-005 |
| What humans said | `qms/human-record/HR-NNNN.jsonl` | the engine | SOP-009 |
| Agent effort | `qms/telemetry/usage-YYYY-MM.jsonl` | the engine (rollup of local hook rows) | SOP-002, SOP-006 |
| Who may sign | `qms/signers.json` | a person at a terminal (`./franken signer add`), by a change; never an agent | SOP-003 |
| Tiers, types, stages | `qms/taxonomy.json` | people, by a change | SOP-008 |
| This project's tier and governed paths | `qms/project.json` | people, by a change | SOP-008 |
| Control catalogue | `qms/controls.json` | people, by a change | SOP-007 |
| Reference library | `qms/references/*.json` | people, by a change | SOP-007 |
| Agent definitions | `org/agents/*.json` | people, by a change | SOP-006 |
| The control room | `qms/dashboard/` (not committed) | `./franken dashboard` | |

Nothing under `qms/change-control/`, `qms/human-record/` or `qms/telemetry/` is edited by hand.

## How to submit a change

1. `./franken open --title "<what>" --reason "<why>" --scope "<the files it touches>"`
2. `./franken status CR-NNNN` says what the change still needs and the next command. Follow it.
3. Do the work inside the scope and record it with `./franken work`.
4. Prove it with `./franken evidence run CR-NNNN --covers R1 -- <command>`.
5. Ask someone who did no work on it to review.
6. A human signs with `./franken sign CR-NNNN`. Agents stop before this step.
7. Open a pull request that names the change. CI runs `./franken check` and the branch rules require it.
8. `./franken close CR-NNNN` once it is approved.

The full procedure, with every option, is SOP-001.

## The procedures

| Id | Subject |
|---|---|
| [SOP-001](procedures/SOP-001-change-control.md) | Change control |
| [SOP-002](procedures/SOP-002-records-and-data-integrity.md) | Records and data integrity |
| [SOP-003](procedures/SOP-003-signatures-and-approvals.md) | Signatures and approvals, and the trust model |
| [SOP-004](procedures/SOP-004-deviations-and-corrective-action.md) | Deviations and corrective action |
| [SOP-005](procedures/SOP-005-risk-management.md) | Risk management |
| [SOP-006](procedures/SOP-006-agent-management.md) | Agent management |
| [SOP-007](procedures/SOP-007-reference-library-and-periodic-review.md) | Reference library and periodic review |
| [SOP-008](procedures/SOP-008-project-classification.md) | Project classification |
| [SOP-009](procedures/SOP-009-human-record.md) | Human record |

## Checking the system

- `./franken verify` checks every record's hash chain and every config file. It does not see lines cut from the
  end of a record (SOP-002).
- `./franken check` adds git: every changed governed file is covered by a change, and with `--base` no recorded
  history was rewritten or cut short, no close event is forged, and no change id collides with the base's. It also
  runs the extension checks in `tools/franken/checks/` (agents and workflows in sync, the commands the docs name,
  the guardrails, the reference library's verification marks). When a pull request edits the engine, the CI gate's
  base engine still runs the data checks (references, guardrails) and leaves the others to the `tests` workflow (SOP-003).
- `./franken dashboard --open` shows the whole picture for a person who must sign.
- Inside Claude Code the guard hook is a backstop that reads commands as text: it catches the common
  spellings, not all. The gate that cannot be talked around is `./franken check` in CI (run from the base branch;
  coverage and append-only history against it) and the human signature.

What the engine cannot prove, such as who typed a typed signature, is written in the Limits of each procedure.
