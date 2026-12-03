---
type: concept
title: "Workflows"
created: 2026-12-02
updated: 2026-12-02
status: developing
tags:
  - concept
  - agents
related:
  - "[[concepts/agents-as-an-organization|Agents as an organization]]"
  - "[[concepts/change-control|Change control]]"
complexity: intermediate
domain: agent management
---

# Workflows

A workflow is a repeatable piece of work written down as steps: who does each step, what they are told, and
which gate follows. There are four kinds of step. A task gives one agent its instructions. A gate asks the
engine whether a change has passed a check and stops the workflow when it has not. A review sends reviewers
in one or more lenses, with a bounded loop to fix what they reject. On the record, one verdict per reviewer
per lens counts: a later verdict by the same reviewer in the same lens replaces the earlier one. After a fix
the change goes back to the same reviewers in the same lenses, since only the reviewer who rejected, in that
lens, can clear the rejection. A human step
assembles what a person needs to decide, and stops there.

A workflow orchestrates; it does not enforce. The gates are enforced by the engine whatever the workflow says,
and a workflow never signs: it ends by handing a person the command to run. That keeps the rules in one place
and lets workflows change without weakening them.

Like agents, a workflow is a JSON definition compiled into a Claude Code workflow script, and the script is
never edited by hand. The control room's builder edits the same definitions with the same validation the
engine uses.

## Where the rules live

- What a valid step is: [tools/franken/lib/workflow-edit.mjs](../../tools/franken/lib/workflow-edit.mjs).
- Generated files are rebuilt, not edited: [CLAUDE.md](../../CLAUDE.md).
- How the work they orchestrate is controlled: [SOP-001 Change control](../../qms/procedures/SOP-001-change-control.md).
