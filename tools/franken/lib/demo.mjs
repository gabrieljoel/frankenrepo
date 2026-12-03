// Demo: a simulated project, about twelve weeks and thirty changes of it, for trying the control room and the
// commands without touching a real record. A fictional GMP site builds a batch record review assistant at tier
// T3: engineering builds it, quality writes the continuity and validation documents, marketing launches it and
// CRM starts selling. Along the way changes are rejected, a released change turns out wrong and is corrected,
// the content writer's instructions are refined after two rejections and it then passes first time, and some
// changes are left waiting for a signature.
//
// Everything here is invented: the people, the site, the signatures ("simulated") and the clock (pinned, so
// every event is marked "simulated"). verify accepts both only because qms/project.json says "demo": true.
// The same inputs write the same records, except the run times the engine measures for each evidence run.
import fs from 'node:fs'
import path from 'node:path'
import { buildAgents } from './agents.mjs'
import {
  addEvidenceRun,
  addRequirement,
  assessRisk,
  cancelChange,
  closeChange,
  openChange,
  recordDeviation,
  recordPlan,
  recordReview,
  recordWork,
  simulateSignature,
} from './changes.mjs'
import { SCHEMA_IDS, clauseIndex, loadAgents, loadReferences } from './config.mjs'
import { addStatement, openHumanRecord, simulateAttestation } from './human.mjs'
import { DIRS, FILES, at } from './paths.mjs'
import { TEMPLATE_ROOT, copyBaseline } from './init.mjs'
import { addUsage } from './telemetry.mjs'
import { fail, readJson, readJsonIf, writeJson } from './util.mjs'
import { ENGINE } from './version.mjs'
import { buildWorkflows } from './workflows.mjs'

export const DEFAULT_WEEKS = 12
// The story is written for twelve weeks. Other lengths move when each change starts; a change takes as long as
// it takes. Below eight weeks the refined writer's first draft would land before its refinement is released.
export const MIN_WEEKS = 8
export const MAX_WEEKS = 52
const STORY_WEEKS = 12

const START = Date.parse('2026-06-01T08:00:00.000Z') // a Monday, pinned so every run writes the same dates
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const DAYS_PER_WEEK = 7
const WEEK_MS = DAYS_PER_WEEK * DAY_MS
const END_BEFORE_WEEK_ENDS_MS = 2 * DAY_MS // the demo's "now" is the Saturday of its last week
const MIDWEEK_DAYS = 2 // usage is dated on the Wednesday of each week
const DATE_LENGTH = 10

// Agent effort per week, in tokens. The share each department gets moves from build to launch (see `share`).
const WEEKLY_TOKENS = 2_600_000
const INPUT_SHARE = 0.8
const TOKENS_PER_TOOL_CALL = 9_000
const LEAD_WEIGHT = 1.5 // the first agent listed in a department carries a little more than the rest
const BASE_RUNS = 3
const RUN_CYCLE = 3

const PROJECT = {
  name: 'demo-batch-review',
  title: 'Batch record review assistant (simulated)',
  description: 'A simulated project made by ./franken demo. The people, the site, the signatures and the clock are invented.',
  type: 'gxp-system',
  stage: 'launch',
}
// Demo content lives in these folders as well as the template's governed ones.
const DEMO_GOVERNED = ['content/**', 'docs/**']
// What the demo takes from the template: enough for the control room to show the real QMS, org and workflows,
// and for ./franken check to judge it as it judges a real project. The org and the workflows are compiled into
// .claude/, and a project with .claude/ must have its hooks settings and the hooks they run (checks/guardrails.mjs),
// so the demo carries the engine and the settings as a project made by ./franken init does.
const DEMO_BASELINE = {
  files: ['franken', 'qms/README.md', FILES.taxonomy, FILES.controls, '.claude/settings.json'],
  dirs: ['tools', DIRS.procedures, DIRS.references, DIRS.org, DIRS.workflows],
}

// Fictional people. Example.test addresses can never reach anyone.
const SIGNERS = [
  { id: 'nora', name: 'Nora Vidal', email: 'nora@example.test', roles: ['owner'], status: 'active' },
  { id: 'tomas', name: 'Tomás Rey', email: 'tomas@example.test', roles: ['quality'], status: 'active' },
  { id: 'clara', name: 'Clara Ibáñez', email: 'clara@example.test', roles: ['quality'], status: 'active' },
]
const OWNER = 'nora'

// Who acts in the story, and in which department. The template's org/ wins where it defines the agent.
const CAST = {
  'chief-of-staff': 'executive',
  'wiki-librarian': 'executive',
  'eng-director': 'engineering',
  'requirements-analyst': 'engineering',
  implementer: 'engineering',
  'test-engineer': 'engineering',
  'quality-director': 'quality',
  'risk-analyst': 'quality',
  'continuity-planner': 'quality',
  'reference-librarian': 'quality',
  skeptic: 'quality',
  'fact-checker': 'quality',
  'marketing-director': 'marketing',
  'content-writer': 'marketing',
  'image-designer': 'marketing',
  'video-producer': 'marketing',
  'crm-director': 'crm',
  'outreach-specialist': 'crm',
}
const DEFAULT_VERSION = '1.0.0'

// Who usually does what, per kind of work. A story can name someone else for one step.
const TEAMS = {
  engineering: { opener: 'requirements-analyst', planner: 'eng-director', builder: 'implementer', prover: 'test-engineer', reviewer: 'skeptic', lens: 'correctness', closer: 'eng-director' },
  quality: { opener: 'quality-director', planner: 'quality-director', builder: 'continuity-planner', prover: 'test-engineer', reviewer: 'skeptic', lens: 'process', closer: 'quality-director' },
  marketing: { opener: 'marketing-director', planner: 'marketing-director', builder: 'content-writer', prover: 'marketing-director', reviewer: 'fact-checker', lens: 'claims', closer: 'marketing-director' },
  crm: { opener: 'crm-director', planner: 'crm-director', builder: 'outreach-specialist', prover: 'crm-director', reviewer: 'fact-checker', lens: 'claims', closer: 'crm-director' },
}
const RISK_AGENT = 'risk-analyst'

// Default waits between steps, in hours. Humans are slower than agents: that is what the Audit view measures.
const WAIT = { requirement: 1, requirementsApproval: 20, risk: 2, plan: 1, work: 24, rework: 6, evidence: 2, review: 4, signature: 26, secondSignature: 3, close: 1, cancel: 30 }

// Share of weekly agent effort per department, moving from build to launch over the demo.
function share(progress) {
  return {
    engineering: 0.72 - 0.42 * progress,
    quality: 0.16 - 0.03 * progress,
    marketing: 0.05 + 0.3 * progress,
    crm: 0.03 + 0.14 * progress,
    executive: 0.04 + 0.01 * progress,
  }
}

// ---------------------------------------------------------------------------------------------------------
// Evidence: each run is a real check on the file the change touched, so a pass or a fail is earned

const SAFE_TEXT = /^[A-Za-z0-9 _.,:()=>%|/[\]{}+-]+$/ // no quotes, backslashes or $: the text sits inside a shell string

function checkCommand(file, { has, lacks }) {
  const needle = has ?? lacks
  if (!SAFE_TEXT.test(needle) || !SAFE_TEXT.test(file)) fail('demo', `Demo check "${needle}" on ${file} has characters that cannot go inside a shell string.`)
  const pass = has !== undefined ? '0 : 1' : '1 : 0'
  return `node -e "process.exit(require('fs').readFileSync('${file}', 'utf8').includes('${needle}') ? ${pass})"`
}

// ---------------------------------------------------------------------------------------------------------
// The story as data: each change is a chain of steps, each step a wait and an action

class Story {
  constructor(key, team, week, day) {
    this.key = key
    this.team = TEAMS[team]
    this.day = week * DAYS_PER_WEEK + day
    this.offset = 0
    this.steps = []
  }

  step(hours, action) {
    this.offset += hours * HOUR_MS
    this.steps.push({ offset: this.offset, action })
    return this
  }

  open({ title, reason, kind = 'code', file, sources = [], corrects = null, by }) {
    this.file = file
    return this.step(0, (w) => {
      w.ids[this.key] = openChange(w.as(by ?? this.team.opener), { title, reason, kind, scope: [file], sources: w.hs(sources), corrects: corrects ? w.ids[corrects] : null }).id
    })
  }

  req({ text, acceptance, sources, topic, by }) {
    return this.step(WAIT.requirement, (w) => addRequirement(w.as(by ?? this.team.opener), w.ids[this.key], { text, acceptance, sources: w.hs(sources), refs: w.refsFor(topic) }))
  }

  approveRequirements(signer = OWNER, hours = WAIT.requirementsApproval) {
    return this.step(hours, (w) => simulateSignature(w.system, w.ids[this.key], signer, { meaning: 'requirements-approval' }))
  }

  risk({ hazard, cause, effect, severity, probability, detectability, mitigation }) {
    return this.step(WAIT.risk, (w) => assessRisk(w.as(RISK_AGENT), w.ids[this.key], { items: [{ hazard, cause, effect, severity, probability, detectability, mitigation, residual: 'low' }] }))
  }

  plan({ summary, steps, rollback, test }) {
    return this.step(WAIT.plan, (w) => recordPlan(w.as(this.team.planner), w.ids[this.key], { summary, steps, rollback, test_strategy: test }))
  }

  work(content, summary, { by, hours = WAIT.work } = {}) {
    return this.step(hours, (w) => {
      w.write(this.file, typeof content === 'function' ? content(w) : content)
      recordWork(w.as(by ?? this.team.builder), w.ids[this.key], { summary, files: [this.file] })
    })
  }

  prove(check, title, { by, hours = WAIT.evidence } = {}) {
    return this.step(hours, (w) => addEvidenceRun(w.as(by ?? this.team.prover), w.ids[this.key], { command: checkCommand(this.file, check), covers: ['R1'], title }))
  }

  review(verdict, reasoning, { findings = [], by, hours = WAIT.review } = {}) {
    return this.step(hours, (w) => recordReview(w.as(by ?? this.team.reviewer), w.ids[this.key], { verdict, reasoning, findings, lens: this.team.lens }))
  }

  sign(signer, { meaning = 'approval', reason, hours = WAIT.signature } = {}) {
    return this.step(hours, (w) => simulateSignature(w.system, w.ids[this.key], signer, { meaning, ...(reason ? { reason } : {}) }))
  }

  // Both approval roles at T3: the owner first, then someone from quality a little later.
  approve(quality = 'tomas') {
    return this.sign(OWNER).sign(quality, { hours: WAIT.secondSignature })
  }

  close(note = '') {
    return this.step(WAIT.close, (w) => closeChange(w.as(this.team.closer), w.ids[this.key], { note }))
  }

  cancel(reason, hours = WAIT.cancel) {
    return this.step(hours, (w) => cancelChange(w.as(this.team.closer), w.ids[this.key], { reason }))
  }

  then(hours, action) {
    return this.step(hours, action)
  }
}

const story = (key, team, week, day) => new Story(key, team, week, day)

// What the humans said. Each record is written by an agent and, except the last, attested by the owner.
const HUMAN_RECORDS = [
  {
    key: 'kickoff',
    week: 0,
    day: 0,
    by: 'requirements-analyst',
    title: 'Kickoff call with the site QA lead',
    kind: 'meeting-transcript',
    participants: ['Nora Vidal', 'Tomás Rey'],
    note: 'Auto-transcribed and checked against the recording. Small talk left out.',
    attest: true,
    statements: {
      fields: 'The reviewer must see every field of the batch record without opening the PDF.',
      import: 'Records come from the site export every night. Nobody should retype them.',
      deviations: 'No deviation can be missed at release. List them all on one screen.',
      signature: 'Release needs an electronic signature that says who signed, when, and what it means.',
      audit: 'Every edit a reviewer makes has to be in an audit trail we can show an inspector.',
      access: 'Only reviewers who are trained and qualified can release a batch.',
      limits: 'Anything outside the specification limits must be flagged before the reviewer signs.',
      shifts: ['We run two shifts, so reviews pile up overnight.', 'context'],
      handover: 'The night shift needs to leave a note for the day shift on each open review.',
      speed: 'A 400-page record has to open in a few seconds or nobody will use it.',
      continuity: 'If the system is down we still have to release batches. Write down how.',
      validation: 'Before we go live I want one document that says what was tested and what passed.',
      retention: 'Records are kept for the full retention period, and we must be able to read them back.',
      trend: 'Quality wants a monthly view of deviation trends.',
      guide: 'Every reviewer gets a one-page guide before they use it.',
    },
  },
  {
    key: 'launch',
    week: 6,
    day: 0,
    by: 'marketing-director',
    title: 'Launch planning call',
    kind: 'meeting-transcript',
    participants: ['Nora Vidal'],
    note: 'Auto-transcribed. Only the decisions are kept.',
    attest: true,
    statements: {
      claims: 'Marketing never states what the product achieves without a source behind the number.',
      post: 'Announce the launch on LinkedIn the week the pilot ends.',
      consent: 'Never name a customer site without their written consent.',
      landing: 'The landing page shows what the pilot measured, and where.',
      webinar: 'Run one webinar for QA managers after launch.',
      brochure: 'Sales needs a two-page brochure for site visits.',
      video: 'Make a three-minute demo video for people who will not sit through a webinar.',
      faq: 'Answer the questions every QA manager asks, in one place.',
      outreach: 'Start outreach with QA managers at sites that still review on paper.',
      stages: 'Track where every lead is, from first contact to a signed pilot.',
      pricing: 'Publish a price for a second site so nobody has to ask.',
      referral: 'Ask happy sites to refer other sites.',
    },
  },
  {
    key: 'message',
    week: 10,
    day: 3,
    by: 'crm-director',
    title: 'Message from the owner about webinar follow-ups',
    kind: 'message',
    participants: ['Nora Vidal'],
    note: 'Pasted from chat. Not attested yet.',
    attest: false,
    origin: 'typed-to-agent',
    statements: {
      followup: 'Send a follow-up to everyone who came to the webinar, within two days.',
    },
  },
]

// A standard risk line, so each story only says what is specific to it.
const risk = (hazard, severity, probability, detectability, mitigation = 'A check over known records before release') => ({ hazard, cause: 'A case the change did not handle', effect: 'A wrong release decision or a misleading statement', severity, probability, detectability, mitigation })
const plan = (summary, rollback = 'Revert the change; the previous version stays in git.') => ({ summary, steps: ['make the change', 'run the check', 'hand to review'], rollback, test: 'Run the check over known records.' })

// Take a change from opened to work recorded, the way every story starts.
function defined(s, { title, reason, kind, file, sources, text, acceptance, topic, hazard, summary, by }) {
  return s
    .open({ title, reason, kind, file, sources, by })
    .req({ text, acceptance, sources, topic, by })
    .approveRequirements()
    .risk(hazard)
    .plan(plan(summary))
}

function stories() {
  const list = []
  const add = (s) => list.push(s) && s

  // --- Engineering builds the product (weeks 1 to 6) -----------------------------------------------------
  defined(add(story('import', 'engineering', 0, 1)), {
    title: 'Import batch records from the nightly site export',
    reason: 'Reviewers retype records from the export today.',
    file: 'code/import.js',
    sources: ['import'],
    text: 'Every record in the nightly export is imported without retyping.',
    acceptance: 'A run over the export of three known batches imports all three.',
    topic: 'record',
    hazard: risk('A record is imported with a field missing', 4, 2, 3),
    summary: 'Read the export and keep each record as it came.',
  })
    .work('export const importBatch = (exportFile) => exportFile.records.map((record) => ({ ...record }))\n', 'Imported records from the export.')
    .prove({ has: 'importBatch' }, 'Import three known batches')
    .review('approve', 'Compared the three imported records with the export, field by field.')
    .approve()
    .close()

  defined(add(story('fields', 'engineering', 0, 2)), {
    title: 'Show every batch record field on the review screen',
    reason: 'Reviewers open a PDF for every field today.',
    file: 'code/fields.js',
    sources: ['fields'],
    text: 'Every field of a batch record is shown on the review screen.',
    acceptance: 'A run over three known records shows every field.',
    topic: 'record',
    hazard: risk('A field is shown with the wrong value', 4, 2, 2),
    summary: 'List the record fields in the order of the batch record.',
  })
    .work('export const fields = (record) => Object.entries(record.fields)\n', 'Listed the record fields.')
    .prove({ has: 'Object.entries(record.fields)' }, 'Every field of three known records')
    .review('approve', 'Compared the screen with the three source PDFs field by field.')
    .approve('clara')
    .close()

  // The skeptic finds what the first check missed.
  defined(add(story('deviations', 'engineering', 1, 0)), {
    title: 'List every deviation on one screen',
    reason: 'A deviation buried on page 14 was missed last quarter.',
    file: 'code/deviations.js',
    sources: ['deviations'],
    text: 'Every deviation in a batch record is listed on the review screen.',
    acceptance: 'A run over a record with three deviations lists all three.',
    topic: 'deviation',
    hazard: risk('A deviation is not listed', 5, 3, 4),
    summary: 'List the deviations from the record, in order.',
  })
    .work('export const list = (record) => record.deviations.slice(0, 2)\n', 'Listed deviations.')
    .prove({ has: 'export const list' }, 'Deviation list exists')
    .review('reject', 'The list stops after two entries.', { findings: [{ severity: 'blocker', claim: 'A record with three deviations shows two.', proof: 'code/deviations.js slices the list to two entries.' }] })
    .work('export const list = (record) => record.deviations\n', 'Removed the cap on the list.', { hours: WAIT.rework })
    .prove({ lacks: 'slice(0, 2)' }, 'No cap on the deviation list')
    .review('approve', 'Ran records with 0, 1, 3 and 40 deviations: all listed.')
    .approve()
    .close()

  // A failing run, then a pass. Released, and found wrong weeks later (see "utc").
  defined(add(story('release', 'engineering', 1, 2)), {
    title: 'Electronic signature on release',
    reason: 'Release is signed on paper today.',
    file: 'code/release.js',
    sources: ['signature'],
    text: 'A release records who signed, when, and the meaning of the signature.',
    acceptance: 'A run shows all three on a released record.',
    topic: 'signature',
    hazard: risk('A release is recorded without its signer', 5, 2, 2),
    summary: 'Write signer, time and meaning on the released record.',
  })
    .work('export const release = (record, who) => ({ ...record, released_by: who })\n', 'Recorded the signer on release.')
    .prove({ has: 'meaning' }, 'Signer, time and meaning on release')
    .work('export const release = (record, who, meaning) => ({ ...record, released_by: who, released_at: new Date().toString(), meaning })\n', 'Added the time and the meaning.', { hours: WAIT.rework })
    .prove({ has: 'meaning' }, 'Signer, time and meaning on release')
    .review('approve', 'Signer, time and meaning are all on the released record.')
    .approve()
    .close()

  defined(add(story('audit', 'engineering', 2, 0)), {
    title: 'Audit trail for every edit a reviewer makes',
    reason: 'An inspector will ask who changed what and when.',
    file: 'code/audit.js',
    sources: ['audit'],
    text: 'Every edit a reviewer makes is kept with who, when, the old value and the new one.',
    acceptance: 'A run edits three fields and finds three audit entries.',
    topic: 'audit',
    hazard: risk('An edit is not in the audit trail', 5, 2, 3),
    summary: 'Append an entry for every edit; never rewrite one.',
  })
    .work('export const audit = (trail, entry) => [...trail, { ...entry, at: new Date().toISOString() }]\n', 'Appended an audit entry per edit.')
    .prove({ has: '[...trail' }, 'Three edits, three audit entries')
    .review('approve', 'Edited three fields; each left an entry with the old and new value.')
    .approve()
    .close()

  defined(add(story('queue', 'engineering', 2, 3)), {
    title: 'Review queue sorted by age',
    reason: 'Night-shift reviews pile up and the oldest wait longest.',
    file: 'code/queue.js',
    sources: ['shifts'],
    text: 'The review queue lists the oldest record first.',
    acceptance: 'A run over five records of known age lists them oldest first.',
    topic: 'record',
    hazard: risk('An old record sinks below new ones', 3, 2, 2),
    summary: 'Sort the queue by the time each record arrived.',
  })
    .work('export const byAge = (queue) => [...queue].sort((a, b) => a.arrived - b.arrived)\n', 'Sorted the queue by age.')
    .prove({ has: 'a.arrived - b.arrived' }, 'Five records, oldest first')
    .review('approve', 'Five records of known age came out oldest first.')
    .approve('clara')
    .close()

  defined(add(story('access', 'engineering', 3, 0)), {
    title: 'Only qualified reviewers can release',
    reason: 'Anyone with a login could press release.',
    file: 'code/access.js',
    sources: ['access'],
    text: 'Only a reviewer whose training is current can release a batch.',
    acceptance: 'A run with a lapsed reviewer is refused; a current one is allowed.',
    topic: 'access',
    hazard: risk('An unqualified person releases a batch', 5, 2, 3),
    summary: 'Check the training record before release.',
  })
    .work('export const mayRelease = (reviewer, today) => reviewer.trainedUntil >= today\n', 'Checked training before release.')
    .prove({ has: 'trainedUntil' }, 'Lapsed reviewer refused')
    .review('approve', 'A lapsed reviewer was refused and a current one allowed.')
    .approve()
    .close()

  defined(add(story('pdf', 'engineering', 3, 2)), {
    title: 'Export the review summary as a PDF',
    reason: 'Reviewers file a summary with each batch.',
    file: 'code/pdf.js',
    sources: ['fields'],
    text: 'The review summary can be saved as a PDF with every field shown.',
    acceptance: 'A run saves a PDF for a known record.',
    topic: 'record',
    hazard: risk('The PDF leaves out a field', 3, 2, 3),
    summary: 'Render the summary to PDF.',
  }).cancel("The site's document system already renders the summary as a PDF; no change needed here.")

  defined(add(story('limits', 'engineering', 4, 0)), {
    title: 'Flag results outside specification limits',
    reason: 'An out-of-spec result was signed off once because nothing marked it.',
    file: 'code/limits.js',
    sources: ['limits'],
    text: 'Every result outside its specification limits is flagged before the reviewer signs.',
    acceptance: 'A run over a record with two out-of-spec results flags both.',
    topic: 'deviation',
    hazard: risk('An out-of-spec result is not flagged', 5, 2, 3),
    summary: 'Compare each result with its limits and flag the ones outside.',
  })
    .work('export const flags = (results) => results.filter((r) => r.value < r.low || r.value > r.high)\n', 'Flagged results outside their limits.')
    .prove({ has: 'r.value > r.high' }, 'Two out-of-spec results flagged')
    .review('approve', 'Both out-of-spec results were flagged; in-spec ones were not.')
    .approve()
    .close()

  defined(add(story('continuity', 'quality', 4, 2)), {
    title: 'Continuity plan: release on paper when the system is down',
    reason: 'The owner asked how batches get released during an outage.',
    kind: 'docs',
    file: 'docs/continuity-plan.md',
    sources: ['continuity'],
    text: 'The plan says how a batch is reviewed and released on paper while the system is down, and how the records are brought back in.',
    acceptance: 'A check finds the outage, paper release and back-entry sections.',
    topic: 'continuity',
    hazard: risk('An outage stops releases', 4, 2, 2),
    summary: 'Write the paper fallback and the back-entry steps.',
  })
    .work('# Continuity plan\n\n## Outage\n\n## Paper release\n\n## Back-entry after the outage\n', 'Wrote the continuity plan.')
    .prove({ has: 'Back-entry' }, 'Plan has all three sections')
    .review('approve', 'Walked through a four-hour outage with the plan: every step is covered.')
    .approve('clara')
    .close()

  // The deviation: release times were local, so two sites sort wrongly. The corrective change fixes it.
  add(story('utc', 'engineering', 5, 1))
    .open({ title: 'Release time in UTC, not local time', reason: 'Two sites in different time zones showed releases out of order.', file: 'code/release.js', sources: ['signature'], corrects: 'release', by: 'eng-director' })
    .then(0, (w) =>
      recordDeviation(w.as('skeptic'), w.ids.release, {
        summary: 'Release times are recorded in local time, so records from two sites sort wrongly.',
        root_cause: 'The check ran on one machine in one time zone.',
        severity: 'major',
        attributed_to: 'agent:test-engineer',
        corrective: w.ids.utc,
      }),
    )
    .req({ text: 'Release times are recorded in UTC.', acceptance: 'A run with two time zones sorts releases correctly.', sources: ['signature'], topic: 'signature' })
    .approveRequirements()
    .risk(risk('Old records keep local times', 3, 4, 2))
    .plan(plan('Record the release time as an ISO string in UTC.'))
    .work('export const release = (record, who, meaning) => ({ ...record, released_by: who, released_at: new Date().toISOString(), meaning })\n', 'Recorded the release time in UTC.')
    .prove({ has: 'toISOString()' }, 'Two time zones, correct order')
    .review('approve', 'Sorted releases from two zones: the order is right.')
    .approve()
    .close()

  defined(add(story('validation', 'quality', 5, 3)), {
    title: 'Validation summary for release 1.0',
    reason: 'The owner wants one document that says what was tested before go-live.',
    kind: 'docs',
    file: 'docs/validation-summary.md',
    sources: ['validation'],
    text: 'The summary lists every requirement released so far, the evidence that covers it, and the result.',
    acceptance: 'A check finds a row for every released requirement.',
    topic: 'validation',
    hazard: risk('A requirement is listed as tested when it was not', 4, 2, 3),
    summary: 'Build the table from the released changes.',
  })
    .work('# Validation summary, release 1.0\n\n| Requirement | Evidence | Result |\n|---|---|---|\n', 'Wrote the validation summary.', { by: 'test-engineer' })
    .prove({ has: '| Requirement | Evidence | Result |' }, 'Every released requirement has a row', { by: 'quality-director' })
    .review('approve', 'Checked each row against its change record and evidence log.')
    .approve()
    .close()

  // --- Marketing launches it (weeks 7 to 12). The content writer starts at version 1.0.0 ------------------
  // Rejected by the fact checker for an invented number, then by the owner for an unstated sample size.
  defined(add(story('post', 'marketing', 6, 2)), {
    title: 'LinkedIn post: launch announcement',
    reason: 'The pilot ends this week and the owner wants the launch announced.',
    kind: 'content',
    file: 'content/launch-post.md',
    sources: ['post', 'claims'],
    text: 'Every number in the post has a source a reader can open.',
    acceptance: 'A check finds a source next to each number.',
    topic: 'record',
    hazard: risk('The post states a result nobody measured', 4, 3, 3),
    summary: 'Draft the post from the pilot report.',
  })
    .work('Cut batch review time by 90%.\n', 'Drafted the launch post.')
    .prove({ has: 'review' }, 'Numbers against sources')
    .review('reject', 'The 90% figure has no source.', { findings: [{ severity: 'blocker', claim: '"Cut batch review time by 90%" is not in the pilot report.', proof: 'The pilot report gives hours per batch, not a percentage.' }] })
    .work('In our pilot, review took 4 hours less per batch (pilot report, p. 3).\n', 'Replaced the figure with the pilot number.', { hours: WAIT.rework })
    .prove({ has: 'pilot report' }, 'Numbers against sources')
    .review('approve', 'The pilot number matches the report.')
    .sign(OWNER, { meaning: 'rejection', reason: 'The pilot was one site for two weeks. Say that, or leave the number out.' })
    .work('At one pilot site, over two weeks, review took 4 hours less per batch (pilot report, p. 3).\n', 'Stated the size of the pilot.', { hours: WAIT.rework })
    .prove({ has: 'one pilot site' }, 'Numbers against sources')
    .review('approve', 'The claim now says what was measured, where and for how long.')
    .approve()
    .close()

  defined(add(story('case', 'marketing', 7, 0)), {
    title: 'Case study: the pilot site',
    reason: 'Sales asks for a written case study.',
    kind: 'content',
    file: 'content/case-study.md',
    sources: ['consent', 'claims'],
    text: 'The case study names no site without written consent and sources every number.',
    acceptance: 'A check finds no site name and a source for each number.',
    topic: 'data',
    hazard: risk('A customer site is named without consent', 4, 3, 2),
    summary: 'Write the case study from the pilot report.',
  })
    .work('How Riverside Plant 2 cut review time (pilot report, p. 3).\n', 'Drafted the case study.')
    .prove({ has: 'pilot report' }, 'Numbers against sources')
    .review('reject', 'Names the pilot site.', { findings: [{ severity: 'blocker', claim: 'The case study names the pilot site.', proof: 'No written consent from the site is on file.' }] })
    .work('How one pilot site cut review time (pilot report, p. 3).\n', 'Removed the site name.', { hours: WAIT.rework })
    .prove({ lacks: 'Riverside' }, 'No site named')
    .review('approve', 'No site is named and the number is sourced.')
    .approve()
    .close()

  // Two rejections in a row: quality refines the writer's instructions (a change of kind "agent").
  defined(add(story('refine', 'quality', 7, 4)), {
    title: 'Content writer: state the basis of every number',
    reason: 'Two rejections in two weeks for unsupported or identifying claims.',
    kind: 'agent',
    file: 'org/agents/content-writer.json',
    sources: ['claims', 'consent'],
    text: 'The content writer states where each number comes from and the size of the sample, in the draft itself, and never names a site without consent.',
    acceptance: 'A check finds the new rule in the instructions and the version raised.',
    topic: 'competence',
    hazard: risk('The writer invents sources to satisfy the rule', 4, 2, 3),
    summary: 'Add the rule to the instructions and raise the minor version.',
    by: 'quality-director',
  })
    .work((w) => w.refineWriter(), 'Raised the minor version: every number carries its source and the sample size; no site named without consent.', { by: 'quality-director' })
    .prove({ has: 'basis of every number' }, 'New rule in the instructions', { by: 'test-engineer' })
    .review('approve', 'Ran the new instructions on three briefs: every figure is sourced and no site is named.')
    .approve()
    .close()
    .then(0, (w) => w.releaseWriter())

  defined(add(story('press', 'marketing', 8, 0)), {
    title: 'Press release for the launch',
    reason: 'Trade press may pick up the launch.',
    kind: 'content',
    file: 'content/press-release.md',
    sources: ['post'],
    text: 'The press release states only what the pilot measured.',
    acceptance: 'A check finds a source for each number.',
    topic: 'record',
    hazard: risk('The release overstates the pilot', 4, 2, 3),
    summary: 'Write the release from the pilot report.',
  }).cancel('The launch date moved; the landing page carries the news.')

  // From here the content writer works under its refined instructions, and passes first time.
  defined(add(story('landing', 'marketing', 8, 3)), {
    title: 'Landing page: what the pilot showed',
    reason: 'The launch page needs the pilot result.',
    kind: 'content',
    file: 'content/landing.md',
    sources: ['landing', 'claims'],
    text: 'Every number on the landing page has a source a reader can open, with the sample size.',
    acceptance: 'A check finds a source and a sample size next to each number.',
    topic: 'record',
    hazard: risk('The page overstates the pilot', 4, 2, 3),
    summary: 'Write the pilot section with its source.',
  })
    .work('At one pilot site, over two weeks: 4 hours less review per batch (pilot report, p. 3).\n', 'Wrote the pilot section with its source and sample.')
    .prove({ has: 'over two weeks' }, 'Numbers against sources')
    .review('approve', 'Every number is sourced and the sample is stated.')
    .approve()
    .close()

  defined(add(story('webinar', 'marketing', 9, 1)), {
    title: 'Webinar for QA managers',
    reason: 'The owner wants one webinar after launch.',
    kind: 'content',
    file: 'content/webinar.md',
    sources: ['webinar', 'claims'],
    text: 'The webinar outline sources every number it shows.',
    acceptance: 'A check finds a source next to each number in the outline.',
    topic: 'record',
    hazard: risk('A slide states an unsourced result', 3, 2, 3),
    summary: 'Outline the webinar around the pilot.',
  })
    .work('1. The problem\n2. The pilot: one site, two weeks, 4 hours less per batch (pilot report, p. 3)\n3. Questions\n', 'Outlined the webinar.')
    .prove({ has: 'pilot report' }, 'Numbers against sources')
    .review('approve', 'Each number in the outline has its source and sample.')
    .approve('clara')
    .close()

  // Waiting for both signatures.
  defined(add(story('brochure', 'marketing', 10, 0)), {
    title: 'Two-page brochure for site visits',
    reason: 'Sales needs something to leave behind.',
    kind: 'content',
    file: 'content/brochure.md',
    sources: ['brochure', 'claims'],
    text: 'The brochure fits two pages and sources every number.',
    acceptance: 'A check finds two pages and a source for each number.',
    topic: 'record',
    hazard: risk('The brochure overstates the pilot', 3, 2, 3),
    summary: 'Lay out the brochure from the landing page copy.',
  })
    .work('Page 1: the problem and the pilot (one site, two weeks; pilot report, p. 3)\nPage 2: how a review works\n', 'Laid out the brochure.', { by: 'image-designer' })
    .prove({ has: 'Page 2' }, 'Two pages, numbers sourced')
    .review('approve', 'Two pages; the only number is sourced with its sample.')

  // The owner has signed; the quality signature is still missing.
  defined(add(story('video', 'marketing', 10, 2)), {
    title: 'Three-minute demo video script',
    reason: 'Some QA managers will not sit through a webinar.',
    kind: 'content',
    file: 'content/demo-video-script.md',
    sources: ['video', 'claims'],
    text: 'The script runs three minutes or less and makes no unsourced claim.',
    acceptance: 'A check finds the timing marks and no number without a source.',
    topic: 'record',
    hazard: risk('The video shows a result the pilot did not measure', 3, 2, 3),
    summary: 'Script a three-minute walk through one review.',
  })
    .work('0:00 A batch arrives\n1:00 Every field and deviation on one screen\n2:30 Sign and release\n3:00 End\n', 'Wrote the video script.', { by: 'video-producer' })
    .prove({ has: '3:00 End' }, 'Three minutes, no unsourced claim')
    .review('approve', 'Timed the read-through at 2:50; no numbers are claimed.')
    .sign(OWNER)

  // Waiting for an independent review.
  defined(add(story('faq', 'marketing', 11, 0)), {
    title: 'FAQ for QA managers',
    reason: 'The same ten questions come up on every call.',
    kind: 'content',
    file: 'content/faq.md',
    sources: ['faq', 'claims'],
    text: 'The FAQ answers the ten questions sales hears most, with a source for every number.',
    acceptance: 'A check finds ten answers.',
    topic: 'record',
    hazard: risk('An answer promises something the product does not do', 3, 2, 3),
    summary: 'Collect the questions from call notes and answer them.',
  })
    .work('Ten questions and answers, each number sourced to the pilot report.\n', 'Wrote the FAQ.')
    .prove({ has: 'Ten questions' }, 'Ten answers, numbers sourced')

  // Defined, waiting for the owner to approve the requirements before any work.
  add(story('pricing', 'marketing', 11, 1))
    .open({ title: 'Price for a second site', reason: 'Prospects keep asking what a second site costs.', kind: 'content', file: 'content/pricing.md', sources: ['pricing'] })
    .req({ text: 'The pricing page states the price of a second site and what it includes.', acceptance: 'A check finds the price and the list of what it includes.', sources: ['pricing'], topic: 'record' })

  // --- CRM starts selling (weeks 9 to 12) ------------------------------------------------------------------
  defined(add(story('outreach', 'crm', 8, 1)), {
    title: 'Outreach sequence for QA managers at paper-based sites',
    reason: 'The owner asked to start with sites that still review on paper.',
    kind: 'content',
    file: 'content/outreach/paper-sites.md',
    sources: ['outreach', 'claims'],
    text: 'The sequence goes only to QA managers at sites that review on paper, and every number in it is sourced.',
    acceptance: 'A check finds the audience filter and a source for each number.',
    topic: 'data',
    hazard: risk('The sequence reaches people who did not ask for it', 3, 2, 3),
    summary: 'Three messages over two weeks, filtered by how the site reviews.',
  })
    .work('Audience: QA managers, sites that review on paper.\nMessage 1 to 3, numbers sourced to the pilot report.\n', 'Wrote the outreach sequence.')
    .prove({ has: 'review on paper' }, 'Audience filter and sources')
    .review('approve', 'The filter matches the owner\'s instruction and every number is sourced.')
    .approve()
    .close()

  // Approved by both signers, not closed yet.
  defined(add(story('stages', 'crm', 9, 2)), {
    title: 'Lead stages from first contact to signed pilot',
    reason: 'Nobody can say how many leads are close to a pilot.',
    kind: 'content',
    file: 'content/crm/lead-stages.md',
    sources: ['stages'],
    text: 'Every lead is in exactly one stage, from first contact to a signed pilot.',
    acceptance: 'A check finds the five stages in order.',
    topic: 'data',
    hazard: risk('A lead sits in two stages and is counted twice', 2, 2, 2),
    summary: 'Define five stages and the rule for moving between them.',
  })
    .work('1. First contact\n2. Call held\n3. Site visit\n4. Pilot proposed\n5. Pilot signed\n', 'Defined the lead stages.')
    .prove({ has: '5. Pilot signed' }, 'Five stages in order')
    .review('approve', 'Five stages, one rule each for moving on.')
    .approve()

  // Rejected by the owner at approval: waiting for rework.
  defined(add(story('referral', 'crm', 10, 2)), {
    title: 'Referral offer for existing sites',
    reason: 'The owner wants happy sites to refer others.',
    kind: 'content',
    file: 'content/outreach/referral.md',
    sources: ['referral'],
    text: 'Existing sites are asked to refer another site, with a clear offer.',
    acceptance: 'A check finds the ask and the offer.',
    topic: 'data',
    hazard: risk('The offer looks like an inducement to a regulated customer', 4, 2, 3),
    summary: 'One message with the ask and the offer.',
  })
    .work('Refer a site and get three months free.\n', 'Wrote the referral offer.')
    .prove({ has: 'Refer a site' }, 'Ask and offer present')
    .review('approve', 'The ask and the offer are both clear.')
    .sign(OWNER, { meaning: 'rejection', reason: 'No incentives to GxP customers until legal has reviewed the offer.' })

  // Its only source is a message the owner has not attested, so its requirements cannot pass at T3.
  add(story('followup', 'crm', 10, 4))
    .open({ title: 'Follow-up after the webinar', reason: 'The owner asked for a follow-up to every attendee.', kind: 'content', file: 'content/outreach/webinar-followup.md', sources: ['followup'] })
    .req({ text: 'Everyone who came to the webinar gets a follow-up within two days.', acceptance: 'A check finds the two-day rule and the attendee list as the audience.', sources: ['followup'], topic: 'data' })

  // --- Engineering keeps going in the background (weeks 10 to 12) -----------------------------------------
  // Approved by both signers, not closed yet.
  defined(add(story('retention', 'engineering', 9, 1)), {
    title: 'Keep records readable for the retention period',
    reason: 'Records must be readable for years, not just stored.',
    file: 'code/retention.js',
    sources: ['retention'],
    text: 'A record can be read back in full at any time during its retention period.',
    acceptance: 'A run reads back a record written with the oldest supported format.',
    topic: 'retention',
    hazard: risk('An old record can no longer be read', 4, 2, 4),
    summary: 'Keep a reader for every format ever written.',
  })
    .work('export const readers = { v1: (raw) => JSON.parse(raw) }\n', 'Kept a reader for each stored format.')
    .prove({ has: 'v1:' }, 'Oldest format reads back')
    .review('approve', 'Read back a record in the oldest format: every field came back.')
    .approve()

  // In progress: the latest run fails.
  defined(add(story('loader', 'engineering', 9, 0)), {
    title: 'Open a 400-page record in under five seconds',
    reason: 'Reviewers give up on large records.',
    file: 'code/loader.js',
    sources: ['speed'],
    text: 'A 400-page record opens in under five seconds on a reviewer laptop.',
    acceptance: 'A run opens the 400-page test record and reports the time.',
    topic: 'validation',
    hazard: risk('A large record opens with pages missing', 3, 2, 3),
    summary: 'Stream pages instead of reading the whole file.',
  })
    .work('export const open = (file) => readAll(file)\n', 'First pass at the loader.')
    .prove({ has: 'stream' }, 'Open the 400-page record')

  // In progress: work recorded, no evidence yet.
  defined(add(story('trend', 'engineering', 9, 3)), {
    title: 'Monthly deviation trend report',
    reason: 'Quality wants to see deviations by month.',
    file: 'code/trend.js',
    sources: ['trend'],
    text: 'Quality can see the number of deviations per month for the last twelve months.',
    acceptance: 'A run over a year of known records gives the right count per month.',
    topic: 'deviation',
    hazard: risk('A month is counted twice', 2, 2, 2),
    summary: 'Count deviations per calendar month.',
  }).work('export const perMonth = (deviations) => deviations.reduce((m, d) => ({ ...m, [d.month]: (m[d.month] ?? 0) + 1 }), {})\n', 'Counted deviations per month.')

  // Rejected by the skeptic: waiting for rework.
  defined(add(story('handover', 'engineering', 10, 1)), {
    title: 'Handover note between shifts',
    reason: 'The day shift starts blind on reviews the night shift opened.',
    file: 'code/handover.js',
    sources: ['handover'],
    text: 'Each open review carries the note the previous shift left on it.',
    acceptance: 'A run leaves a note at 23:30 and at 00:30 and finds both on the right shift.',
    topic: 'record',
    hazard: risk('A note is filed under the wrong shift', 3, 3, 3),
    summary: 'Attach the note to the review and the shift it was written in.',
  })
    .work('export const shiftOf = (time) => (time.getHours() < 18 ? "day" : "night")\n', 'Attached notes to the shift they were written in.')
    .prove({ has: 'shiftOf' }, 'Notes found on the right shift')
    .review('reject', 'Notes written after midnight are filed under the day shift.', { findings: [{ severity: 'major', claim: 'A note left at 00:30 is filed under the day shift.', proof: 'shiftOf returns "day" for any hour below 18, including 0 to 5.' }] })

  return list
}

// ---------------------------------------------------------------------------------------------------------
// Running the story

const bumpMinor = (version) => {
  const [major, minor] = String(version ?? DEFAULT_VERSION).split('.').map(Number)
  return `${major}.${minor + 1}.0`
}

function makeWorld(root, { env, weeks }) {
  let clock = START
  const base = { root, cwd: root, env: { ...env }, tty: false, clock: 'simulated', now: () => new Date((clock += MINUTE_MS)), ask: async () => '' }
  const agents = new Map(loadAgents(root).map((agent) => [agent.id, agent]))
  const versions = new Map(Object.keys(CAST).map((id) => [id, agents.get(id)?.version ?? DEFAULT_VERSION]))
  const clauses = [...clauseIndex(loadReferences(root)).values()].sort((a, b) => a.id.localeCompare(b.id))
  const statements = {}
  const writerFile = at(root, DIRS.agents, 'content-writer.json')
  let refinedWriter = null

  const world = {
    ids: {},
    system: { ...base, actor: { kind: 'system', id: 'demo' } },
    as(id) {
      const def = agents.get(id)
      return { ...base, actor: { kind: 'agent', id, ...(def?.name ? { name: def.name } : {}), ...(def?.model ? { model: def.model } : {}), agent_version: versions.get(id) ?? DEFAULT_VERSION } }
    },
    hs: (keys = []) => keys.map((key) => statements[key] ?? fail('demo', `The demo story cites a statement "${key}" that no human record holds.`)),
    // A clause from the copied reference library whose title or topics mention the topic, if there is one.
    refsFor(topic) {
      if (!topic) return []
      const word = topic.toLowerCase()
      const hit = clauses.find((clause) => [clause.title, ...(clause.topics ?? [])].some((value) => String(value).toLowerCase().includes(word)))
      return hit ? [hit.id] : []
    },
    write(relative, content) {
      fs.mkdirSync(path.dirname(at(root, relative)), { recursive: true })
      fs.writeFileSync(at(root, relative), content)
    },
    // The refined instructions go into the definition now; they take effect when the change is released.
    refineWriter() {
      const current = readJsonIf(writerFile, null) ?? { schema: SCHEMA_IDS.agent, id: 'content-writer', name: 'Content Writer', department: 'marketing', role: 'specialist', reports_to: 'marketing-director', version: DEFAULT_VERSION, status: 'active', mission: 'Write true things about the product.', responsibilities: ['Draft content for review.'], tools: ['Read', 'Write', 'Edit'], model: 'sonnet', instructions: 'You are the content writer.' }
      refinedWriter = { ...current, version: bumpMinor(current.version), instructions: `${current.instructions.trim()}\n\nState the basis of every number in the draft itself: the source a reader can open and the size of the sample. Never name a customer site without written consent on file.` }
      return `${JSON.stringify(refinedWriter, null, 2)}\n`
    },
    releaseWriter() {
      if (refinedWriter) versions.set('content-writer', refinedWriter.version)
    },
    setClock(time) {
      if (time > clock) clock = time
    },
    get clock() {
      return clock
    },
    statements,
  }
  world.scale = weeks / STORY_WEEKS
  return world
}

function recordHumans(world, record) {
  const ctx = world.as(record.by)
  const occurred = new Date(START + Math.round((record.week * DAYS_PER_WEEK + record.day) * world.scale * DAY_MS)).toISOString().slice(0, DATE_LENGTH)
  const { id } = openHumanRecord(ctx, { title: record.title, kind: record.kind, occurred_at: occurred, participants: record.participants, note: record.note })
  let minute = 0
  for (const [key, value] of Object.entries(record.statements)) {
    const [text, kind] = [].concat(value)
    minute += 2
    world.statements[key] = addStatement(ctx, id, { text, speaker: record.participants[0], kind: kind ?? 'directive', ...(record.origin ? { origin: record.origin } : { at: `00:${String(minute).padStart(2, '0')}` }) }).id
  }
  return id
}

function usageRows(root, weeks) {
  const departments = new Map()
  const roster = loadAgents(root)
  const members = roster.length ? roster.filter((agent) => agent.status === 'active').map((agent) => [agent.id, agent.department]) : Object.entries(CAST)
  for (const [id, department] of members) departments.set(department, [...(departments.get(department) ?? []), id])
  const rows = []
  for (let week = 0; week < weeks; week += 1) {
    const date = new Date(START + week * WEEK_MS + MIDWEEK_DAYS * DAY_MS).toISOString().slice(0, DATE_LENGTH)
    for (const [department, portion] of Object.entries(share(week / (weeks - 1)))) {
      const team = departments.get(department) ?? []
      team.forEach((agent, index) => {
        const weight = (index === 0 ? LEAD_WEIGHT : 1) / (team.length - 1 + LEAD_WEIGHT)
        const tokens = Math.round(WEEKLY_TOKENS * portion * weight)
        rows.push({ date, agent, tokens_in: Math.round(tokens * INPUT_SHARE), tokens_out: Math.round(tokens * (1 - INPUT_SHARE)), tool_calls: Math.round(tokens / TOKENS_PER_TOOL_CALL), duration_ms: tokens, runs: BASE_RUNS + (week % RUN_CYCLE), source: 'sim' })
      })
    }
  }
  return rows
}

// The output folder is replaced only when it is empty or holds an earlier demo, never a real project.
export function prepareOut(out, { protect = [] } = {}) {
  const resolved = path.resolve(out)
  for (const root of protect) {
    const relative = path.relative(resolved, root)
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) fail('unsafe-out', `${resolved} holds ${root}. Pick an output folder of its own, for example .franken/demo`)
  }
  if (fs.existsSync(resolved)) {
    if (!fs.statSync(resolved).isDirectory()) fail('unsafe-out', `${resolved} is a file. Pick a folder.`)
    if (fs.readdirSync(resolved).length) {
      const project = readJsonIf(at(resolved, FILES.project), null)
      if (project?.demo !== true) fail('unsafe-out', `${resolved} is not empty and is not an earlier demo. Pick a new folder, or empty it first.`)
      fs.rmSync(resolved, { recursive: true, force: true })
    }
  }
  fs.mkdirSync(resolved, { recursive: true })
  return resolved
}

export function generateDemo({ out, weeks = DEFAULT_WEEKS, template = TEMPLATE_ROOT, env = process.env, protect = [template] } = {}) {
  if (!Number.isInteger(weeks) || weeks < MIN_WEEKS || weeks > MAX_WEEKS) fail('usage', `--weeks must be a whole number from ${MIN_WEEKS} to ${MAX_WEEKS}; the story needs at least ${MIN_WEEKS} weeks to hold together.`)
  const root = prepareOut(out, { protect })
  const copied = copyBaseline(template, root, DEMO_BASELINE)
  const governed = readJson(at(template, FILES.project)).governed ?? []
  writeJson(at(root, FILES.project), {
    schema: SCHEMA_IDS.project,
    ...PROJECT,
    tier: 'T3',
    classification: readJson(at(root, FILES.taxonomy)).project_types?.[PROJECT.type]?.defaults ?? {},
    owners: [OWNER],
    governed: [...governed, ...DEMO_GOVERNED],
    demo: true,
    template: { name: ENGINE.name, version: ENGINE.version },
  })
  writeJson(at(root, FILES.signers), { schema: SCHEMA_IDS.signers, signers: SIGNERS })
  for (const dir of [DIRS.changes, DIRS.human, DIRS.telemetry]) fs.mkdirSync(at(root, dir), { recursive: true })

  const world = makeWorld(root, { env, weeks })
  // One timeline for every story: each step at its own time, run in time order, so changes overlap the way
  // real work does and change ids follow the order changes were opened.
  const timeline = []
  HUMAN_RECORDS.forEach((record, index) => {
    const start = START + Math.round((record.week * DAYS_PER_WEEK + record.day) * world.scale * DAY_MS)
    timeline.push({ time: start, order: [-1, index, 0], action: (w) => (w.ids[record.key] = recordHumans(w, record)) })
    if (record.attest) timeline.push({ time: start + DAY_MS, order: [-1, index, 1], action: (w) => simulateAttestation(w.system, w.ids[record.key], SIGNERS.find((signer) => signer.id === OWNER)) })
  })
  stories().forEach((s, index) => {
    const start = START + Math.round(s.day * world.scale * DAY_MS)
    s.steps.forEach((step, stepIndex) => timeline.push({ time: start + step.offset, order: [index, stepIndex], key: s.key, action: step.action }))
  })
  const compare = (a, b) => a.time - b.time || a.order[0] - b.order[0] || a.order[1] - b.order[1] || (a.order[2] ?? 0) - (b.order[2] ?? 0)
  for (const entry of timeline.sort(compare)) {
    world.setClock(entry.time)
    try {
      entry.action(world)
    } catch (error) {
      error.message = `demo step for "${entry.key ?? 'human record'}" at ${new Date(entry.time).toISOString()}: ${error.message}`
      throw error
    }
  }
  const rows = usageRows(root, weeks)
  addUsage(root, rows, { contributor: 'demo' })
  // The generated files, as ./franken agents build and ./franken workflows build would write them, so
  // ./franken check on the demo reports what a real project would and not 25 missing files. Built last, after
  // the story has refined the content writer.
  const problems = []
  const agents = buildAgents(root)
  if (!agents.ok) problems.push(`the agents could not be built: ${agents.problems.map((problem) => problem.message).join('; ')}`)
  const workflows = buildWorkflows(root)
  if (!workflows.ok) problems.push(`the workflows could not be built: ${workflows.problems.map((problem) => problem.message).join('; ')}`)

  const now = new Date(Math.max(world.clock + HOUR_MS, START + weeks * WEEK_MS - END_BEFORE_WEEK_ENDS_MS))
  return { root, now, weeks, changes: Object.keys(world.ids).filter((key) => /^CR-/.test(world.ids[key])).length, ids: world.ids, missing: copied.missing, usage_rows: rows.length, built: { agents: agents.written.length, workflows: workflows.written.length }, problems }
}

// A context for reading the demo at its pinned "now": buildState, the dashboard and tests use it.
export function demoContext(root, now, env = process.env) {
  return { root, cwd: root, env, tty: false, clock: 'simulated', now: () => new Date(now), ask: async () => '', actor: { kind: 'system', id: 'demo' }, json: false }
}
