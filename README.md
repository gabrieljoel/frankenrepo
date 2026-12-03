# frankenrepo

A repo skeleton for work that agents do and humans sign for.

One folder holds a QMS (change control, approvals, written procedures), an LLM wiki, an org of agents, workflows and the code. A small engine, `./franken`, enforces the rules: no work before the change is defined, no approval without evidence of exactly the files being approved (and from T2, an independent review of them), and no signature from anyone but a human. The same skeleton serves a hobby project and a regulated one. What changes is the tier.

It is a skeleton, not a certified quality system. Read "What is enforced, and what is not" before you rely on it.

## Layout

```text
frankenrepo/            start Claude Code here
├── qms/                the QMS: procedures, taxonomy, controls, references, and the records
│   ├── procedures/     nine SOPs (change control, signatures, deviations, agents, ...)
│   ├── change-control/ change records and their evidence (written by the engine)
│   └── human-record/   what humans said, word for word (written by the engine)
├── wiki/               the LLM wiki (a claude-obsidian vault; the vault root is this folder)
├── org/                departments and agents, as JSON
├── workflows/          workflow definitions, as JSON
├── code/               the product code
├── tools/franken/      the engine: rules, CLI, checks, hooks, control room, tests
├── .claude/            hooks and permissions, plus agents and workflows compiled from the JSON
└── .github/            pull request rules, CI, owners
```

`CLAUDE.md` has the rules for working here and a table of which file owns what. `qms/README.md` maps the QMS.

## A tour in five minutes

Needs Node 20 or later and git. Nothing to install.

```bash
./franken status                 # what needs attention now
./franken demo --open            # a simulated company: 12 weeks, 30 changes, opened in the control room
./franken dashboard --open       # the control room for this repo
./franken help                   # every command
npm test                         # the engine's tests
```

The control room is one HTML file that opens offline. It shows what waits for you, each change's gates, the trace from what a human said to the evidence that proves it, who signed what, which agents get rejected, and where the effort goes over time. `./franken ui --open` serves the same page locally with a workflow builder (a plus button inserts a step) and a form that drafts a new agent. It saves a governed file only under the edit guard's rule: where the guard warns or blocks, only when an open change that is ready for work covers it.

A change, start to finish, at tier T2. Run it in a throwaway project, not in this template, whose records hold its own build:

```bash
./franken init ../try-franken --name try-franken --type client-product --owner-from-git
cd ../try-franken                # a new project at T2, with empty records
export FRANKEN_MODEL=claude-sonnet-5-5
export FRANKEN_ACTOR=agent:chief-of-staff
./franken human new --title "The owner's request" --kind message
./franken human add HR-0001 --text "Greet the visitor by name." --speaker "The owner" --origin typed-to-agent
export FRANKEN_ACTOR=agent:implementer
./franken open --title "Greet the visitor" --reason "The owner asked for it." --scope code/src/greeting.mjs --source HS-0001
./franken req add CR-0001 --text "The page greets the visitor by name." --acceptance "A test shows the greeting." --source HS-0001
./franken risk CR-0001 --item "hazard=The greeting is wrong; severity=2; probability=2; mitigation=A test checks it"
./franken plan CR-0001 --summary "Write it behind a test." --step "write" --step "test" --rollback "Revert the commit."
# ...edit code/src/greeting.mjs...
./franken work CR-0001 --summary "Wrote the greeting." --files code/src/greeting.mjs
./franken evidence run CR-0001 --covers R1 -- "npm run test:code"
FRANKEN_ACTOR=agent:skeptic ./franken review CR-0001 --verdict approve --reasoning "Read the file and re-ran the test."
# The human step: sign refuses a process that declares an agent actor, so drop it first
unset FRANKEN_ACTOR FRANKEN_MODEL
./franken sign CR-0001           # a human, at a terminal, types their full name
./franken close CR-0001
```

At T3 every risk also needs `detectability=<1-5>` (FMEA, SOP-005). The lines before `unset` stand in for agents; in real use they run in a Claude Code session, and the human signs in their own terminal, where `FRANKEN_ACTOR` is not set.

At any point `./franken status CR-0001` shows which gates are done, what is missing, and the next command.

## The four tiers

| Tier | For | What a change must show |
|---|---|---|
| T0 Sandbox | Running the lights at home | A reason, the work, one check. No approval |
| T1 Standard | A personal site and its posts | Requirements with acceptance criteria, evidence for each, one human approval |
| T2 Controlled | A client product, an AI system | T1, plus trace to a human statement or a clause, risk and plan before work, executed evidence, an independent review |
| T3 Regulated | A GxP computerized system | T2, plus attested sources, signed requirements, an FMEA-style risk assessment, and two different people signing with SSH keys |

This table is a summary of `qms/taxonomy.json`. The tiers, the project types and the classification questions are defined once, in `qms/taxonomy.json`, and the engine reads its gates from that file. If the two disagree, the file is right. `./franken classify` works out the tier a project needs.

## Make a new project

```bash
./franken init ../porch-lights --name porch-lights --type home-automation
./franken init ../batch-review --name batch-review --type gxp-system --owner-from-git --ssh-key ~/.ssh/id_ed25519.pub
```

`--owner-from-git` registers you as the owner who signs, so it needs an interactive terminal and refuses a process that declares an agent actor. At T3 approvals are signed with an SSH key, so the owner needs `--ssh-key` there. The new project gets the engine, the procedures, the references, the org, the workflows, the hooks and the GitHub rules, with clean records and its own `qms/project.json`. Its README says what to do next.

**Every signer the tier needs goes into the baseline commit.** On a pull request, `./franken check --base` counts only signatures by signers already in `qms/signers.json` on the base branch, so a pull request cannot add the people who approve it. The first signers therefore have to be in the first commit: register them before `--commit` (`--owner-from-git`, with `--ssh-key` at T3; a second person with `./franken signer add`), and `init --commit` refuses to commit a baseline whose signers cannot meet the tier's approval. If a project was committed without them, the way out is one commit outside the gate: the repository admin registers the missing signers at their own terminal (`./franken signer add`), commits `qms/signers.json` directly on the default branch, once, and pushes it past the ruleset (by switching the ruleset off for that push, or applying it only afterwards). That commit is the one step no change record covers; say so in the commit message. Every later edit to the signers goes through a change and a pull request (SOP-003).

To put the GitHub rules in place, replace `@OWNER_HANDLE` in `.github/CODEOWNERS` (or pass `--github <handle>` to `init`), push, and apply the ruleset with `tools/github/apply-ruleset.sh --apply`.

## What is enforced, and what is not

Enforced by the engine and its checks:

- The order of work for each tier, and every refusal says what is missing.
- From T1, evidence, reviews and signatures are bound to a hash of the files in scope. Change a file and they go out of date. At T0 nothing is bound (`manifest_binding` in `qms/taxonomy.json`), so a file edited after its check still closes.
- A reviewer cannot be an author. A rejection needs a finding. It belongs to its reviewer and its lens (a review with no lens is its own lens), and it stands until that reviewer records a later approve or reject in the same lens: new work, an edit, a comment, another reviewer's approval or the same reviewer's verdict in another lens does not clear it. Approvals are counted the same way, by the latest verdict per reviewer and lens. A standing rejection blocks approval at every tier, including tiers where no review is required.
- After a human rejection, only evidence and reviews recorded after the first work entry that follows the rejection count.
- Records are hash-chained and append-only. `./franken verify` finds an edited or reordered entry and one removed from the middle. Entries cut from the end of a record leave a shorter chain that still verifies: only `./franken check --base origin/main` catches them. It also proves nothing already recorded was rewritten, and that every changed governed file is covered by a change.
- Agent and workflow files in `.claude/` match their JSON definitions, and every `./franken` command written anywhere in the repo exists.
- A workflow gate step is an agent's report of what `./franken gate` printed. The workflow accepts it only when the agent ran the exact command and the exit code and `ok` agree, and counts a review only once the engine recorded it. The engine checks every rule again at each write and at `./franken sign`. At T3 a workflow stops at its requirements-approval step; sign it, then run the workflow again with the change id.

Inside Claude Code sessions started in this folder, hooks add a backstop: the guard reads each edit and each shell command as text before it runs. It catches the common spellings of: a hand edit to a record, to a generated file or to `qms/signers.json` (denied to agents at every tier); an edit to a governed file without a change that is ready for work (blocked at T2 and T3, a warning at T1); a shell command that deletes, moves or overwrites a governed folder, where a glob or brace operand counts as the folder it expands in; a command that throws away uncommitted work across the tree, such as `git reset --hard`, `git stash` or `git checkout-index -f -a`, denied to agents where the edit guard warns or blocks; the signing commands, `signer add` or `signer key` run by an agent; an `--out` aimed at a protected path; and a write that does not name its actor. When it cannot judge a write (its config unreadable, input too large to read) it denies it. It cannot catch all: a write made by an interpreter or a script file (`node -e`, `python`, a script you run), or a command spelled in a way it does not read, gets through, as does any edit made outside Claude Code.

The gate that cannot be talked around is `./franken check` in CI (the `qms` check, run from the base branch) and the human signature, within the limits listed below. On every pull request the `qms` check (in `.github/workflows/qms.yml`) runs `./franken verify` and `./franken check --base <base commit> --require approved`: every record verifies, nothing already recorded was rewritten, and every changed governed file is covered by an approved change. With `--base`, the check takes its rules from the base branch: the tier, gates, governed paths, demo flag and signers come from `qms/project.json`, `qms/taxonomy.json` and `qms/signers.json` as they are there, so a pull request cannot lower its own tier, un-govern a path or be approved by a signer it adds. A change to one of those files is judged by the base's rules and takes effect once it is merged. At T0 an uncovered or unapproved file is only a warning, so there the check passes a pull request with no change record at all, edits to the engine included (SOP-001). `./franken signer add` and `./franken signer key` are run by a person at their own terminal: they refuse a process with no terminal or one that declares an agent actor.

What keeps a pull request from rewriting that gate:

- **The gate comes from the base branch.** The workflow runs on `pull_request_target`, so GitHub takes `qms.yml` from the default branch, not from the pull request. It checks out the base commit's engine and runs it against the pull request's files with `FRANKEN_ROOT`. A pull request that edits `tools/franken/`, `./franken` or `qms.yml` is judged by the engine and the workflow as they are on the base, and those edits are governed files that need an approved change like any other.
- **The pull request's code never runs in the gate.** The job reads the pull request's files as data: no `npm install`, no script from the pull request, no extra check from its `tools/franken/checks/` (the engine loads those only from its own folder), a read-only token kept out of git's config, no secrets, no cache. The file says why, step by step. The tests, which do run the pull request's code, are a separate `tests` workflow on `pull_request` with no secrets. When a pull request changes the engine, the base engine still runs its data checks against it (`references`: the reference library's verification marks; `guardrails`) and skips, with a warning, the checks that compare a tree with its own engine (`docs-commands`, `agents-sync`, `workflows-sync`); the `tests` workflow runs those with the branch's own engine.
- **One exception, said loudly.** If the base branch has no engine at all, the gate falls back to the pull request's own engine, only for a pull request from this repository (never a fork), with a warning on the run that the gate proves nothing until the engine is on the base branch.
- **The required check is pinned to GitHub Actions.** The ruleset requires `qms` and `tests` from the GitHub Actions app (`integration_id` 15368, the id `GET /apps/github-actions` returns), so a status posted through the API or by another app does not count.
- **Code owners review the gate.** The ruleset requires a code owner's approval for a pull request that touches `/.github/`, `/tools/`, `/franken`, `/package.json` or the policy files in `qms/` (`.github/CODEOWNERS`, read from the base branch).

What does not protect it:

- **A sibling workflow.** A pull request can add a workflow on `pull_request` with a job named `qms` or `tests`. It reports from the GitHub Actions app too, and GitHub's documentation does not say whether a passing job of the same name hides the real gate's failure. Code owner review of `/.github/` is what stops this, so it only works with a real handle in `CODEOWNERS` and the ruleset applied as shipped. A project with one person cannot meet code owner review (GitHub does not count an author's approval of their own pull request); `apply-ruleset.sh --no-code-owner-review` turns it off and leaves this hole open.
- **The admin.** A repository admin can switch the ruleset off, edit it, or push past it. Nobody is on its bypass list, but the admin can add themselves. The ruleset protects the branch from everyone else, not from its admin.
- **What GitHub has not shown yet.** None of this has run on GitHub. The engine side was run locally: the base engine against a pull request tree in another folder, with an engine edit and a planted check on the branch (`tools/franken/test/fix-ci-policy.test.mjs`). That the `qms` check from `pull_request_target` reports on the pull request and satisfies the ruleset, and that `actions/checkout` accepts the two base-repository checkouts, needs one real pull request.

Not proven, and said so in `qms/procedures/SOP-003-signatures-and-approvals.md`:

- A typed signature is an attestation, not a proof. A process with write access could append one, and the terminal check can be met by a pseudo-terminal. SSH signatures (required at T3) are the independent check. A review on GitHub is another: the shipped `.github/rulesets/main.json` requires a code owner's approval for pull requests that touch the gate, and no approving review for other paths unless you apply it with `--approvals` (`tools/github/apply-ruleset.sh --approvals 1 --apply`; the script's header says what it sets).
- A record rewritten from its first entry with every hash recomputed passes `verify`. Only the comparison with the base branch, or an SSH signature, catches it.
- The reference library was checked against public pages by an agent. No clause has been checked by a human against the licensed text: `./franken refs list --unverified`.
- The compiled workflow scripts were run against stub agents in tests, not in the Claude Code workflow runtime. The hooks were tested on simulated input, not in a live session. The CI workflows and the GitHub ruleset have not run on GitHub (see the gate above).

## Credits

The wiki layer is a vault in the format of the claude-obsidian plugin by AgriciDaniel (MIT), created with that plugin's own commands.
