---
id: SOP-004
title: Deviations and corrective action
version: 0.1.0
status: draft
owner_role: quality
applies_to: [T0, T1, T2, T3]
---

# SOP-004 Deviations and corrective action

## Purpose

When something that was approved turns out wrong, write down what happened, why, and whose step let it through,
and fix it with a new change that points back at the old one. Use what is learned to refine the agent or the
procedure that failed.

## Applies to

Any change record, open or closed, at every tier. A problem caught before approval is not a deviation: it is a
review rejection or a signature rejection, handled inside the same change (SOP-001, steps 9 and 10).

## Roles

| Role | Who | Does |
|---|---|---|
| Detector | anyone: a human, an agent, CI, a customer | Reports what went wrong |
| Quality | `quality-director` prepares; the human with the quality role (or the owner below T3) decides | Records the deviation and its root cause |
| Author of the fix | engineering agents under `eng-director` | Opens and works the corrective change |
| Agent owner | the director of the department the agent sits in | Refines the agent when its step let the problem through (SOP-006) |

## Procedure

1. **Contain.** If the problem is live, undo it first using the rollback in the original change's plan
   (`./franken show CR-0042`). Containment that edits governed files needs its own change, like any other edit.
2. **Open the corrective change.** It names the change it corrects:
   `./franken open --title "<fix>" --reason "<what went wrong>" --corrects CR-0042 --scope "code/lights/**"`.
   Say the corrective change number back (here `CR-0043`).
3. **Find the cause.** Ask why until the answer is something that can be changed: an instruction, a missing test,
   a missing requirement, a gate the tier did not require. "The agent made a mistake" is not a root cause; what in
   its instructions or inputs let the mistake through is.
4. **Record the deviation** on the change that was wrong, even if it is closed:
   `./franken deviation CR-0042 --summary "<what went wrong>" --root-cause "<why>" --severity major --detected-by "<who or what found it>" --attributed-to agent:implementer --corrective CR-0043`.
   Severity is `minor`, `major` or `critical`. Use `--attributed-to` for the agent or person whose step let it
   through; it feeds the agent scorecards.
5. **Fix through change control.** Work `CR-0043` through every gate of its tier (SOP-001). Add a requirement
   that would have caught the problem, with evidence that now passes and would have failed before.
6. **Correct the cause, not only the symptom.** If the cause is an agent's instructions, raise a change of kind
   `agent` to refine it (SOP-006). If it is a procedure, raise a `docs` change to this folder. If the tier let it
   through, consider a higher tier for that kind of change (`--tier` on `./franken open`) or a reclassification
   (SOP-008).
7. **Check it worked.** After the fix has run in use, the quality role looks at the scorecards in the control room
   (`./franken dashboard`) and at later deviations. If the same cause appears again, record a new deviation that
   says so.

## Records

| Step | Leaves behind |
|---|---|
| 2 | `cr.opened` in the corrective change with `corrects: CR-0042` |
| 4 | `deviation.recorded` in `CR-0042`: id `CR-0042.D1`, summary, severity, root cause, detected by, attributed to, corrective change |
| 5 | The full record of `CR-0043` |
| 6 | The agent or procedure change, with its own record |

## Severity guide

| Severity | Meaning |
|---|---|
| minor | No harm, caught quickly, easy to undo |
| major | Wrong output reached users or another project, or a requirement was not met |
| critical | Harm to a person, to product quality, to data integrity, or a regulatory breach |

## Enforced by the engine / Relies on people

| Enforced by the engine | Relies on people |
|---|---|
| A closed record accepts only deviations and notes | Noticing and reporting the problem |
| The corrective change named must exist | Opening the corrective change before recording the deviation |
| A change that corrects another must name one that exists | Finding a real root cause |
| Each deviation gets a numbered id inside its change | Choosing the right severity |
| `./franken status` lists a deviation with no corrective change until one is opened with `--corrects` | |
| Scorecards count deviations against the agent named in `--attributed-to` | Attributing honestly, without blame or shelter |
| | Checking later that the fix held |

## Limits

- The engine does not decide whether something is a deviation, how severe it is, or what caused it.
- A deviation with no corrective change is allowed, so a problem can be written down the moment it is found.
  Nothing forces the follow-up, but `./franken status` lists a deviation that no change corrects yet, until a change
  is opened with `--corrects CR-0042`. Name it in a note on the deviated change too
  (`./franken note CR-0042 --text "CR-0042.D1 is corrected by CR-0043"`). Do not record a second deviation for it:
  each deviation counts once on the agent's scorecard.
- Effectiveness is judged by people reading the scorecards. No gate checks it.
