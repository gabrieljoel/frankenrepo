---
type: concept
title: "Tiers"
created: 2026-12-02
updated: 2026-12-02
status: developing
tags:
  - concept
  - qms
related:
  - "[[concepts/change-control|Change control]]"
complexity: introductory
domain: quality management
---

# Tiers

The same skeleton has to serve a hobby project and a regulated one. Tiers are how: four levels of control,
from a sandbox that asks only for a record and a check, to a regulated tier with signed requirements, attested
sources and two independent signers. A project has one tier. A change keeps the tier it was opened at, and a
change below the project's tier covers nothing. The project's tier is the one on the base branch the change will
merge into, so a raise counts only once it is merged, and the change that raises the tier is judged at the tier
it was opened at, never stranded by its own raise. Once the raise is merged, every change still open at the
lower tier is flagged and is cancelled and opened again at the project's tier.
[SOP-008](../../qms/procedures/SOP-008-project-classification.md) owns this rule.

The tier is not picked by taste. A project has a type and answers a few classification questions (the
regulatory regime, the data it holds, the impact of a mistake, how much the AI acts on its own). The answers set
a floor, and the engine refuses a project that declares a tier below it. A project may ask for more control
than its floor, never less.

What a tier demands is data, written once in [qms/taxonomy.json](../../qms/taxonomy.json): the gates it
requires, the roles that must sign, how governed files are guarded while an agent edits them, and the
signature method. The engine reads its gates and roles from that file, so tailoring a project mostly means
editing that one file through a change. A few places in the engine still name tiers directly, such as the
fixed list of the four tier ids and some advice it prints.

## Where the rules live

- The tiers, project types and classification questions: [qms/taxonomy.json](../../qms/taxonomy.json).
- This project's type and tier: [qms/project.json](../../qms/project.json).
- How a project is classified and tailored: [SOP-008 Project classification](../../qms/procedures/SOP-008-project-classification.md).
