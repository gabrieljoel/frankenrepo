---
type: concept
title: "The control room"
created: 2026-12-02
updated: 2026-12-02
status: developing
tags:
  - concept
  - qms
related:
  - "[[concepts/change-control|Change control]]"
  - "[[concepts/agents-as-an-organization|Agents as an organization]]"
complexity: introductory
domain: oversight
---

# The control room

The people who sign need to check a project at a glance, without reading every record. The control room is one
page for that: what waits for them, where every change stands against its gates, the trace from what someone
said to the evidence that it was done, who signed what and how long it waited, where the agents' effort went
week by week, and the tiers and controls. It is short on prose and leans on pictures.

It shows; it does not decide. Everything on it is derived from the records and the config, the same picture
the engine prints as its state, so it cannot disagree with the engine. It never signs: where a person must
act, it shows the command to run. Its builders for workflows and agents produce definition files that still go
through change control.

The pages under QMS views in this wiki are the same picture in a form that stays in the vault: generated from
the state and replaced at each export. They are not edited by hand; the next export replaces them.

## Where the rules live

- The state everything reads: [tools/franken/lib/state.mjs](../../tools/franken/lib/state.mjs).
- How effort and scorecards are computed: [tools/franken/lib/metrics.mjs](../../tools/franken/lib/metrics.mjs).
- The QMS map it follows: [qms/README.md](../../qms/README.md).
- The same views in the wiki: [[meta/qms/change-register|Change register]], [[meta/qms/trace-matrix|Trace matrix]],
  [[meta/qms/signature-log|Signature log]].
