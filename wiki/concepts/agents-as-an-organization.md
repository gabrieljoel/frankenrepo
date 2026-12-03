---
type: concept
title: "Agents as an organization"
created: 2026-12-02
updated: 2026-12-02
status: developing
tags:
  - concept
  - agents
related:
  - "[[concepts/workflows|Workflows]]"
  - "[[concepts/control-room|The control room]]"
complexity: intermediate
domain: agent management
---

# Agents as an organization

The agents that work here are arranged like a company: departments, each with a director, the specialists who
report to the director, and verifiers whose job is to refute. Directors plan their department's work, brief
specialists and hand finished work to a human for approval. Specialists execute. Verifiers read and re-run
evidence; they hold no editing tool (Edit, Write, MultiEdit or NotebookEdit), and the engine refuses a
verifier definition that has one. The stronger model plans and judges; the cheaper one executes.

Each agent is a JSON definition that is the source of truth: its mission, its instructions, the tools it may
use, whom it reports to, and the scenarios it must pass to be qualified. The Claude Code agent files are
compiled from that JSON and are never edited by hand. An agent is activated, refined after rejections and
retired through change records like any other governed file.

The records say which agent did what, so each agent has a scorecard: how often its work passed review the
first time, how often it was rejected, and the deviations traced to it. Passes and rejections are counted per
version, so a refined set of instructions shows up as a new version whose numbers can be compared with the
old one.

## Where the rules live

- The agent life cycle: [SOP-006 Agent management](../../qms/procedures/SOP-006-agent-management.md).
- What a valid definition is, and the rules every agent works under:
  [tools/franken/lib/agent-edit.mjs](../../tools/franken/lib/agent-edit.mjs).
- Who says who they are, and how: [CLAUDE.md](../../CLAUDE.md).
- The numbers: [[meta/qms/agent-scorecards|Agent scorecards]].
