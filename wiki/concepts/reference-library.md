---
type: concept
title: "The reference library"
created: 2026-12-02
updated: 2026-12-02
status: developing
tags:
  - concept
  - qms
related:
  - "[[concepts/human-record|The human record]]"
  - "[[concepts/tiers|Tiers]]"
complexity: intermediate
domain: compliance
---

# The reference library

Requirements and controls often answer a standard: a clause on change control, on records, on electronic
signatures, on AI risk. The reference library holds clause-level pointers into those standards so that a
citation is a precise id, not a vague "ISO says so". Each pointer gives the standard, the locator, the clause
title, a short paraphrase in our own words, and a link to the official page. No copyrighted text is copied.

Every clause carries a verification status. An agent can check a locator and a title against a public source
and say how and when it did. The command that marks a clause human-verified needs a person at a terminal,
who says what they checked it against; the mark itself is an edit to a library file, not a signature, and
verification does not check it. A
citation of a clause that is not in the library is rejected, and the clauses no human has checked are always
listed, so nobody mistakes a pointer for an audited fact.

The control catalogue sits on top: each control says what a tier requires, which clauses it answers, and what
enforces it, whether a gate, a rule in the engine, a check, a hook, or a procedure people follow.

## Where the rules live

- Reading the library and re-checking it when a new model arrives:
  [SOP-007 Reference library and periodic review](../../qms/procedures/SOP-007-reference-library-and-periodic-review.md).
- The shape of a reference file: [tools/franken/lib/config.mjs](../../tools/franken/lib/config.mjs).
- The places a control can be enforced: [tools/franken/lib/enforcement.mjs](../../tools/franken/lib/enforcement.mjs).
- Which file owns the library and the catalogue: [CLAUDE.md](../../CLAUDE.md).
