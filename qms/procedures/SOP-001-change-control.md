---
id: SOP-001
title: Change control
version: 0.1.0
status: draft
owner_role: owner
applies_to: [T0, T1, T2, T3]
---

# SOP-001 Change control

## Purpose

Every change to a governed file is raised, defined, done, verified, reviewed and approved in a change record,
in that order, so anyone can later see what changed, why, and how it was checked.

## Applies to

Every file listed under `governed` in `qms/project.json`, at every tier. Records under `qms/change-control/`,
`qms/human-record/` and `qms/telemetry/` are not edited by hand at all (SOP-002).

## Roles

| Role | Who | Does |
|---|---|---|
| Requester | a human, or an agent on a human's behalf | Raises the change and says why |
| Author | agents such as `requirements-analyst`, `implementer`, `test-engineer` | Defines the change, does the work, runs the evidence |
| Risk analyst | `risk-analyst` | Records the risk assessment (SOP-005) |
| Reviewer | anyone who recorded no work on the change, usually a verifier such as `skeptic`; the engine does not check the org role | Reviews and approves or rejects |
| Signer | a human in `qms/signers.json` with the role the tier names | Signs (SOP-003) |

Agents run every command below as `FRANKEN_ACTOR=agent:<id> FRANKEN_MODEL=<model id>`. The examples use
`CR-0042` for the change and `HS-0031` for a human statement.

## Procedure

1. **Raise.** Open the record before any edit, with a reason and the narrowest scope that will do: a path from the
   repo root, names joined by one `/`, each may hold `*` or `?` or be `**` alone (any depth); anything else is refused.
   `./franken open --title "<what>" --reason "<why>" --kind code --scope "code/lights/**" --source HS-0031`. Use
   `--tier T3` for more rigor than the default (never less), and `--corrects CR-0007` to fix an earlier one (SOP-004).
2. **Check what it needs.** `./franken status CR-0042` lists every gate, what is missing, and the next command.
3. **Define the requirements.** One per thing that must be true, each with how it will be verified, traced to what a
   human said or to a reference clause, and retired, never deleted, when it no longer applies:
   `./franken req add CR-0042 --text "<what must be true>" --acceptance "<how we will know>" --source HS-0031`, and
   `./franken req retire CR-0042 --id R2 --reason "<why>"`.
4. **Approve the requirements (T3).** A human signs them before any work:
   `./franken sign CR-0042 --meaning requirements-approval --key ~/.ssh/id_ed25519` (SOP-003).
5. **Assess the risk and plan (T2, T3).** At T3 every item also needs `detectability=<1-5>` (SOP-005).
   `./franken risk CR-0042 --item "hazard=<what>; severity=3; probability=2; mitigation=<what we do>"` (SOP-005), then
   `./franken plan CR-0042 --summary "<approach>" --step "<step>" --rollback "<how to undo>"`.
6. **Confirm it is ready for work.** `./franken gate CR-0042 --require ready-for-work` exits 0 when it is.
7. **Do the work and record it.** Edit only files in scope, then
   `./franken work CR-0042 --summary "<what was done>" --files code/lights/porch.mjs`. If the work needs a file outside
   the scope, widen it first: `./franken scope CR-0042 --add "config/sunset.json" --reason "<why>"`. A human at a
   terminal records work under their signer id (matched by git email or SSH key); a declared `--actor human:<id>`
   naming another signer is refused. At T3 (`distinct_from_author`) human work under an id no signer holds is refused.
8. **Verify.** Let the engine run the check so the result is not just claimed:
   `./franken evidence run CR-0042 --covers R1 -- npm run test:code`. Quote a command that holds shell characters:
   `./franken evidence run CR-0042 --covers R1 -- "node -e 'process.exit(0)'"`. A screenshot or report:
   `./franken evidence attach CR-0042 --file shot.png --result pass --covers R1`. An inspection in words:
   `./franken evidence note CR-0042 --text "<what was checked and seen>" --result pass --covers R1`. At T2 and T3 every
   requirement needs a passing run that covers it; a file or a note may add to it, never replace it, and only a later
   passing run (same requirements or same command) clears a failed run.
9. **Review.** Someone who recorded no work on the change reviews it through a lens:
   `./franken review CR-0042 --verdict approve --lens correctness --reasoning "<what was checked and what it showed>"`,
   or rejects with at least one finding:
   `--verdict reject --finding "severity=major; claim=<what is wrong>; proof=<how you know>"`. After a rejection the
   author reworks (step 7), re-runs evidence (step 8) and sends the change back to the same reviewer in the same lens. A
   verdict belongs to its reviewer and its lens (no lens is its own lens): the rejection stands until that reviewer
   records a later approve or reject in that lens. New work, an edit, a comment, another reviewer, or the same reviewer
   in another lens does not clear it. A standing rejection blocks approval at every tier, even where the tier requires
   no review. An agent reviews under a role its `org/agents` definition allows (a verifier as `skeptic`); any other is
   refused. Where the tier requires a review, an approval counts only once the evidence is complete and passing, and
   only from a reviewer who said who they are (`FRANKEN_ACTOR`); a failure recorded after it shows in the review gate.
10. **Hand over for signature.** `./franken gate CR-0042 --require ready-for-approval` exits 0 when only the signature
    is missing. The agent says the change is ready and stops. A human runs `./franken sign CR-0042`. After a human
    rejection, only evidence and reviews recorded after the first work entry that follows it count (SOP-003, step 6). At
    T3 no one who recorded work on the change may sign its approval, whichever id or `--as` name they use.
11. **Close.** `./franken close CR-0042 --note "<release note>"` once every gate is done. Cancel a change that will not
    go ahead: `./franken cancel CR-0042 --reason "<why>"`. A standing rejection, its own or carried, survives that:
    every change that could share a path, open at the cancel or opened later, carries it until that reviewer's verdict
    in that lens on it after the cancel (approve clears it, reject stands). Later changes stop carrying it after such an
    approve on a carrier then covering the cancelled scope, as file and folder (`code/*` does not cover `code/a`).
12. **Before merging.** `./franken check` locally; CI runs
    `./franken check --base origin/main --require approved --no-working` on the pull request. If it says the base holds
    another record under this change's id, renumber it (SOP-002, step 6). Renumber trusts remote-tracking branches: one
    made by hand (`git update-ref`) passes, but it can only drop signatures, never make an unapproved change pass.

Anything worth saying that has no command of its own goes in a note: `./franken note CR-0042 --text "<note>"`.

## Tier differences

Source: `tiers` in `qms/taxonomy.json`. If this table and that file disagree, the file is right.

| Gate | T0 | T1 | T2 | T3 |
|---|---|---|---|---|
| Requirements with acceptance | no | yes | yes, traced | yes, traced; cited statements attested |
| Requirements signed before work | no | no | no | yes, owner |
| Risk assessment | no | no | simple | FMEA-style |
| Plan with rollback | no | no | yes | yes |
| Evidence | 1 item | covers every requirement | every requirement covered by a passing run executed by the engine; notes and files may add to it | same as T2 |
| Independent review | no | no | 1 approval | 1 approval |
| Human approval | no | owner | owner | owner and quality, two people, neither an author, SSH |
| Edit guard in Claude Code | off | warn | block | block |

## Records

| Step | Leaves behind |
|---|---|
| 1 | `cr.opened` event in `qms/change-control/CR-0042.jsonl` |
| 3, 5, 7 | `requirement.added`, `requirement.retired`, `risk.assessed`, `plan.recorded`, `scope.changed`, `work.recorded` events |
| 8 | `evidence.added` with the manifest of the files in scope (those git tracks or would track; outside a git repository, every file on disk); the log or file under `qms/change-control/evidence/CR-0042/` |
| 9 | `review.recorded` with the manifest it reviewed and its findings |
| 4, 10 | `signature` events (SOP-003) |
| 11 | `cr.closed` with the outcome, the final manifest, the hash of each file in scope and the git commit |

## Enforced by the engine / Relies on people

| Enforced by the engine | Relies on people |
|---|---|
| Work is refused until the gates before work are done for the tier | Choosing a scope that is narrow and honest |
| Work on a file outside the scope is refused | Recording every file actually touched with `--files` |
| From T1, evidence and reviews describe the files in scope by hash and go stale when one changes; at T0 nothing is bound to file content (`manifest_binding`) | Picking evidence that really proves the requirement |
| A run is executed by the engine, which keeps its output and exit code; at T2 and T3 each requirement needs a passing run, and a note never clears a failed run | Writing acceptance criteria that can fail |
| An author cannot review; a rejection needs a finding and stands, at every tier, until the same reviewer records a later approve or reject in the same lens | Reviewers who actually re-run and read |
| An approval is refused until every earlier gate is done; a requirements approval needs only the requirements, and a rejection needs only recorded work | Opening the change before the edit, not after |
| `./franken check` fails on a changed governed file no open change covers (a warning at T0) | Running `./franken check` before a hand-over |
| A closed record accepts only deviations and notes. A change opened below the project's tier (the tier on the base it merges into) covers nothing, in `check` and `check --base`; local `check` warns about each one (SOP-008) | |

## Limits

- The order of gates is enforced on the record, not on the files: someone can edit a governed file with no change open.
  `./franken check` catches it afterwards. The Claude Code edit guard blocks it during a session at T2 and T3, but it is
  a backstop that reads commands as text: it catches the common spellings, not all. The gate that cannot be talked
  around is `./franken check` in CI (coverage and append-only history against the base branch) and the human signature.
- `--files` on `work` is what the author says: the manifest proves what the files in scope looked like when evidence
  ran, not who edited them. An acceptance criterion is free text; the engine checks that it exists, not that it is good.
- A rejection is carried only once its change is cancelled (step 11): one on a change left open blocks no other open
  change over its files, and a covering approve later replaced by the same reviewer's reject still stops the carrying.
