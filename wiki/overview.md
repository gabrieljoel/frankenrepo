---
type: overview
title: Vault Overview
status: developing
created: 2026-12-02
updated: 2026-12-02
tags:
  - overview
---

# Vault Overview

This is the wiki of frankenrepo, a repo template for work that agents do and humans sign for. It explains the
ideas behind the template in plain words and keeps a readable copy of the quality records. It is a reading
layer: the rules live in the files each page links to, and the records live under `qms/`, written by the
engine. When a page and its source disagree, the source wins.

The vault root is the repo root. Pages live in `wiki/` and new sources go in `inbox/`. The rule is that the
vault is written only through claude-obsidian transactions, never by a plain file edit
([CLAUDE.md](../CLAUDE.md), rule 10). Nothing stops a plain edit, so the rule rests on whoever writes.

## The ideas

- [[concepts/change-control|Change control]]: every change to a governed file is a record that moves through gates.
- [[concepts/tiers|Tiers]]: one skeleton, four levels of control, chosen by what the project is.
- [[concepts/evidence-and-manifests|Evidence and manifests]]: evidence is run, and it is tied to the exact files it saw.
- [[concepts/signatures|Signatures]]: only a person signs, and what a signature proves depends on its method.
- [[concepts/hash-chained-records|Hash-chained records]]: records only grow, and an edit in the middle breaks the chain.
- [[concepts/human-record|The human record]]: what people said, word for word, as the ground truth.
- [[concepts/reference-library|The reference library]]: clause-level pointers into standards, each with its verification status.
- [[concepts/agents-as-an-organization|Agents as an organization]]: departments, directors, specialists and verifiers.
- [[concepts/workflows|Workflows]]: repeatable work as steps, orchestrated but never enforcing or signing.
- [[concepts/control-room|The control room]]: one page for the people who sign.

## The QMS views

The pages under `wiki/meta/qms/` are generated from the records by the engine's wiki export and replaced at each
export. They are not edited by hand: the next export replaces a hand edit, and `./franken wiki export --check`
reports any view that differs from the records, whether it was edited or has fallen behind. The views are [[meta/qms/change-register|Change register]],
[[meta/qms/trace-matrix|Trace matrix]], [[meta/qms/signature-log|Signature log]],
[[meta/qms/human-record-index|Human record index]] and [[meta/qms/agent-scorecards|Agent scorecards]]. They show
the records as they stood at the last export.

## Find your way

Use [[index|Wiki index]] to find a page, [[hot|Recent context]] to resume work, and [[log|Operation history]]
to see what changed in the vault. The map of the quality system is [qms/README.md](../qms/README.md).
