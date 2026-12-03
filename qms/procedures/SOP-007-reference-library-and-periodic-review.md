---
id: SOP-007
title: Reference library and periodic review
version: 0.1.0
status: draft
owner_role: quality
applies_to: [T0, T1, T2, T3]
---

# SOP-007 Reference library and periodic review

## Purpose

Keep a library of pointers into the standards the project answers to, with an honest status for each, and
re-check the whole repository against what humans asked for and what the standards say whenever something
important changes: a new model, a new edition, or simply time.

## Applies to

The reference library in `qms/references/`, the control catalogue in `qms/controls.json`, and every requirement
that cites a clause. At T0 and T1 the library may be small; the periodic review still applies.

## Roles

| Role | Who | Does |
|---|---|---|
| Reference librarian | `reference-librarian`, reporting to `quality-director` | Adds and web-checks clauses |
| Readers | specialists started by the `reverify` workflow | Re-read requirement clusters against their sources |
| Verifiers | `skeptic`, `fact-checker` | Try to refute each finding |
| Quality | `quality-director`, then the human with the quality role or the owner | Gathers the management review inputs; marks clauses human-verified |
| Owner | the human with the owner role | Signs the review's findings and decides what follows |

## The library

One JSON file per standard. Each clause is a pointer: the standard, the locator (for example a section or an
annex paragraph), its title, a summary in our own words, and a link to the official page. No copyrighted text
is copied. Each clause has one of three verification statuses:

| Status | Meaning |
|---|---|
| `unverified` | Nobody has checked the locator and title against a source; the reason is recorded |
| `web-checked` | An agent checked it against a public source; the method, agent, model, date and URL are recorded |
| `human-verified` | A human at a terminal checked it and said against what |

## Procedure

1. **Add a clause** in a change of kind `docs` scoped to the standard's file
   (`./franken open --kind docs --title "<clause>" --reason "<why we need it>" --scope "qms/references/<id>.json"`).
   Requirements cite it with `./franken req add CR-0042 --text "<...>" --acceptance "<...>" --ref <standard-id>:<locator>`.
2. **Check it on the web.** The librarian compares locator and title with an official or reputable source and
   records the result as `web-checked`, or leaves it `unverified` with the reason. Agents never set
   `human-verified`.
3. **Verify as a human.** A person with the source in front of them runs
   `./franken refs verify <clause-id> --source "<what it was checked against>"`.
4. **See where the library stands.** `./franken refs check` reports clauses by status and library problems;
   `./franken refs list --unverified` lists what no human has checked.
5. **Trigger a periodic review** when any of these happens, and record the trigger in the change reason:
   - a new model is used for agent work in this repository;
   - a new edition or revision of a cited standard is published;
   - the project changes tier, type or stage (SOP-008);
   - a set interval passes. The owner picks it; once a year is a sensible floor at T2 and T3.
6. **Run the review.** Run the `reverify` workflow with the model id as its `model` argument. It reads the human
   record, the requirements and their sources, and the reference library, with one reader per cluster of
   requirements and two skeptics on each finding. Its record step opens the decision change itself
   (`./franken open --kind decision --title "Re-verification with <model>" ...`), so do not open one beforehand.
   Record the trigger on it: `./franken note CR-0042 --text "Trigger: <what started this review>"`.
7. **Findings become requirements.** Each finding the skeptics upheld is a requirement on the review change, with
   its sources: `./franken req add CR-0042 --text "<what must become true>" --acceptance "<...>" --source HS-0031`.
   Each refuted finding and each cluster nobody finished is a note. A clause whose edition moved gets its
   `status` and `edition` updated, and its verification reset to `unverified` until re-checked, in a `docs`
   change scoped to that file.
8. **Decide.** `quality-director` adds the management review inputs below as notes. The owner reads them and the
   findings, then signs the requirements: `./franken sign CR-0042 --meaning requirements-approval`. That accepts
   the findings as the work to do. Each one runs through change control (SOP-001); a finding that something
   approved was wrong is a deviation (SOP-004). The review change then passes the rest of its tier's gates like
   any other change.

## Management review

The periodic review is the management review this template provides. Its interval is the one in step 5: the
owner picks it and records it in a note on the first review change.

| Input | Where it comes from |
|---|---|
| Status of actions from earlier reviews | The follow-up changes the last review change names (`./franken list`) |
| Changes in outside rules, standards, models and the classification | The trigger, `./franken refs check` and `./franken classify` |
| How the work performs | First-pass yield, rejections and deviations on the scorecards (`./franken dashboard`) |
| Whether risk actions worked | Deviations on changes whose risk assessment said the risk was controlled |
| Resources | The allocation view and its critique in the control room |
| Opportunities to improve | The upheld findings |

Outputs: the signed requirements on the review change (what must improve or change), the follow-up change for
each, and a note naming any resource need and the date of the next review.

## Records

| Step | Leaves behind |
|---|---|
| 1, 2, 3 | The clause and its `verification` block in `qms/references/<id>.json`, under a change record |
| 4 | Command output (not kept unless attached as evidence) |
| 6, 7 | The review change record: upheld findings as requirements, refuted ones and the trigger as notes |
| 8 | Notes with the management review inputs, the requirements-approval signature, follow-up change records and deviations |

## Enforced by the engine / Relies on people

| Enforced by the engine | Relies on people |
|---|---|
| A requirement or control citing a clause not in the library is refused, and verify reports it | Choosing the clauses the project really answers |
| Library files and controls are validated by `./franken verify` | Summaries that are faithful and not copied |
| `refs verify` needs a human at a terminal | Checking against the real source before verifying |
| `refs check` reports a human-verified mark written by an agent or naming no registered signer (`./franken check` fails on it too), and a superseded standard whose clauses are still marked checked | Resetting clauses when an edition moves |
| `./franken state` lists directives that no requirement cites | Starting a review when a trigger happens |
| | Gathering the management review inputs |
| | Following up every finding |

## Limits

- No trigger is detected automatically. A new model, a new edition or a passed interval is noticed by people.
- `web-checked` means an agent read a public page. It does not replace reading the standard.
- A `human-verified` mark is an edit to a library file under change control, not a signature. `./franken verify`
  does not check it; `./franken refs check` reports, and `./franken check` fails on, one written by an agent or
  naming no registered signer, but not one that names a real signer who never ran `refs verify`.
- A clause can be cited correctly and still be misapplied. Only the review itself catches that.
