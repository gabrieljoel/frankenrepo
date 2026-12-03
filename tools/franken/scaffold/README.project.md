# {{title}}

Made from {{template}} {{template_version}} on {{date}}. Agents do the work here; a human signs for it.

- **Type:** {{type_label}} (`{{type}}`)
- **Tier:** {{tier}}, {{tier_name}}. {{tier_summary}}

The type, the tier and the files under change control are in `qms/project.json`. What each tier demands is in
`qms/taxonomy.json`. How to work here, for people and agents alike, is in `CLAUDE.md`.

## Start

Two steps come first, once, unless `./franken init` already did them (`./franken signer list` and `git log`
tell you). Register the people who sign, then commit the baseline. {{signers_needed}}

Every signer the tier needs goes into the baseline commit. After it, `qms/signers.json` is a governed file like
the rest, and on a pull request `./franken check --base` counts only signatures by the signers on the base
branch, so a signer added on a branch cannot approve that branch. `./franken init --commit` refuses to commit
a baseline whose signers cannot meet the tier's approval gate. Until the baseline exists, `./franken check`
{{check_before_baseline}}; from then on it measures every change against that commit.

Deciding who may sign is a human act. A person runs `./franken signer add` and `./franken signer key` at their
own terminal: both refuse a process with no terminal or one that declares an agent actor, so an agent cannot
do this step for you. Agents never edit `qms/signers.json`.

```sh
./franken signer add --from-git --role owner     # at tier T3, add --ssh-key <path to .pub>
# at tier T3 only: a second person, as quality, with their own key
./franken signer add --name "<full name>" --email <git email> --role quality --ssh-key <path to .pub>
git add -A && git commit -m "Baseline"
```

If the baseline was committed without a signer the tier needs, no pull request can fix that, because each one
is judged by the signers on the base branch. The repository admin commits the missing signers to
`qms/signers.json` (with `./franken signer add`) directly on the default branch, once, past the ruleset.
That commit is the one step outside the gate.

Then:

```sh
./franken status                 # what needs attention now
./franken signer list            # who may sign
./franken help                   # every command
```

Before you edit a governed file, open a change for it:

```sh
./franken open --title "<what>" --reason "<why>" --scope code/src/<file>
./franken status CR-0001         # what the change still needs, and the next command
```

## Layout

| Folder | Holds |
|---|---|
| `qms/` | The quality system: procedures, controls, references, and the records the engine writes. Map: `qms/README.md` |
| `org/` | The agents and their departments. `.claude/agents/` is built from it |
| `workflows/` | Workflow definitions. `.claude/workflows/` is built from them |
| `wiki/` | The project's wiki, kept with the claude-obsidian plugin |
| `code/` | The product code. See `code/README.md` |
| `tools/franken/` | The engine behind `./franken` |

## Checks

```sh
npm test                         # the engine's own tests
npm run test:code                # the product code's tests (code/test/)
./franken verify                 # every hash chain and config file; lines cut from the end need check --base
./franken check                  # verify, plus: every changed governed file is covered by a change
```

CI runs the same checks on every pull request (`.github/workflows/`). The gate takes its policy from the base
branch, not from the pull request: the tier, the gates, the governed paths and the signers are read from the
base branch's `qms/project.json`, `qms/taxonomy.json` and `qms/signers.json`, so a change to them applies only
once it is merged. The gate job runs the engine from the base branch against the pull request's files and does
not run the pull request's code. Until the first real pull request runs on GitHub, this setup is unproven.

## What guards this

Inside Claude Code, hooks (`.claude/settings.json`) are a backstop that reads each edit and each shell command
as text. They catch the common spellings: hand edits to the records, to generated files and to
`qms/signers.json`, edits to governed files with no change ready for work (as the tier's edit guard says), signing commands from an agent. They
cannot catch all: a write made by an interpreter or a script file, or a command spelled in a way they do not
read, gets through. The gate that cannot be talked around is `./franken check` in CI (run from the base branch on
`pull_request_target`), which checks coverage and append-only history against the base branch, and the human
signature.
