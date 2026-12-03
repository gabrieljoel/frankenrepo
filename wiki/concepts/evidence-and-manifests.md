---
type: concept
title: "Evidence and manifests"
created: 2026-12-02
updated: 2026-12-02
status: developing
tags:
  - concept
  - qms
related:
  - "[[concepts/change-control|Change control]]"
  - "[[concepts/signatures|Signatures]]"
complexity: intermediate
domain: verification
---

# Evidence and manifests

Evidence is run, not claimed. The engine runs the command itself and keeps its output, its exit code and a
hash of the log, linked to the requirements it covers. A note describing an inspection can be recorded too,
but it does not count as an executed run where the tier asks for one. There, a failed run of a requirement is
cleared only by a later passing run, never by a note.

A manifest is one hash over the content of every file in a change's scope. Evidence, reviews and signatures
each record the manifest they saw. From T1, if a file in scope changes afterwards, the manifest no longer
matches and those entries are visibly out of date: the change goes back to evidence, then review, then
signature. That is how an approval stays tied to exactly the files that were verified. At T0 nothing is bound
to file content, so a file edited after its check still counts (`manifest_binding` in
[qms/taxonomy.json](../../qms/taxonomy.json)).

The manifest holds the files in scope that git tracks or would track: a git-ignored file is left out, and
outside a git repository every file on disk in scope is hashed. It also leaves out version control,
dependencies, local state and the records themselves, which are
protected by their own [[concepts/hash-chained-records|hash chain]]. Two open changes with a shared broad
scope will keep putting each other out of date, which is why scopes should be narrow.

## Where the rules live

- What is and is not in a manifest: [tools/franken/lib/manifest.mjs](../../tools/franken/lib/manifest.mjs).
- How evidence is recorded and when it counts: [tools/franken/lib/changes.mjs](../../tools/franken/lib/changes.mjs)
  and [tools/franken/lib/gates.mjs](../../tools/franken/lib/gates.mjs).
- The procedure: [SOP-001 Change control](../../qms/procedures/SOP-001-change-control.md).
