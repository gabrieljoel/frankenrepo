---
id: SOP-002
title: Records and data integrity
version: 0.1.0
status: draft
owner_role: quality
applies_to: [T0, T1, T2, T3]
---

# SOP-002 Records and data integrity

## Purpose

Keep every record attributable, written when it happened, complete, and impossible to change without it
showing. Say plainly what the engine can prove about a record and what it cannot.

## Applies to

The change records and their evidence (`qms/change-control/`), the human record (`qms/human-record/`) and the
effort telemetry (`qms/telemetry/`), at every tier.

## Roles

| Role | Who | Does |
|---|---|---|
| Writer | anyone running a `./franken` command that writes | Says who they are; never edits a record file |
| Verifier | anyone, and CI on every pull request | Runs `./franken verify` and `./franken check` |
| Quality | the human holding the quality role, or the owner below T3 | Reads integrity problems and decides what follows |
| Repository admin | the human who owns the GitHub repository | Keeps the branch rules on (SOP-001, step 12) |

## Procedure

1. **Say who you are.** Agents set `FRANKEN_ACTOR=agent:<id>` and `FRANKEN_MODEL=<model id>` on every command that
   writes. A human at a terminal is recognized by the git email registered in `qms/signers.json`. An agent that
   does not say who it is gets recorded as `agent:unattributed`, and `./franken verify` warns about it.
2. **Write only through the engine.** Every record is an append-only JSONL file. Each line is one event that
   carries the hash of the line before it. Commands such as `./franken note CR-0042 --text "<note>"` append; no
   command edits or deletes a line, except `./franken renumber` in the one case step 6 describes. Free text
   that holds a control character or a Unicode bidi control is refused, and stored text is printed with any
   such character shown as a visible escape.
3. **Correct by adding.** A wrong entry stays. Add the correction after it: retire a requirement
   (`./franken req retire CR-0042 --id R2 --reason "<why>"`), withdraw a statement
   (`./franken human withdraw HR-0007 --id HS-0031 --reason "<why>"`), record a deviation (SOP-004), or add a note.
4. **Keep evidence with its hash.** `./franken evidence run` and `./franken evidence attach` store the log or
   file under `qms/change-control/evidence/<change>/` and record its SHA-256 in the event. Very long output keeps
   its head and tail and is marked truncated. Large reports are attached as a summary that says where the full
   artifact lives.
5. **Verify the records.** `./franken verify` re-checks every hash chain, the shape of every event, every
   evidence file against its hash, every SSH signature against the registered key, and every config file.
   It exits 1 on any error.
6. **Verify the history.** `./franken check --base origin/main` also proves that every record on the base branch
   is still there, byte for byte, as the start of the file now. Run it before every merge (CI does). This covers
   change records and the human record; telemetry is not compared (see Limits). `./franken open` picks an id above
   every change id in the working tree and in every local and remote-tracking branch, but two branches can still
   open the same id. When `check --base` reports that the base holds a record with the same id and a different
   first event, run `./franken renumber CR-0042` on this branch before merging the base into it. It gives the
   change the next free id, moves its evidence with it and records the old id in the new record. This is the one
   case where the engine rewrites a record, allowed only because the record never reached the base. It works only on
   a real collision (the base holds a record with that id and a different first event): it is refused when there is
   none, and when the base already holds that record unchanged. Signatures made under the old id no longer count, and
   `./franken status` says so.
7. **Commit records with the work.** A record written locally exists only on that machine until it is committed
   and pushed. The remote repository is the backup. Git commands that throw away uncommitted work across the tree
   (`git reset --hard`, `git stash`, `git stash drop`, `git clean -f` with no path, `git checkout .`,
   `git checkout-index -f -a`, `git read-tree -u` and the like) would lose uncommitted records, so inside Claude Code
   the guard denies them to agents at the tiers where the edit guard warns or blocks, and a human runs them.
8. **Fold telemetry.** Effort rows written by the usage hook stay local in `.franken/` until
   `./franken telemetry rollup` folds them into one line per day, agent and change under `qms/telemetry/`.
   A manual row: `./franken telemetry add --agent implementer --tokens-in 1200 --cr CR-0042`.
9. **Act on a problem.** If verify or check reports a broken chain, an altered evidence file or a rewritten
   history, stop merging. Find the last good version in git, restore the file from it, and record what happened
   as a deviation on the affected change (SOP-004). Never "repair" a chain by recomputing hashes.

## Records

| Step | Leaves behind |
|---|---|
| 1 | The actor (kind, id, model, agent version) inside every event |
| 2, 3 | One new line per command in the record's `.jsonl` file |
| 4 | The artifact file plus its hash in the `evidence.added` event |
| 5, 6 | Output of the command; in CI, the job log |
| 8 | `qms/telemetry/usage-<YYYY-MM>.jsonl` |
| 9 | A `deviation.recorded` event with its cause and, when known, the corrective change |

## Enforced by the engine / Relies on people

| Enforced by the engine | Relies on people |
|---|---|
| Each event carries the previous hash; verify detects an edited, inserted or reordered line and a line removed from the middle, but not lines cut from the end | Never editing record files by hand |
| A record is written under a lock, so two writers cannot interleave | Committing and pushing records with the work |
| Timestamps never go backwards inside a record | A correct system clock on the machine |
| Evidence files are hashed; a changed or missing file fails verify | Keeping the remote repository and its branch rules |
| `check --base` fails when a change record or human record on the base was rewritten or deleted | Running `check --base` in CI with full history |
| A pinned clock (`FRANKEN_NOW`) marks events as simulated; verify rejects them outside a demo project | Setting `FRANKEN_ACTOR` truthfully |
| Unattributed agent writes are flagged | Looking at the warnings |
| `--out` on `dashboard`, `state` and `demo` resolves a relative path against the project root and refuses a record, `qms/signers.json`, a generated path or a governed path | Writing output only where the command suggests |
| Free text with control or bidi characters is refused; stored text prints them escaped | |

## Limits

- Attribution is a claim. `FRANKEN_ACTOR` is set by whoever runs the command; the engine records it and does not
  prove it. SOP-003 states what a signature does and does not prove.
- A record rewritten from its first event, with every hash recomputed, passes `./franken verify`. Only
  `./franken check --base` against a branch that already holds the record, or SSH signatures inside it, catch
  that. A record that was never pushed has no such protection.
- Lines cut from the end of a record leave a shorter chain that is still intact, so `./franken verify` passes.
  Deleting a final rejection brings the earlier status back. Only `./franken check --base` against a branch that
  already holds those lines catches it.
- The guard hook is a backstop that reads commands as text. It catches the common spellings of a hand edit to a
  record or a command that discards uncommitted work, not all. When it cannot judge a write (its config unreadable,
  hook input too large to read whole, judging that runs out of time) it denies it. The gate that cannot be talked around is
  `./franken check` in CI (coverage and append-only history against the base branch) and the human signature.
  The CLI itself refuses an `--out` on a record, a generated path or a governed path, whatever runs it.
- Telemetry is not hash-chained, and `./franken check --base` does not compare it with the base: a pull
  request can rewrite or delete committed telemetry and still pass. It measures effort; it proves nothing.
- The engine keeps records inside the repository. Retention, off-site copies and access to the repository are
  decided and kept by people.
