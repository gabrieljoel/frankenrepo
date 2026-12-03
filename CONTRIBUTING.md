# Contributing to frankenrepo

Thanks for looking. Questions, bug reports, ideas and pull requests are all welcome.

This repo runs on its own rules, so contributing works a little differently from most projects. The rules are in [CLAUDE.md](CLAUDE.md). Claude Code reads that file at the start of every session here, and people can read it too. This page only says how the rules apply to a contribution.

## Before you start

- You need Node 20 or later and git. There is nothing to install.
- `npm test` runs the engine's tests. `./franken check` must pass before you hand work over.
- For anything bigger than a typo, open an issue first, so the change is agreed before the work starts. The **Change request** issue template asks for what and why.

## A change to a governed file needs a change record

Which files are governed is listed in `qms/project.json` (`governed`). The engine, the procedures, the org, the workflows, `README.md` and `CLAUDE.md` are among them. A pull request that changes a governed file delivers a change record that covers it, written by the engine:

1. Open one before you edit: `./franken open --title "<what>" --reason "<why>" --scope <path>`. Keep the scope narrow.
2. `./franken status <change id>` lists what the change still needs and the next command. This repo is at tier T2: requirements, risk and a plan come before work, then executed evidence and an independent review.
3. Record what you did with `./franken work` and run your checks with `./franken evidence run`.
4. Open the pull request. Its template asks for the change id. A reviewer who did not do the work reviews it, and a maintainer signs. On a pull request `./franken check --base` counts only signers already in `qms/signers.json` on the base branch, so a pull request cannot add the people who approve it.

New to the engine? Open the pull request anyway and say so. The change record can be worked out together.

Two things are never edited by hand: the records (`qms/change-control/`, `qms/human-record/`, `qms/telemetry/`) and the generated files (`.claude/agents/`, `.claude/workflows/`). Change the JSON in `org/` or `workflows/` and rebuild instead.

## When an agent does the work

An agent says who it is (`FRANKEN_ACTOR=agent:<id>`, `FRANKEN_MODEL=<model id>`) and never signs. Signatures (approvals and rejections) and attestations are made by a person at a terminal. CLAUDE.md has the details.

## Working on the engine

No dependencies, and ES modules. A new command or check can be a new file in `tools/franken/commands/` or `tools/franken/checks/`, and nothing else has to change. The section "Working on the engine" in CLAUDE.md has the conventions.

## Security problems

Please do not open a public issue. [SECURITY.md](SECURITY.md) says how to report one privately.

## License

By contributing, you agree that your contribution is licensed under the MIT license in [LICENSE](LICENSE).
