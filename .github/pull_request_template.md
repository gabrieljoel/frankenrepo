<!-- Every pull request into the default branch carries the change record it delivers. CI runs
     ./franken check --require approved against the base branch and fails if a changed governed file
     is not covered by an approved change. -->

## Change record

Change id: CR-

<!-- One change per pull request where you can. List more if this one delivers several. -->

## What changed and why

<!-- Two or three sentences. The record holds the full requirements, risk, plan and evidence. -->

## Before you ask for review

- [ ] `./franken status <change>` shows the change approved (signed by a human, not by an agent)
- [ ] `./franken check --base origin/main --require approved` passes on this branch
- [ ] Generated files were rebuilt from their JSON, not edited (`./franken agents build`, `./franken workflows build`)
- [ ] No record under `qms/change-control/`, `qms/human-record/` or `qms/telemetry/` was edited by hand

<!-- The control room for this branch is attached to the CI run as the "control-room" artifact. -->
