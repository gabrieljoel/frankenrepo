---
id: SOP-009
title: Human record
version: 0.1.0
status: draft
owner_role: owner
applies_to: [T0, T1, T2, T3]
---

# SOP-009 Human record

## Purpose

Keep what humans actually said, word for word and apart from anything an agent wrote, so requirements can
trace to it and the repository can be checked against it again later, by a newer model or by an auditor.

## Applies to

Every meeting, message or document in which a human asks for something or gives context that a change relies on.
The records live in `qms/human-record/`, one file per source (`HR-0007`), with statements numbered across all
records (`HS-0031`).

## Roles

| Role | Who | Does |
|---|---|---|
| Speaker | the human who said it, registered as a signer | Attests that the statements are what they said. The engine checks only that the attester is a registered signer |
| Recorder | an agent (often `requirements-analyst` or `chief-of-staff`) or a human | Opens the record and transcribes statements |
| Requirements analyst | `requirements-analyst` | Cites statements as the source of requirements |

## Procedure

1. **Open a record for the source.**
   `./franken human new --title "<what this is>" --kind meeting-transcript --occurred-at 2026-12-02 --participant "<name>" --note "<how the words were captured, what was left out>"`.
   Kinds: `meeting-transcript`, `typed`, `message`, `document`.
2. **Transcribe word for word.** One statement per thing asked or said:
   `./franken human add HR-0007 --text "<their exact words>" --speaker "<who>" --at 16:17 --kind directive --lang es`.
   Keep the original language, mistakes and mis-hearings included; never summarize or translate inside the text.
   Use `--kind context` for background that asks for nothing. A statement recorded this way is unattested.
   Prefer curated quotes over a full dump: every statement that asks for something, and the context needed to
   read it.
3. **Let a human type it directly** when they are at the terminal: `./franken human say "<what you want on the record>"`.
   Typing it is the attestation. Agents cannot do this.
4. **Ask the speaker to attest.** The speaker reads the statements (`./franken human list HR-0007`) and signs:
   `./franken human attest HR-0007`, or only some with `--id HS-0031 --id HS-0032`, or with an SSH key using
   `--method ssh --key ~/.ssh/id_ed25519`. An agent prepares the list and stops.
5. **Withdraw a wrong statement.** `./franken human withdraw HR-0007 --id HS-0031 --reason "<why>"`. It stays in the
   record, marked withdrawn, and can no longer be attested or cited by a new requirement. At T2 and T3 a
   requirement that already cites it reopens the requirements gate of its change. Record the right words as a new
   statement, then retire or replace each requirement that cited the old one (`./franken status CR-0042` names it).
6. **Trace requirements to statements.** `./franken open ... --source HS-0031` and
   `./franken req add CR-0042 --text "<...>" --acceptance "<...>" --source HS-0031`. At T2 and T3 every requirement
   must cite a statement or a clause; at T3 the statements cited must be attested.
7. **Look for what nothing addresses.** `./franken state` lists directives that no requirement cites. Each one is
   either turned into a requirement, or answered in a note on a change that says why not.
8. **Re-check later.** At a periodic review (SOP-007) the `reverify` workflow reads the human record again and
   compares the repository with what was actually said.

## Tier differences

Source: `tiers.*.gates.requirements` in `qms/taxonomy.json`.

| | T0 | T1 | T2 | T3 |
|---|---|---|---|---|
| Requirements must trace to a statement or clause | no | no | yes | yes |
| Cited statements must be attested | no | no | no | yes |

## Records

| Step | Leaves behind |
|---|---|
| 1 | `hr.opened` in `qms/human-record/HR-0007.jsonl` |
| 2, 3 | `statement.recorded` with the text, speaker, place in the source, language and origin |
| 3, 4 | `statement.attested`: who, which statements, a hash of their exact text, method |
| 5 | `statement.withdrawn` with the reason |
| 6 | `sources` in `cr.opened` and `requirement.added` |

## Enforced by the engine / Relies on people

| Enforced by the engine | Relies on people |
|---|---|
| A statement marked as typed must come from a human at a terminal; verify rejects one written by an agent | Transcribing exactly, without tidying |
| Transcribed statements stay unattested until a registered signer attests | That the signer who attests is the person who spoke |
| An attestation covers a hash of the exact text it attests | Choosing which quotes to keep, and saying what was left out |
| Statement ids are unique across all records | Reading statements before attesting |
| A withdrawn statement cannot be attested or cited by a new requirement; at T2 and T3 a requirement citing it reopens the requirements gate | Withdrawing a wrong statement instead of ignoring it |
| A requirement citing an unknown statement is refused; at T3 unattested sources block the gate | Acting on unaddressed directives |
| | Retiring or re-sourcing requirements that already cite a withdrawn statement |

## Limits

- The engine checks that an attester is a registered, active signer. It does not check that the attester is the
  speaker named on the statement. At T3 that is a check the quality signer makes.
- Any actor can withdraw a statement. The withdrawal and its reason stay visible, and the attested original stays
  in the record.
- At T0 and T1 requirements need no source, so a requirement citing a withdrawn statement passes its gates there.
- A transcript made by software can mis-hear. Word for word means as captured; say so in the record's note.
- Attestation follows the same trust model as signatures (SOP-003): typed attestation is a claim, SSH is checkable.
