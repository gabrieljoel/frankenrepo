---
type: concept
title: "Signatures"
created: 2026-12-02
updated: 2026-12-02
status: developing
tags:
  - concept
  - qms
related:
  - "[[concepts/evidence-and-manifests|Evidence and manifests]]"
  - "[[concepts/hash-chained-records|Hash-chained records]]"
complexity: advanced
domain: electronic signatures
---

# Signatures

Agents prepare; humans sign. An approval, a rejection or the approval of requirements is made by a registered
person at an interactive terminal, and the engine refuses to sign for anyone else. An agent's job ends at
"this is ready" with the command a person would run.

A signature says who signed, in which role, and what the signature means. It also says exactly what it
covers: the head of the record and a hash of the files in scope at that moment. From T1, change a file
afterwards and the signature goes out of date; at T0 nothing is bound to file content. A signature also goes
out of date when certain entries are added to the record after it; the trust model of SOP-003 lists which ones
and which leave it current. The tier decides how many roles
must sign, whether the signers may have done the work, and which method they use.

There are two methods with different strength. A typed signature, the person typing their full name, records
that someone at a terminal claimed to be the signer: a process with write access could append one. An SSH signature can be checked by anyone against
the public key registered for the signer. The trust model and its limits are stated once, in SOP-003.

## Where the rules live

- The trust model and the procedure: [SOP-003 Signatures and approvals](../../qms/procedures/SOP-003-signatures-and-approvals.md).
- Who may sign and in which roles: [qms/signers.json](../../qms/signers.json).
- How a signature is made and checked: [tools/franken/lib/sign.mjs](../../tools/franken/lib/sign.mjs).
- Every signature so far: [[meta/qms/signature-log|Signature log]].
