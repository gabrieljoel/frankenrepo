// Where a control is enforced. A control in qms/controls.json points at one of these names, so
// "enforced" always means a place someone can go and read: a gate, a rule in the engine, a check,
// a hook, a GitHub setting, or a written procedure that people follow.
import fs from 'node:fs'
import { DIRS, at } from './paths.mjs'

export const ENFORCEMENT_POINTS = {
  // Gates: a change cannot pass until the gate is done (lib/gates.mjs, per tier in qms/taxonomy.json).
  'gate:record': 'A change record needs a title, a kind and a reason to exist at all.',
  'gate:requirements': 'Requirements with acceptance criteria, traced and attested as the tier demands.',
  'gate:requirements_approval': 'A human signs the requirements before any work is recorded.',
  'gate:risk': 'A risk assessment, redone when the requirements change.',
  'gate:plan': 'A plan with a rollback, redone when the requirements change.',
  'gate:implementation': 'The work that was done is written down; files listed must be in scope.',
  'gate:evidence': 'Passing evidence for the current content, covering every requirement.',
  'gate:review': 'Approval from a reviewer who did not do the work, with no open rejection.',
  'gate:approval': 'Human signatures in the roles the tier names, on exactly the content that was verified.',

  // Rules built into the engine (lib/).
  'engine:hash-chain': 'Each event carries the hash of the one before. verify detects an edited or reordered event and one removed from the middle; events cut from the end are caught only by check --base.',
  'engine:append-only-write': 'The engine only appends, and a closed record accepts nothing but deviations and notes.',
  'engine:manifest-binding': 'From T1, evidence, reviews and signatures record a hash of the files in scope and go out of date when a file changes. At T0 nothing is bound to file content.',
  'engine:human-only-signing': 'Signing and attesting need an interactive terminal and a registered, active signer.',
  'engine:signature-binding': 'A signature covers the head of the record and is refused if the record moved while it was being made.',
  'engine:ssh-signature': 'A signature made with an SSH key is checked against the public key registered for the signer.',
  'engine:independent-review': 'Whoever recorded work on a change cannot review it; a rejection needs a finding.',
  'engine:evidence-execution': 'The engine runs the command itself and stores its output, exit code and a hash of the log.',
  'engine:scope-check': 'Work can only be recorded on files inside the scope of the change.',
  'engine:tier-floor': 'A project cannot declare a tier below what its type and classification require, and a change cannot ask for less than the project.',
  'engine:actor-attribution': 'Every event names who wrote it; an agent that did not say who it is gets flagged.',
  'engine:simulation-marking': 'Events written with a pinned clock and simulated signatures are marked, and rejected outside a demo project.',
  'engine:reference-resolution': 'A requirement or a control can only cite a clause that exists in the reference library.',
  'engine:statement-attestation': 'A statement someone else wrote down stays unattested until a registered signer attests it at a terminal. The engine does not check that the signer is the person who said it.',
  'engine:deviation-record': 'A deviation is recorded against the change it was found in, with its cause and, when known, the change that corrects it.',

  // Checks run by `./franken check`, locally and in CI.
  'check:verify': 'Every record\'s hash chain holds and every config file is well-formed. Events cut from the end of a record are caught by check:append-only.',
  'check:coverage': 'Every changed governed file falls inside the scope of a change, approved before merge. With --base, the tier, gates, governed paths and signers come from the base branch, so a branch cannot loosen them. In CI it runs with the base branch\'s engine.',
  'check:append-only': 'Nothing already recorded on the base branch was rewritten or deleted.',
  'check:docs-commands': 'Every engine command named anywhere in the repo exists, with the options shown.',
  'check:agents-sync': 'The Claude Code agents match the definitions in org/agents.',
  'check:workflows-sync': 'The Claude Code workflow scripts match the definitions in workflows.',
  'check:guardrails': 'The Claude Code hooks and deny rules are in place and point at files that exist.',

  // Claude Code hooks (tools/franken/hooks/, wired in .claude/settings.json).
  'hook:guard': 'Denies agents hand edits and shell writes to the records, qms/signers.json and generated files; applies the tier\'s edit_guard to governed files; denies the human-only commands (signing, attesting, signer add and signer key), commands that throw away uncommitted work where edit_guard warns or blocks, and an engine command that writes without naming its actor. It reads commands as text: a script file is not read, and code given to an interpreter is scanned only for the record folders, qms/signers.json and the human-only commands.',
  'hook:usage': 'Records how much each agent worked.',
  'hook:session-start': 'Shows each new session what needs attention.',

  // GitHub settings shipped in .github/.
  'github:ruleset': 'The default branch only changes by pull request, with the qms and tests checks from GitHub Actions required.',
  'github:codeowners': 'The gate files (CI, the engine, the policy files) name their owners, and the ruleset requires their review.',
  'github:ci': 'On every pull request the qms check runs the base branch\'s engine against the pull request\'s tree (pull_request_target), and a separate workflow runs the tests.',
  'github:pull-request-template': 'A pull request names its change record.',
}

// Which prefixes each kind of enforcement may use.
const KIND_PREFIXES = {
  engine: ['gate:', 'engine:'],
  ci: ['check:'],
  hook: ['hook:'],
  github: ['github:'],
  procedure: ['sop:'],
}
const SOP_POINT = /^sop:(SOP-\d{3})$/

export function procedureIds(root) {
  const dir = at(root, DIRS.procedures)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).map((name) => /^(SOP-\d{3})[-.]/.exec(name)?.[1]).filter(Boolean)
}

// Returns [{ code, message }] for a control's enforced_by. `sopIds` is the list of procedures on disk.
export function enforcementProblems(enforcedBy, sopIds = []) {
  const problems = []
  const { kind, where } = enforcedBy ?? {}
  if (typeof where !== 'string') return problems
  const sop = SOP_POINT.exec(where)
  if (sop) {
    if (!sopIds.includes(sop[1])) problems.push({ code: 'unknown-sop', message: `points at ${sop[1]}, which is not in ${DIRS.procedures}/` })
  } else if (!(where in ENFORCEMENT_POINTS)) {
    problems.push({ code: 'unknown-enforcement', message: `"${where}" is not an enforcement point (see tools/franken/lib/enforcement.mjs)` })
  }
  const prefixes = KIND_PREFIXES[kind]
  if (prefixes && !prefixes.some((prefix) => where.startsWith(prefix))) problems.push({ code: 'enforcement-kind', message: `kind "${kind}" does not match "${where}" (a ${kind} control points at ${prefixes.join(' or ')}...)` })
  return problems
}
