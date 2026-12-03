---
id: SOP-005
title: Risk management
version: 0.1.0
status: draft
owner_role: quality
applies_to: [T2, T3]
---

# SOP-005 Risk management

## Purpose

Before work starts, say what could go wrong with a change, how bad it would be, how likely it is, and what is
done about it, so the plan, the tests and the review aim at the risks that matter.

## Applies to

Every change at T2 and T3, where the risk gate is required. At T0 and T1 a risk assessment is optional; one that
is recorded still shows in the record. The risk of the project as a whole is handled by its classification
(SOP-008).

## Roles

| Role | Who | Does |
|---|---|---|
| Risk analyst | `risk-analyst`, reporting to `quality-director` | Writes the assessment |
| Continuity planner | `continuity-planner` | Adds risks about the business running if a platform is down |
| Author | engineering agents | Uses the risks to shape the plan and the tests |
| Reviewer | `skeptic` | Checks that the mitigations were done and tested |

## Procedure

1. **Wait for the requirements.** The engine refuses a risk assessment until the requirements gate is done:
   risk is assessed against what the change must do.
2. **List the hazards.** For each requirement, ask what happens if it is met wrongly, partly, or not at all, and
   what the change could break that it does not mention. Include data, security, privacy and continuity.
3. **Rate each risk** on the 1 to 5 scales the engine uses: severity (5 is severe), probability (5 is likely),
   and, for an FMEA-style assessment, detectability (5 is hardest to detect).
4. **Record it.**
   Simple (T2): `./franken risk CR-0042 --item "hazard=<what could go wrong>; cause=<why>; effect=<what follows>; severity=3; probability=2; mitigation=<what we do>; residual=low"`.
   FMEA-style (T3): add `detectability=4` to every item and `--method fmea`.
   Repeat `--item` for each risk. If there are none, say why: `./franken risk CR-0042 --rationale "<why there is no risk>"`.
   Agents may pass the whole assessment as JSON with `--data`.
5. **Let the overall level follow.** Without `--overall`, the engine derives low, medium or high from the worst
   severity times probability (the thresholds are named in `tools/franken/lib/changes.mjs`). An `--overall` below
   the derived level is refused without a reason in `--rationale`.
6. **Turn mitigations into work.** Every mitigation becomes a plan step, a requirement or a test:
   `./franken plan CR-0042 --summary "<approach>" --step "<mitigation as a step>" --rollback "<how to undo>" --test-strategy "<how each risk is tested>"`.
7. **Reassess when the requirements change.** Adding or retiring a requirement makes the assessment and the plan
   out of date; `./franken status CR-0042` says so. Record a new assessment and plan.
8. **Review against the risks.** The reviewer checks each high or medium risk against the evidence and rejects
   when a mitigation has no evidence.

## Tier differences

Source: `tiers.*.gates.risk` and `tiers.*.gates.plan` in `qms/taxonomy.json`.

| | T0 | T1 | T2 | T3 |
|---|---|---|---|---|
| Risk assessment | optional | optional | required, simple | required, FMEA-style with detectability |
| Plan with rollback | optional | optional | required | required |

## Records

| Step | Leaves behind |
|---|---|
| 4, 5 | `risk.assessed`: method, numbered items (`K1`, `K2`, ...) with their ratings and mitigations, overall level, rationale |
| 6 | `plan.recorded` with steps, rollback and test strategy |
| 7 | A newer `risk.assessed` and `plan.recorded`; the old ones stay |

## Enforced by the engine / Relies on people

| Enforced by the engine | Relies on people |
|---|---|
| No risk assessment before the requirements are complete | Thinking of the hazards that matter |
| Work is refused until the risk gate is done at T2 and T3 | Rating honestly, not to get a low score |
| An FMEA-style assessment (the default at T3) without detectability on every item is refused. At T3 one recorded with `--method simple` leaves the risk gate open, so work stays refused | Turning each mitigation into work and tests |
| An assessment needs at least one risk or a rationale | Reviewers checking mitigations against evidence |
| The assessment and plan go stale when the requirements change | Updating the assessment when the design changes without a requirement change |
| The overall level is derived from the worst risk unless set; setting it lower needs `--rationale` | |

## Limits

- The engine checks that an assessment exists, has the right form and is newer than the requirements. It cannot
  judge whether the hazards are the right ones.
- A design change that leaves the requirements as they were does not make the assessment stale. Add a note or a
  new assessment when that happens.
- The scales are the same for every project. A project that needs its own risk acceptance criteria writes them
  in a procedure of its own and points at it from its plans.
