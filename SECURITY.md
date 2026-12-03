# Security policy

## Reporting a problem

Please report a security problem privately, not in a public issue. If private vulnerability reporting is turned on for this repository, open its **Security** tab on GitHub and choose **Report a vulnerability**. Say what you found, how to reproduce it, and what it lets someone do.

If it is not turned on, open an issue that asks for a private way to get in touch, and leave the details out of it.

## What counts

frankenrepo is a governance skeleton, so a security problem here is usually a way around its rules. For example:

- a change to a governed file that passes `./franken check --base` in CI without an approved change record covering it;
- a pull request that loosens the rules it is judged by, or that is approved by a signer it adds itself;
- an edit to an existing entry of a change record or of the human record that `./franken check --base` does not catch;
- code from a pull request that runs inside the `qms` gate;
- `./franken ui` saving a file for a request from another site, or saving anything other than a workflow definition or a draft agent.

## Known limits

Some gaps are documented and are not news. The guard reads commands as text and cannot catch all. A typed signature is an attestation, not a proof. A record rewritten from its first entry with every hash recomputed passes `./franken verify`. A repository admin can switch the ruleset off. These and others are listed in the README under [What is enforced, and what is not](README.md#what-is-enforced-and-what-is-not), and in `qms/procedures/SOP-003-signatures-and-approvals.md`.

A way to exploit one of them that those documents do not describe is still worth reporting.

## Supported versions

frankenrepo is at version 0.1.0 and has no release branches. Fixes go to `main`.
