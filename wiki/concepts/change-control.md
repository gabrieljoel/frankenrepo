---
type: concept
title: "Change control"
created: 2026-12-02
updated: 2026-12-03
status: developing
tags:
  - concept
  - qms
related:
  - "[[concepts/tiers|Tiers]]"
  - "[[concepts/evidence-and-manifests|Evidence and manifests]]"
  - "[[concepts/signatures|Signatures]]"
complexity: intermediate
domain: quality management
---

# Change control

A change to a governed file starts as a change record: what is being changed and why, written down before any
work. The record then collects everything that happens to the change, in order: requirements, a risk
assessment, a plan, the work, the evidence, the reviews, the signatures, and the close. Which files are
governed is listed in [qms/project.json](../../qms/project.json).

The record moves through gates. Each gate asks for something to be shown before the change can go on, and the
engine refuses an operation whose earlier gates are not met. Work cannot be recorded on a change that is not
defined well enough, and an approval cannot be signed while a gate before approval is open or a reviewer's
rejection stands. A rejection and an approval of requirements have their own, narrower conditions, set in
SOP-001. Which gates apply, and how strict each one is, depends on the [[concepts/tiers|tier]].

Cancelling a change does not clear a rejection that stands on it. Every change over the same files that is
open at the cancel or opened later carries it, until the same reviewer records a verdict in that lens on that
change after the cancel: an approve clears it, a reject stands as that change's own. A verdict on another change,
or one recorded before the cancel, does not count. New changes stop inheriting it only after such an approve on a
change whose scope covered the cancelled change's whole scope at the time. The rule and its details are in SOP-001.

A change names its scope: the paths it may touch. From T1, evidence, reviews and signatures are bound to the
content of those paths (at T0 nothing is), so a narrow scope keeps one change from putting another's evidence
out of date. See
[[concepts/evidence-and-manifests|Evidence and manifests]].

When something approved later turns out wrong, the record is not edited. A deviation is added that says what
went wrong and, when there is one, names the change that corrects it. The engine does not require that change:
following up on a deviation rests on people.

## Where the rules live

- The procedure: [SOP-001 Change control](../../qms/procedures/SOP-001-change-control.md), and
  [SOP-004 Deviations and corrective action](../../qms/procedures/SOP-004-deviations-and-corrective-action.md).
- The map of how a change moves: [qms/README.md](../../qms/README.md).
- The gates the engine applies: [tools/franken/lib/gates.mjs](../../tools/franken/lib/gates.mjs) and the
  operations that refuse out-of-order work: [tools/franken/lib/changes.mjs](../../tools/franken/lib/changes.mjs).
- The live register of every change: [[meta/qms/change-register|Change register]].
