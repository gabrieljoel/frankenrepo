// A small simulated company, ten weeks of it: ten changes in every state, five departments, rejections,
// a deviation with its corrective change, an agent whose instructions were refined, and usage that
// moves from engineering to marketing. Tests assert against it, and `make-sample.mjs` prints its state
// as tools/franken/test/fixtures/state.sample.json for anyone building on `./franken state`.
// Everything here is invented and runs in a demo project (simulated signatures, fictional people).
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
} from '../lib/changes.mjs'
import { addStatement, openHumanRecord, simulateAttestation } from '../lib/human.mjs'
import { addUsage } from '../lib/telemetry.mjs'
import { FAILING, PASSING, makeProject } from './helpers.mjs'

const DAY_MS = 86_400_000
const WEEKS = 10
const DAYS_PER_WEEK = 7
const START = Date.parse('2026-01-05T09:00:00.000Z')

export const DEPARTMENTS = [
  { id: 'executive', name: 'Executive', mission: 'Keep the whole org pointed at what matters now.', director: 'chief-of-staff' },
  { id: 'engineering', name: 'Engineering', mission: 'Build the product and prove it works.', director: 'eng-director' },
  { id: 'quality', name: 'Quality', mission: 'Make an approval mean something.', director: 'quality-director' },
  { id: 'marketing', name: 'Marketing', mission: 'Say true things about the product to the people who need it.', director: 'marketing-director' },
  { id: 'crm', name: 'CRM', mission: 'Turn interest into customers and keep them.', director: 'crm-director' },
]

const agentDef = (id, name, department, role, reportsTo, model = 'sonnet', version = '1.0.0') => ({
  schema: 'frankenrepo.agent.v1',
  id,
  name,
  department,
  role,
  reports_to: reportsTo,
  version,
  status: 'active',
  mission: `${name} for the ${department} department.`,
  responsibilities: [`Do the ${name.toLowerCase()} work and hand it to the next step.`],
  inputs: [],
  outputs: [],
  never: ['Sign anything.'],
  tools: ['Read', 'Grep', 'Glob'],
  model,
  effort: 'medium',
  instructions: `You are the ${name}.`,
  qualification: [],
  kpis: ['first_pass_yield'],
})

export const AGENTS = [
  agentDef('chief-of-staff', 'Chief of Staff', 'executive', 'director', null, 'opus'),
  agentDef('eng-director', 'Engineering Director', 'engineering', 'director', null, 'opus'),
  agentDef('requirements-analyst', 'Requirements Analyst', 'engineering', 'specialist', 'eng-director'),
  agentDef('implementer', 'Implementer', 'engineering', 'specialist', 'eng-director'),
  agentDef('test-engineer', 'Test Engineer', 'engineering', 'specialist', 'eng-director'),
  agentDef('quality-director', 'Quality Director', 'quality', 'director', null, 'opus'),
  agentDef('risk-analyst', 'Risk Analyst', 'quality', 'specialist', 'quality-director'),
  agentDef('skeptic', 'Skeptic', 'quality', 'verifier', 'quality-director', 'opus'),
  agentDef('fact-checker', 'Fact Checker', 'quality', 'verifier', 'quality-director', 'opus'),
  agentDef('marketing-director', 'Marketing Director', 'marketing', 'director', null, 'opus'),
  agentDef('content-writer', 'Content Writer', 'marketing', 'specialist', 'marketing-director', 'sonnet', '1.1.0'),
  agentDef('crm-director', 'CRM Director', 'crm', 'director', null, 'opus'),
  agentDef('outreach-specialist', 'Outreach Specialist', 'crm', 'specialist', 'crm-director'),
]

// Share of weekly agent effort per department, moving from "build" to "launch" over the ten weeks.
const share = (week) => {
  const progress = week / (WEEKS - 1)
  return {
    engineering: 0.74 - 0.42 * progress,
    quality: 0.16 - 0.02 * progress,
    marketing: 0.05 + 0.3 * progress,
    crm: 0.02 + 0.13 * progress,
    executive: 0.03 + 0.01 * progress,
  }
}
const WEEKLY_TOKENS = 2_400_000
const INPUT_SHARE = 0.8

export function buildScenario() {
  const project = makeProject({ tier: 'T3', demo: true, agents: AGENTS, departments: DEPARTMENTS, governed: ['code/**', 'content/**', 'org/**'], stage: 'launch' })
  const agent = (id) => project.agent(id, { model: 'claude-sonnet-5-5', agent_version: AGENTS.find((item) => item.id === id)?.version })
  const system = project.agent('demo')
  const [ana, luis] = project.signers
  const sign = (id, signer, options) => simulateSignature(system, id, signer, options)
  const approveBoth = (id) => {
    sign(id, 'ana', { meaning: 'approval' })
    sign(id, 'luis', { meaning: 'approval' })
  }

  // --- What the humans said -------------------------------------------------------------------------------
  const scribe = agent('requirements-analyst')
  const { id: kickoff } = openHumanRecord(scribe, { title: 'Kickoff call with the QA lead', kind: 'meeting-transcript', occurred_at: '2026-01-05', participants: [ana.name, luis.name], note: 'Auto-transcribed. Small talk left out.' })
  const said = (text, at, kind = 'directive') => addStatement(scribe, kickoff, { text, speaker: ana.name, at, kind }).id
  const HS = {
    parse: said('The reviewer must see every field of the batch record without opening the PDF.', '02:10'),
    deviations: said('No deviation can be missed at release. List them all on one screen.', '04:32'),
    signature: said('Release needs an electronic signature that says who, when and what it means.', '07:05'),
    claims: said('Marketing never states what the product achieves without a source behind the number.', '11:48'),
    context: said('We run two shifts, so reviews pile up overnight.', '13:20', 'context'),
    training: said('Every reviewer gets a one-page guide before they use it.', '15:02'),
  }
  simulateAttestation(system, kickoff, ana)
  const { id: slack } = openHumanRecord(agent('crm-director'), { title: 'Message from the owner about outreach', kind: 'message', occurred_at: '2026-02-20', participants: [ana.name], note: 'Pasted from chat.' })
  HS.outreach = addStatement(agent('crm-director'), slack, { text: 'Start outreach with QA managers at sites that still review on paper.', speaker: ana.name, origin: 'typed-to-agent' }).id

  // --- The standard path, reused by most changes ----------------------------------------------------------
  // Each change names exactly the files it touches. Two open changes that share a broad scope such as
  // code/** would stale each other's evidence every time either one edits a file.
  const define = ({ title, reason, kind = 'code', scope, sources, requirement, acceptance, by = 'requirements-analyst', approveRequirements = true, attested = true }) => {
    const { id } = openChange(agent(by), { title, reason, kind, scope, sources })
    addRequirement(agent(by), id, { text: requirement, acceptance, sources })
    if (attested && approveRequirements) sign(id, 'ana', { meaning: 'requirements-approval' })
    return id
  }
  const prepare = (id, { hazard, severity = 3, probability = 2, detectability = 2, planner = 'eng-director' }) => {
    assessRisk(agent('risk-analyst'), id, { items: [{ hazard, cause: 'A missed case', effect: 'A wrong release decision', severity, probability, detectability, mitigation: 'A run over known records', residual: 'low' }] })
    recordPlan(agent(planner), id, { summary: 'Small change behind a check.', steps: ['write it', 'run the check', 'hand to review'], rollback: 'Revert the commit.', test_strategy: 'Run over the known records.' })
  }
  const build = (id, { file, content, by = 'implementer', summary }) => {
    project.write(file, content)
    recordWork(agent(by), id, { summary, files: [file] })
  }
  const prove = (id, { by = 'test-engineer', command = PASSING, title = 'Check over the known records' } = {}) => addEvidenceRun(agent(by), id, { command, covers: ['R1'], title })
  const review = (id, verdict, reasoning, { by = 'skeptic', findings = [], lens = 'correctness' } = {}) => recordReview(agent(by), id, { verdict, reasoning, findings, lens })

  // CR-0001: a clean pass.
  const parse = define({ title: 'Show batch record fields on the review screen', reason: 'Reviewers open a PDF for every field today.', scope: ['code/parse.js'], sources: [HS.parse], requirement: 'Every field of a batch record is shown on the review screen.', acceptance: 'A run over three known records shows every field.' })
  prepare(parse, { hazard: 'A field is shown with the wrong value' })
  build(parse, { file: 'code/parse.js', content: 'export const fields = (record) => Object.entries(record)\n', summary: 'Parsed the record into fields.' })
  prove(parse)
  review(parse, 'approve', 'Compared the screen with the three source PDFs field by field.')
  project.advance(2 * DAY_MS)
  approveBoth(parse)
  closeChange(agent('eng-director'), parse)

  // CR-0002: the skeptic sends it back once.
  project.advance(5 * DAY_MS)
  const deviations = define({ title: 'List every deviation on one screen', reason: 'A deviation buried on page 14 was missed last quarter.', scope: ['code/deviations.js'], sources: [HS.deviations], requirement: 'Every deviation in a batch record is listed on the review screen.', acceptance: 'A run over a record with three deviations lists all three.' })
  prepare(deviations, { hazard: 'A deviation is not listed', severity: 5, probability: 3, detectability: 4 })
  build(deviations, { file: 'code/deviations.js', content: 'export const list = (record) => record.deviations.slice(0, 2)\n', summary: 'Listed deviations.' })
  prove(deviations)
  review(deviations, 'reject', 'The list stops after two entries.', { findings: [{ severity: 'blocker', claim: 'A record with three deviations shows two.', proof: 'code/deviations.js slices the list to 2.' }] })
  project.advance(DAY_MS)
  build(deviations, { file: 'code/deviations.js', content: 'export const list = (record) => record.deviations\n', summary: 'Removed the cap on the list.' })
  prove(deviations)
  review(deviations, 'approve', 'Ran records with 0, 1, 3 and 40 deviations: all listed.')
  project.advance(DAY_MS)
  approveBoth(deviations)
  closeChange(agent('eng-director'), deviations)

  // CR-0003: a failing run, then a pass, released. A deviation is found in it later.
  project.advance(6 * DAY_MS)
  const signature = define({ title: 'Electronic signature on release', reason: 'Release is signed on paper today.', scope: ['code/sign.js'], sources: [HS.signature], requirement: 'A release records who signed, when, and the meaning of the signature.', acceptance: 'A run shows all three on a released record.' })
  prepare(signature, { hazard: 'A release is recorded without its signer', severity: 5, probability: 2, detectability: 2 })
  build(signature, { file: 'code/sign.js', content: 'export const release = (record, who) => ({ ...record, released_by: who })\n', summary: 'Recorded the signer on release.' })
  prove(signature, { command: FAILING, title: 'Release signature check' })
  build(signature, { file: 'code/sign.js', content: 'export const release = (record, who, meaning) => ({ ...record, released_by: who, released_at: Date.now(), meaning })\n', summary: 'Added the time and the meaning.' })
  prove(signature, { title: 'Release signature check' })
  review(signature, 'approve', 'Signer, time and meaning are all on the record.')
  project.advance(3 * DAY_MS)
  approveBoth(signature)
  closeChange(agent('eng-director'), signature)

  // CR-0004: marketing content, rejected by the fact checker and then by a human.
  project.advance(7 * DAY_MS)
  const writerV1 = project.agent('content-writer', { model: 'claude-sonnet-5-5', agent_version: '1.0.0' })
  const post = define({ title: 'LinkedIn post: launch announcement', reason: 'The product launches in three weeks.', kind: 'content', scope: ['content/launch-post.md'], sources: [HS.claims], requirement: 'Every number in the post has a source a reader can open.', acceptance: 'A run checks each number against the sources file.', by: 'marketing-director' })
  prepare(post, { hazard: 'The post states a result nobody measured', severity: 4, probability: 3, detectability: 3, planner: 'marketing-director' })
  project.write('content/launch-post.md', 'Cut batch review time by 90%.\n')
  recordWork(writerV1, post, { summary: 'Drafted the launch post.', files: ['content/launch-post.md'] })
  prove(post, { by: 'marketing-director', title: 'Numbers against sources' })
  review(post, 'reject', 'The 90% figure has no source.', { by: 'fact-checker', lens: 'claims', findings: [{ severity: 'blocker', claim: '"Cut batch review time by 90%" is not in the sources file.', proof: 'No measurement exists; the pilot has not run.' }] })
  project.write('content/launch-post.md', 'In our own pilot, review took 4 hours less per batch.\n')
  recordWork(writerV1, post, { summary: 'Replaced the figure with the pilot number.', files: ['content/launch-post.md'] })
  prove(post, { by: 'marketing-director', title: 'Numbers against sources' })
  review(post, 'approve', 'The pilot number matches the sources file.', { by: 'fact-checker', lens: 'claims' })
  project.advance(DAY_MS)
  sign(post, 'ana', { meaning: 'rejection', reason: 'The pilot was one site for two weeks. Say that, or leave the number out.' })
  project.write('content/launch-post.md', 'At one pilot site, over two weeks, review took 4 hours less per batch.\n')
  recordWork(writerV1, post, { summary: 'Stated the size of the pilot.', files: ['content/launch-post.md'] })
  prove(post, { by: 'marketing-director', title: 'Numbers against sources' })
  review(post, 'approve', 'The claim now says what was measured and where.', { by: 'fact-checker', lens: 'claims' })
  project.advance(DAY_MS)
  approveBoth(post)
  closeChange(agent('marketing-director'), post)

  // CR-0005: the content writer's instructions are refined after two rejections.
  project.advance(2 * DAY_MS)
  const refine = define({ title: 'Content writer: state the basis of every number', reason: 'Two rejections on the launch post for unsupported figures.', kind: 'agent', scope: ['org/agents/content-writer.json'], sources: [HS.claims], requirement: 'The content writer states where each number comes from, in the draft itself.', acceptance: 'A run over three drafts finds a source next to every number.', by: 'quality-director' })
  prepare(refine, { hazard: 'The writer adds sources that do not exist', severity: 4, probability: 2, detectability: 3, planner: 'quality-director' })
  project.write('org/agents/content-writer.json', `${JSON.stringify(AGENTS.find((item) => item.id === 'content-writer'), null, 2)}\n`)
  recordWork(agent('quality-director'), refine, { summary: 'Version 1.1.0: every number carries its source and the size of the sample.', files: ['org/agents/content-writer.json'] })
  prove(refine, { by: 'test-engineer', title: 'Three drafts, numbers and sources' })
  review(refine, 'approve', 'Ran the new instructions on three briefs: every figure is sourced.')
  approveBoth(refine)
  closeChange(agent('quality-director'), refine)

  // The deviation in CR-0003, and CR-0006, the change that corrects it (waiting for the second signature).
  project.advance(4 * DAY_MS)
  const fix = openChange(agent('eng-director'), { title: 'Release time in UTC, not local time', reason: 'Two sites in different time zones showed releases out of order.', scope: ['code/sign.js'], sources: [HS.signature], corrects: signature })
  recordDeviation(agent('skeptic'), signature, { summary: 'Release times are recorded in local time, so records from two sites sort wrongly.', root_cause: 'The check ran on one machine in one time zone.', severity: 'major', attributed_to: 'agent:test-engineer', corrective: fix.id })
  addRequirement(agent('requirements-analyst'), fix.id, { text: 'Release times are recorded in UTC.', acceptance: 'A run with two time zones sorts releases correctly.', sources: [HS.signature] })
  sign(fix.id, 'ana', { meaning: 'requirements-approval' })
  prepare(fix.id, { hazard: 'Old records keep local times', severity: 3, probability: 4, detectability: 2 })
  build(fix.id, { file: 'code/sign.js', content: 'export const release = (record, who, meaning) => ({ ...record, released_by: who, released_at: new Date().toISOString(), meaning })\n', summary: 'Recorded the release time in UTC.' })
  prove(fix.id, { title: 'Two time zones' })
  review(fix.id, 'approve', 'Sorted releases from two zones: order is right.')
  sign(fix.id, 'ana', { meaning: 'approval' })

  // CR-0007: content by the refined writer passes first time and waits for both signatures.
  project.advance(5 * DAY_MS)
  const landing = define({ title: 'Landing page: what the pilot showed', reason: 'The launch page needs the pilot result.', kind: 'content', scope: ['content/landing.md'], sources: [HS.claims], requirement: 'Every number on the landing page has a source a reader can open.', acceptance: 'A run checks each number against the sources file.', by: 'marketing-director' })
  prepare(landing, { hazard: 'The page overstates the pilot', severity: 4, probability: 2, detectability: 3, planner: 'marketing-director' })
  build(landing, { file: 'content/landing.md', content: 'At one pilot site, over two weeks: 4 hours less review per batch (source: pilot report, p. 3).\n', by: 'content-writer', summary: 'Wrote the pilot section with its source.' })
  prove(landing, { by: 'marketing-director', title: 'Numbers against sources' })
  review(landing, 'approve', 'Every number is sourced and the sample is stated.', { by: 'fact-checker', lens: 'claims' })

  // CR-0008: CRM work that cannot start: its source has not been attested, so the requirements gate is open.
  project.advance(3 * DAY_MS)
  const outreach = define({ title: 'Outreach sequence for QA managers', reason: 'The owner asked to start with paper-based sites.', kind: 'content', scope: ['content/outreach.md'], sources: [HS.outreach], requirement: 'The sequence goes only to QA managers at sites that review on paper.', acceptance: 'A run over the list shows the filter.', by: 'crm-director', attested: false })

  // CR-0009: cancelled. CR-0010: rejected by the skeptic and waiting for rework.
  const guide = define({ title: 'One-page guide for reviewers', reason: 'Reviewers asked for a guide.', kind: 'docs', scope: ['content/guide.md'], sources: [HS.training], requirement: 'A reviewer can follow the guide without help.', acceptance: 'A run checks the guide covers each screen.', approveRequirements: false })
  cancelChange(agent('eng-director'), guide, { reason: 'Folded into the training plan; no separate change needed.' })
  project.advance(2 * DAY_MS)
  const filter = define({ title: 'Filter the review queue by shift', reason: 'Night-shift reviews pile up.', scope: ['code/queue.js'], sources: [HS.parse], requirement: 'A reviewer can filter the queue by shift.', acceptance: 'A run shows only the chosen shift.' })
  prepare(filter, { hazard: 'A record is hidden by the filter', severity: 4, probability: 2, detectability: 3 })
  build(filter, { file: 'code/queue.js', content: 'export const byShift = (queue, shift) => queue.filter((item) => item.shift == shift)\n', summary: 'Added the shift filter.' })
  prove(filter, { title: 'Shift filter' })
  review(filter, 'reject', 'Records with no shift vanish from every view.', { findings: [{ severity: 'major', claim: 'A record with shift unset is in no filtered view.', proof: 'byShift(queue, "day") and byShift(queue, "night") both drop it.' }] })

  // --- Usage: ten weeks, moving from engineering to marketing and CRM ----------------------------------------
  const byDepartment = {}
  for (const item of AGENTS) (byDepartment[item.department] ??= []).push(item)
  const rows = []
  for (let week = 0; week < WEEKS; week += 1) {
    const date = new Date(START + week * DAYS_PER_WEEK * DAY_MS + 2 * DAY_MS).toISOString().slice(0, 10)
    for (const [department, portion] of Object.entries(share(week))) {
      const members = byDepartment[department]
      members.forEach((member, index) => {
        // The first agent listed in a department carries a little more than the rest.
        const weight = (index === 0 ? 1.5 : 1) / (members.length + 0.5)
        const tokens = Math.round(WEEKLY_TOKENS * portion * weight)
        rows.push({ date, agent: member.id, tokens_in: Math.round(tokens * INPUT_SHARE), tokens_out: Math.round(tokens * (1 - INPUT_SHARE)), tool_calls: Math.round(tokens / 9_000), duration_ms: tokens, runs: 3 + (week % 3), source: 'sim' })
      })
    }
  }
  addUsage(project.root, rows, { contributor: 'scenario' })

  return { project, ids: { parse, deviations, signature, post, refine, fix: fix.id, landing, outreach, guide, filter }, statements: HS, records: { kickoff, slack } }
}
