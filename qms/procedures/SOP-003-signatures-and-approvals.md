---
id: SOP-003
title: Signatures and approvals
version: 0.1.0
status: draft
owner_role: owner
applies_to: [T1, T2, T3]
---

# SOP-003 Signatures and approvals

## Purpose

Say who may sign, how a signature is made, exactly what it covers, and how far it can be trusted.

## Applies to

Approvals and rejections of changes, requirements approvals, and attestations of the human record (SOP-009).
T0 needs no signature; a signature made there is still recorded and checked.

## Roles

| Role | Who | Does |
|---|---|---|
| Owner | a human with the `owner` role in `qms/signers.json` | Approves changes; at T3 also approves the requirements before work |
| Quality | a human with the `quality` role | The second, independent approval at T3: checks the process was followed |
| Preparer | an agent, usually `chief-of-staff` or a director | Gets the change ready, says so, and stops |

Role definitions live in `roles` in `qms/taxonomy.json`. Agents never sign.

## Trust model

A signature is an event in the change record. It names the signer, the role and the meaning (`approval`,
`requirements-approval` or `rejection`), and it covers two hashes: the head of the record at the moment of signing and
the manifest of every file in the change's scope. The write is refused if the record moved while the signer was looking
at it. An approval stops counting when a file in scope changes, and when anything it approved is added to after it:
work, evidence, a review, a requirement added or retired, a risk assessment, a plan, a scope change or a human
rejection. A note, a deviation, another signature and the close do not. A requirements approval goes out of date only
when the requirements change. If the files return to the signed content and nothing was added since, it counts again:
the signature is bound to content, not to time.

There are two methods:

- **Typed.** The engine shows the record, the meaning, the files and the gates, and the signer types their full
  name. This is an attestation: it says a person at a terminal claimed to be the signer.
- **SSH.** The signer's SSH key signs the same coverage. `./franken verify` checks it against the public key in
  `qms/signers.json`, so anyone can check it later without trusting the machine that wrote it.

## Procedure

1. **Register.** Deciding who may sign is a human act. A human registers once, at their own interactive terminal:
   `./franken signer add --name "<full name>" --email <git email> --role owner --ssh-key ~/.ssh/id_ed25519.pub`. Like
   `sign`, the command refuses a process with no terminal or one that declares an agent actor, and the guard hook denies
   it to agents. A signer registered without a key adds one the same way, before signing at T3:
   `./franken signer key --id <signer id> --ssh-key ~/.ssh/id_ed25519.pub`. Both commands parse the key and print its
   fingerprint: compare it with what `ssh-keygen -l -f` prints for the same `.pub` file. For agents `qms/signers.json`
   is a human-only file, like the records: the guard denies them Edit, Write and shell writes to it at every tier, and
   `.claude/settings.json` denies editing it. It is still governed, so the change a person makes goes through a change
   of kind `governance` (SOP-001). Check the list with `./franken signer list`. **Every signer the tier's approval needs
   goes into the baseline commit**: `check --base` counts only signers on the base branch, and no rule takes them from
   the branch (it would let a pull request name its own approvers). If they were missed, the repository admin commits
   them to `qms/signers.json` directly on the default branch, once, past the ruleset: the one step outside the gate.
2. **Prepare.** The preparer makes sure `./franken gate CR-0042 --require ready-for-approval` exits 0, then tells the
   human the change is ready and which command to run. The preparer does not run it.
3. **Read before signing.** The signer runs `./franken status CR-0042` and `./franken show CR-0042`, and opens the
   control room (`./franken dashboard --open`) to read the requirements, evidence and reviews.
4. **Sign.** At an interactive terminal: `./franken sign CR-0042` (typed, as the tier allows), or
   `./franken sign CR-0042 --method ssh --key ~/.ssh/id_ed25519`. With more than one role, add `--role quality`. If git
   does not identify the signer, add `--as <signer id>`. At T3 a person who holds both roles may sign the second only
   while someone else can still fill the first, and a signer who recorded work on the change is refused, whichever id
   or `--as` name they use: human work is recorded under the person's signer id (SOP-001, step 7).
5. **Approve requirements (T3).** Before work: `./franken sign CR-0042 --meaning requirements-approval --key ~/.ssh/id_ed25519`
   (SSH is the default at T3; `--method typed` is allowed).
6. **Reject.** `./franken sign CR-0042 --meaning rejection --reason "<what must change>"`. Approval waits for new work.
   Only evidence and reviews recorded after the first work entry that follows the rejection count, for every evidence
   rule (its minimum count, the coverage of each requirement, the executed run) and for the reviews.
7. **Re-sign after a change.** An approval out of date (Trust model) needs evidence and review again, then a new one.

## Tier differences

Source: `tiers.*.gates.approval` and `tiers.*.enforcement.signature_method` in `qms/taxonomy.json`.

| | T0 | T1 | T2 | T3 |
|---|---|---|---|---|
| Approval needed | no | owner | owner | owner and quality |
| Two different people | no | no | no | yes |
| Signer may be an author | n/a | yes | yes | no |
| Method for approvals | typed | typed | typed | SSH |
| Requirements signed before work | no | no | no | yes |

## Records

| Step | Leaves behind |
|---|---|
| 1 | A signer entry in `qms/signers.json`, under its own change |
| 4, 5, 6 | A `signature` event: signer, role, meaning, method, the statement shown, the head and manifest it covers, and the SSH signature when used |

## Enforced by the engine / Relies on people

| Enforced by the engine | Relies on people |
|---|---|
| Signing needs an interactive terminal and an active registered signer; registering a signer needs a terminal too | That the person at the terminal is the signer |
| The role must be one the signer holds and the tier asks for | Giving roles only to people fit to hold them |
| No approval until every earlier gate is done, nor while a reviewer's rejection stands, at any tier, including one carried over from a cancelled change over the same files, until that reviewer records an approve or reject in that lens on this change after the cancel (SOP-001, step 11) | Reading what is signed, not just signing |
| The signature covers the record head and the file manifest; it goes out of date on the entries the trust model lists; a second signature by the same signer in the same role is refused while nothing it approved has changed | Keeping private SSH keys private |
| At T3: two different people, neither an author (compared as people, whatever id or `--as` name), both with SSH | Reviewing changes to `qms/signers.json` closely |
| SSH signatures are checked against the registered key by verify; `sign` and `close` refuse while verify fails for any change record, such as one written with an overridden clock | |
| Inside Claude Code, the guard hook (not the engine) denies agents the signing commands and edits to `qms/signers.json` | |

## Limits

- **A typed signature is not proof.** The engine checks whether stdin and stdout are a terminal; a program can fake one,
  and any process with write access can append a signature event. It is a recorded claim, like a name on paper.
- **SSH proves the key, not the person.** It shows the holder of that key signed exactly this content. Whoever can read
  the private key can sign. The engine accepts a key with no passphrase, which makes it a single component, and does not
  refuse one public key registered for two signers. Both rely on the signers and on review of `qms/signers.json`.
- **Only approvals must use SSH at T3.** Requirements approvals and attestations at T3 may be typed (`--method typed`).
- **The signer list is a file.** `./franken signer add` and `./franken signer key` need a terminal and refuse an agent
  actor, and the guard denies agents edits to `qms/signers.json`. The guard is a backstop that reads commands as text:
  it catches the common spellings, not all, and anyone with write access outside Claude Code can still edit the file.
  The gate that cannot be talked around is `./franken check` in CI (the `qms` check, run on `pull_request_target` with
  the base commit's engine, so a pull request cannot rewrite it) and the human signature on the change that covers the
  edit. With `--base`, the check reads the tier, the gates and `qms/signers.json` from the base branch, so a signer
  added on the branch cannot approve the change that adds them.
- **GitHub's part has limits.** The ruleset requires `qms` from GitHub Actions and a code owner's approval for the gate
  files. The admin can bypass it, and one person cannot meet code owner review: GitHub does not count an author's
  approval of their own pull request. Not yet run on GitHub. If a pull request edits the engine, the gate runs the base
  engine's data checks (references, guardrails) and leaves docs-commands, agents-sync, workflows-sync to `tests`.
- **A new key orphans old signatures.** A signer has one key, and verify checks every SSH signature against it.
  Replacing a key that has already signed (`./franken signer key`) makes that signer's earlier SSH signatures fail
  verify until the old public key is put back. On the pull request that replaces it, CI's `./franken verify` step fails
  (it reads the branch's `qms/signers.json`) while the `./franken check --base` step still passes that part (it uses the
  base's keys); once merged, both fail on every later pull request. A lost or retired private key does not stop its
  public key from verifying what it signed, so leave that key registered. This template has no way to give a signer who
  has signed with SSH a second key, and `./franken signer add` refuses an email that is already registered. Use
  `./franken signer key` only for a signer whose key has not signed yet.
- **History can be rebuilt.** A record recomputed from its first event passes verify. Typed signatures inside it would
  be rebuilt too; SSH signatures would not verify. `./franken check --base` catches it against a pushed branch
  (SOP-002).
