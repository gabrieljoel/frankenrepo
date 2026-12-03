---
type: concept
title: "The human record"
created: 2026-12-02
updated: 2026-12-02
status: developing
tags:
  - concept
  - qms
related:
  - "[[concepts/signatures|Signatures]]"
  - "[[concepts/change-control|Change control]]"
complexity: intermediate
domain: quality management
---

# The human record

Agents write most of what is in this repo. The human record keeps what people actually said apart from all of
it, word for word: a meeting transcript, a message, a document, or a statement typed at a terminal. It is the
ground truth the rest of the repo can be checked against.

A statement is either typed by the person who said it, which counts as their attestation, or written down by
someone else, in which case it stays marked as not attested until a registered signer attests it at a
terminal. The engine does not check that the signer is the person who said it, so the speaker should be the
one who attests. A statement recorded wrongly is withdrawn, not deleted: it stays in the record with the mark.

Requirements cite the statements they come from. That makes two things possible. A reader can follow any
requirement back to the words that asked for it, and a later model can re-read the human record and ask
whether the repo still does what was asked. Directives that no change addresses are visible too.

## Where the rules live

- The procedure: [SOP-009 Human record](../../qms/procedures/SOP-009-human-record.md).
- What the engine accepts and refuses: [tools/franken/lib/human.mjs](../../tools/franken/lib/human.mjs).
- Every statement and what cites it: [[meta/qms/human-record-index|Human record index]]. From statement to
  evidence: [[meta/qms/trace-matrix|Trace matrix]].
