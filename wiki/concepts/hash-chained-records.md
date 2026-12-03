---
type: concept
title: "Hash-chained records"
created: 2026-12-02
updated: 2026-12-02
status: developing
tags:
  - concept
  - qms
related:
  - "[[concepts/signatures|Signatures]]"
complexity: advanced
domain: data integrity
---

# Hash-chained records

Every change record and every human record is a stream of events, one line per event, written only by the
engine. Each event carries the hash of the event before it. Change, insert or reorder a line, or remove one
from the middle, and the chain no longer adds up, so verification fails and says where. Lines cut from the end
leave a shorter chain that still verifies: only comparing the history against the base branch catches that.

Records only grow. A mistake is corrected by a new event that says so, never by rewriting an old one, and a
closed record accepts nothing but deviations and notes. Nobody edits the record folders by hand.

The chain has a known limit. Someone who rewrites a record from its first event and recomputes every hash
produces a chain that verifies on its own. Two things catch that: comparing the history against the base
branch, which proves nothing was rewritten, and SSH signatures, whose payload names the head of the record at
the moment of signing. The written procedures say this plainly so nobody leans on the chain for more than it
proves.

## Where the rules live

- The procedure: [SOP-002 Records and data integrity](../../qms/procedures/SOP-002-records-and-data-integrity.md).
- The ledger itself: [tools/franken/lib/ledger.mjs](../../tools/franken/lib/ledger.mjs). The one way values
  are hashed: [tools/franken/lib/canon.mjs](../../tools/franken/lib/canon.mjs).
- Verification and the history check: [tools/franken/lib/check.mjs](../../tools/franken/lib/check.mjs).
