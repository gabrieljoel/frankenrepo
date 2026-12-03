// The vocabulary of the records: every event type and the exact shape of its data.
// A record that does not match its schema is rejected on write and reported on verify.
import { bool, int, list, matching, nullable, oneOf, record, str, text } from './schema.mjs'
import { textProblem } from './text.mjs'

export const TIERS = ['T0', 'T1', 'T2', 'T3']
export const CHANGE_KINDS = ['code', 'docs', 'agent', 'workflow', 'governance', 'content', 'decision', 'infra']
export const SIGNATURE_MEANINGS = ['approval', 'requirements-approval', 'rejection']
export const SIGNATURE_METHODS = ['typed', 'ssh', 'simulated']
export const HUMAN_RECORD_KINDS = ['meeting-transcript', 'typed', 'message', 'document']
export const STATEMENT_ORIGINS = ['transcribed', 'typed', 'typed-to-agent', 'document']

export const ID = {
  change: '^CR-\\d{4,}$',
  humanRecord: '^HR-\\d{4,}$',
  stream: '^(CR|HR)-\\d{4,}$',
  statement: '^HS-\\d{4,}$',
  requirement: '^CR-\\d{4,}\\.R\\d+$',
  evidence: '^CR-\\d{4,}\\.E\\d+$',
  review: '^CR-\\d{4,}\\.V\\d+$',
  signature: '^(CR|HR)-\\d{4,}\\.S\\d+$',
  deviation: '^CR-\\d{4,}\\.D\\d+$',
  clause: '^[a-z0-9-]+:[A-Za-z0-9.()_-]+$',
  actorRef: '^(agent|human|system):[a-z0-9][a-z0-9._-]*$',
  slug: '^[a-z0-9][a-z0-9._-]*$',
  sha256: '^[a-f0-9]{64}$',
}

const SEVERITY_SCALE = [1, 5] // FMEA-style 1 (negligible) to 5 (severe); the same scale rates probability and detectability
const MIN_TITLE = 5
const MIN_REASON = 10
const MIN_REQUIREMENT = 10
const MANIFEST_ENTRY_MIN = 2 // [path, hash], with an optional third field for the file mode (lib/manifest.mjs)

// No control characters in a title (they could redraw the terminal a signer reads); a reason may hold tabs
// and line breaks. lib/changes.mjs refuses them with a plainer message before anything is written.
const PLAIN_LINE = '^[^\\u0000-\\u001f\\u007f-\\u009f]*$'
const PLAIN_TEXT = '^[^\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f]*$'

const manifest = nullable(record({ sha256: matching(ID.sha256), files: int(0) }))
const covers = record({ head: nullable(matching(ID.sha256)), manifest, digest: nullable(matching(ID.sha256)) }, ['digest'])

export const ACTOR_SCHEMA = record(
  {
    kind: oneOf('human', 'agent', 'system'),
    id: matching(ID.slug),
    name: text,
    role: text,
    model: text,
    agent_version: text,
  },
  ['name', 'role', 'model', 'agent_version'],
)

export const EVENT_DATA = {
  // --- change records (CR streams) ---
  'cr.opened': record(
    {
      title: str(MIN_TITLE, { pattern: PLAIN_LINE }),
      kind: oneOf(...CHANGE_KINDS),
      reason: str(MIN_REASON, { pattern: PLAIN_TEXT }),
      requested_by: str(),
      tier: oneOf(...TIERS),
      scope: list(str()),
      sources: list(matching(ID.statement)),
      corrects: nullable(matching(ID.change)),
      external_ref: text,
    },
    ['external_ref'],
  ),
  'scope.changed': record({ add: list(str()), remove: list(str()), reason: str() }),
  'requirement.added': record({
    id: matching(ID.requirement),
    text: str(MIN_REQUIREMENT),
    acceptance: text,
    sources: list(matching(ID.statement)),
    refs: list(matching(ID.clause)),
    priority: oneOf('must', 'should', 'could'),
  }),
  'requirement.retired': record({ id: matching(ID.requirement), reason: str() }),
  'risk.assessed': record(
    {
      method: oneOf('simple', 'fmea'),
      items: list(
        record(
          {
            id: matching('^K\\d+$'),
            hazard: str(),
            cause: text,
            effect: text,
            severity: int(...SEVERITY_SCALE),
            probability: int(...SEVERITY_SCALE),
            detectability: int(...SEVERITY_SCALE),
            mitigation: str(),
            residual: oneOf('low', 'medium', 'high'),
          },
          ['cause', 'effect', 'detectability'],
        ),
      ),
      overall: oneOf('low', 'medium', 'high'),
      rationale: text,
    },
    ['rationale'],
  ),
  'plan.recorded': record({ summary: str(), steps: list(str(), 1), rollback: text, test_strategy: text }),
  'work.recorded': record({ summary: str(), files: list(str()), commit: text }, ['commit']),
  'evidence.added': record(
    {
      id: matching(ID.evidence),
      kind: oneOf('run', 'file', 'inspection'),
      title: str(),
      covers: list(matching(ID.requirement)),
      result: oneOf('pass', 'fail'),
      command: text,
      exit_code: nullable(int()),
      duration_ms: int(0),
      artifact: record({ path: str(), sha256: matching(ID.sha256), bytes: int(0), truncated: bool }, ['truncated']),
      text: text,
      manifest,
    },
    ['command', 'exit_code', 'duration_ms', 'artifact', 'text'],
  ),
  'review.recorded': record(
    {
      id: matching(ID.review),
      role: oneOf('skeptic', 'peer', 'qa', 'director'),
      verdict: oneOf('approve', 'reject', 'comment'),
      reasoning: str(),
      lens: text,
      findings: list(record({ severity: oneOf('blocker', 'major', 'minor', 'info'), claim: str(), proof: text }, ['proof'])),
      manifest,
    },
    ['lens'],
  ),
  signature: record(
    {
      id: matching(ID.signature),
      signer: matching(ID.slug),
      name: str(),
      role: str(),
      meaning: oneOf(...SIGNATURE_MEANINGS),
      method: oneOf(...SIGNATURE_METHODS),
      statement: str(),
      reason: text,
      covers,
      sig: text,
    },
    ['reason', 'sig'],
  ),
  // files: the per-file manifest entries of the scope at release ([path, hash] or [path, hash, flag], see
  // lib/manifest.mjs), so check can tell which released files are still as approved. Older records lack it.
  'cr.closed': record({ outcome: oneOf('released', 'cancelled'), note: text, manifest, commit: text, files: list(list(str(), MANIFEST_ENTRY_MIN)) }, ['commit', 'files']),
  'deviation.recorded': record(
    {
      id: matching(ID.deviation),
      summary: str(),
      severity: oneOf('minor', 'major', 'critical'),
      root_cause: str(),
      detected_by: str(),
      attributed_to: nullable(matching(ID.actorRef)),
      corrective: nullable(matching(ID.change)),
    },
    [],
  ),
  note: record({ text: str() }),

  // --- the human record (HR streams) ---
  'hr.opened': record({
    title: str(MIN_TITLE, { pattern: PLAIN_LINE }),
    kind: oneOf(...HUMAN_RECORD_KINDS),
    occurred_at: nullable(text),
    participants: list(str()),
    note: text,
  }),
  'statement.recorded': record(
    {
      id: matching(ID.statement),
      text: str(),
      speaker: str(),
      at: text,
      lang: text,
      kind: oneOf('directive', 'context'),
      origin: oneOf(...STATEMENT_ORIGINS),
    },
    ['at', 'lang'],
  ),
  'statement.attested': record(
    {
      id: matching(ID.signature),
      ids: list(matching(ID.statement), 1),
      signer: matching(ID.slug),
      name: str(),
      method: oneOf(...SIGNATURE_METHODS),
      statement: str(),
      covers,
      sig: text,
    },
    ['sig'],
  ),
  'statement.withdrawn': record({ id: matching(ID.statement), reason: str() }),
}

// The free-text fields of each event: what a person wrote, and what a person later reads in a terminal or a
// signing prompt. Each is [path, label, lines]: `items[].hazard` reaches into a list of objects, `steps[]` into
// a list of strings; `lines` allows line breaks and tabs. They refuse control and bidi characters on write
// (lib/text.mjs). verify does not apply this, so a record written before the check still verifies.
const LINE = false
const LINES = true
export const FREE_TEXT = {
  'cr.opened': [['title', 'title', LINE], ['reason', 'reason', LINES], ['requested_by', 'requested by', LINE], ['external_ref', 'external reference', LINE]],
  'scope.changed': [['reason', 'scope reason', LINES]],
  'requirement.added': [['text', 'requirement text', LINES], ['acceptance', 'acceptance criteria', LINES]],
  'requirement.retired': [['reason', 'retire reason', LINES]],
  'risk.assessed': [['items[].hazard', 'risk hazard', LINES], ['items[].cause', 'risk cause', LINES], ['items[].effect', 'risk effect', LINES], ['items[].mitigation', 'risk mitigation', LINES], ['rationale', 'risk rationale', LINES]],
  'plan.recorded': [['summary', 'plan summary', LINES], ['steps[]', 'plan step', LINES], ['rollback', 'rollback', LINES], ['test_strategy', 'test strategy', LINES]],
  'work.recorded': [['summary', 'work summary', LINES]],
  'evidence.added': [['title', 'evidence title', LINE], ['command', 'evidence command', LINES], ['text', 'evidence text', LINES]],
  'review.recorded': [['reasoning', 'review reasoning', LINES], ['lens', 'review lens', LINE], ['findings[].claim', 'finding claim', LINES], ['findings[].proof', 'finding proof', LINES]],
  signature: [['name', 'signer name', LINE], ['role', 'signing role', LINE], ['statement', 'signature statement', LINE], ['reason', 'signature reason', LINES]],
  'cr.closed': [['note', 'close note', LINES]],
  'deviation.recorded': [['summary', 'deviation summary', LINES], ['root_cause', 'root cause', LINES], ['detected_by', 'detected by', LINE]],
  note: [['text', 'note', LINES]],
  'hr.opened': [['title', 'title', LINE], ['participants[]', 'participant name', LINE], ['note', 'note', LINES], ['occurred_at', 'occurred at', LINE]],
  'statement.recorded': [['text', 'statement text', LINES], ['speaker', 'speaker name', LINE]],
  'statement.attested': [['name', 'signer name', LINE], ['statement', 'attestation statement', LINE]],
  'statement.withdrawn': [['reason', 'withdraw reason', LINES]],
}

// The values at a FREE_TEXT path.
function valuesAt(data, pathText) {
  let values = [data]
  for (const part of pathText.split('.')) {
    const many = part.endsWith('[]')
    const key = many ? part.slice(0, -2) : part
    values = values.flatMap((value) => {
      const next = value && typeof value === 'object' ? value[key] : undefined
      return many ? (Array.isArray(next) ? next : []) : [next]
    })
  }
  return values
}

// The refusal for the first free-text field of this event that holds a control or bidi character, or null.
export function freeTextProblem(type, data) {
  for (const [pathText, label, lines] of FREE_TEXT[type] ?? []) {
    for (const value of valuesAt(data, pathText)) {
      const problem = textProblem(label, value, { lines })
      if (problem) return problem
    }
  }
  return null
}

// Which stream each event type may appear in, and the event that must open that stream.
export const STREAMS = {
  CR: {
    opener: 'cr.opened',
    types: ['cr.opened', 'scope.changed', 'requirement.added', 'requirement.retired', 'risk.assessed', 'plan.recorded', 'work.recorded', 'evidence.added', 'review.recorded', 'signature', 'cr.closed', 'deviation.recorded', 'note'],
    // A closed record stays open to the facts that can only arrive later.
    afterClose: ['deviation.recorded', 'note'],
  },
  HR: {
    opener: 'hr.opened',
    types: ['hr.opened', 'statement.recorded', 'statement.attested', 'statement.withdrawn'],
    afterClose: [],
  },
}

export const EVENT_VERSION = 1

export const ENVELOPE_SCHEMA = record(
  {
    v: { type: 'integer', enum: [EVENT_VERSION] },
    stream: matching(ID.stream),
    seq: int(1),
    ts: matching('^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$'),
    type: oneOf(...Object.keys(EVENT_DATA)),
    actor: ACTOR_SCHEMA,
    data: { type: 'object' },
    clock: oneOf('simulated'),
    prev: nullable(matching(ID.sha256)),
    hash: matching(ID.sha256),
  },
  ['clock'],
)
