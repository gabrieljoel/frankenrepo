// Config: the files under change control that tell the engine what kind of project this is.
// The engine owns the shapes (here); the content lives in qms/, org/ and workflows/.
import fs from 'node:fs'
import path from 'node:path'
import { agentProblems } from './agent-edit.mjs'
import { enforcementProblems, procedureIds } from './enforcement.mjs'
import { ID, TIERS } from './events.mjs'
import { DIRS, FILES, at } from './paths.mjs'
import { bool, int, list, matching, nullable, oneOf, record, shape, str, text, validate } from './schema.mjs'
import { fail, readJson, readJsonIf } from './util.mjs'
import { stepProblems } from './workflow-edit.mjs'
import { textProblem } from './text.mjs'

export const SCHEMA_IDS = {
  project: 'frankenrepo.project.v1',
  taxonomy: 'frankenrepo.taxonomy.v1',
  signers: 'frankenrepo.signers.v1',
  reference: 'frankenrepo.reference.v1',
  controls: 'frankenrepo.controls.v1',
  departments: 'frankenrepo.departments.v1',
  agent: 'frankenrepo.agent.v1',
  workflow: 'frankenrepo.workflow.v1',
}

export const GATE_KEYS = ['requirements', 'requirements_approval', 'risk', 'plan', 'evidence', 'review', 'approval']
export const STEP_KINDS = ['task', 'gate', 'review', 'human']
export const AGENT_ROLES = ['director', 'specialist', 'verifier']
export const AGENT_STATUSES = ['draft', 'active', 'suspended', 'retired']
export const VERIFICATION_STATUSES = ['unverified', 'web-checked', 'human-verified']
export const ENFORCEMENT_KINDS = ['engine', 'ci', 'hook', 'github', 'procedure']

export const tierRank = (tier) => TIERS.indexOf(tier)
export const maxTier = (...tiers) => tiers.filter((tier) => TIERS.includes(tier)).reduce((a, b) => (tierRank(b) > tierRank(a) ? b : a), TIERS[0])

const schemaId = (id) => ({ type: 'string', enum: [id] })
const slug = matching(ID.slug)
const tier = oneOf(...TIERS)

const GATE_SCHEMAS = {
  requirements: record({ required: bool, min: int(0), acceptance: bool, trace: bool, sources_attested: bool }, ['min', 'acceptance', 'trace', 'sources_attested']),
  requirements_approval: record({ required: bool, roles: list(str()) }, ['roles']),
  risk: record({ required: bool, method: oneOf('simple', 'fmea') }, ['method']),
  plan: record({ required: bool, rollback: bool }, ['rollback']),
  evidence: record({ required: bool, min: int(0), cover_requirements: bool, executed: bool }, ['min', 'cover_requirements', 'executed']),
  review: record({ required: bool, min_approvals: int(1), independent: bool }, ['min_approvals', 'independent']),
  approval: record({ required: bool, roles: list(str()), distinct: bool, distinct_from_author: bool }, ['roles', 'distinct', 'distinct_from_author']),
}

const TIER_SCHEMA = shape(
  {
    name: str(),
    summary: str(),
    example: text,
    gates: record(GATE_SCHEMAS),
    enforcement: record({ edit_guard: oneOf('off', 'warn', 'block'), manifest_binding: bool, signature_method: oneOf('typed', 'ssh') }),
  },
  ['name', 'summary', 'gates', 'enforcement'],
)

const SCHEMAS = {
  project: shape(
    {
      schema: schemaId(SCHEMA_IDS.project),
      name: slug,
      title: str(),
      description: text,
      type: slug,
      tier,
      classification: { type: 'object' },
      stage: text,
      owners: list(slug),
      governed: list(str()),
      demo: bool,
      template: shape({ name: str(), version: str() }, ['name', 'version']),
    },
    ['schema', 'name', 'title', 'type', 'tier', 'governed'],
  ),
  taxonomy: shape(
    {
      schema: schemaId(SCHEMA_IDS.taxonomy),
      version: str(),
      dimensions: { type: 'object' },
      project_types: { type: 'object' },
      tiers: { type: 'object' },
      stages: { type: 'object' },
    },
    ['schema', 'version', 'dimensions', 'project_types', 'tiers'],
  ),
  signers: shape(
    {
      schema: schemaId(SCHEMA_IDS.signers),
      signers: list(
        shape(
          { id: slug, name: str(), email: text, roles: list(str(), 1), status: oneOf('active', 'revoked'), ssh_public_key: text, github: text, added: text },
          ['id', 'name', 'roles', 'status'],
        ),
      ),
    },
    ['schema', 'signers'],
  ),
  reference: shape(
    {
      schema: schemaId(SCHEMA_IDS.reference),
      id: slug,
      title: str(),
      short: str(),
      publisher: str(),
      edition: str(),
      kind: oneOf('standard', 'regulation', 'guidance'),
      jurisdiction: text,
      url: text,
      license: text,
      status: oneOf('current', 'superseded', 'draft', 'unknown'),
      clauses: list(
        shape(
          {
            id: matching(ID.clause),
            locator: str(),
            title: str(),
            summary: str(),
            url: text,
            topics: list(str()),
            verification: shape({ status: oneOf(...VERIFICATION_STATUSES), method: text, by: text, at: text, model: text, source_url: text }, ['status']),
          },
          ['id', 'locator', 'title', 'summary', 'verification'],
        ),
      ),
    },
    ['schema', 'id', 'title', 'short', 'publisher', 'edition', 'kind', 'status', 'clauses'],
  ),
  controls: shape(
    {
      schema: schemaId(SCHEMA_IDS.controls),
      version: str(),
      controls: list(
        shape(
          {
            id: matching('^[A-Z]{2,4}-\\d{2,}$'),
            family: str(),
            title: str(),
            statement: str(),
            tiers: list(tier, 1),
            enforced_by: shape({ kind: oneOf(...ENFORCEMENT_KINDS), where: str() }, ['kind', 'where']),
            refs: list(matching(ID.clause)),
            evidence_of_operation: text,
          },
          ['id', 'family', 'title', 'statement', 'tiers', 'enforced_by', 'refs'],
        ),
      ),
    },
    ['schema', 'version', 'controls'],
  ),
  departments: shape(
    {
      schema: schemaId(SCHEMA_IDS.departments),
      departments: list(shape({ id: slug, name: str(), mission: str(), director: slug }, ['id', 'name', 'mission']), 1),
    },
    ['schema', 'departments'],
  ),
  agent: shape(
    {
      schema: schemaId(SCHEMA_IDS.agent),
      id: slug,
      name: str(),
      department: slug,
      role: oneOf(...AGENT_ROLES),
      reports_to: nullable(slug),
      version: matching('^\\d+\\.\\d+\\.\\d+$'),
      status: oneOf(...AGENT_STATUSES),
      mission: str(),
      responsibilities: list(str(), 1),
      inputs: list(str()),
      outputs: list(str()),
      never: list(str()),
      tools: list(str()),
      model: matching('^(inherit|opus|sonnet|haiku|fable|claude-[a-z0-9-]+)$'),
      effort: oneOf('low', 'medium', 'high', 'xhigh', 'max'),
      instructions: str(),
      qualification: list(shape({ scenario: str(), expect: str() }, ['scenario', 'expect'])),
      kpis: list(str()),
    },
    ['schema', 'id', 'name', 'department', 'role', 'reports_to', 'version', 'status', 'mission', 'responsibilities', 'tools', 'model', 'instructions'],
  ),
  workflow: shape(
    {
      schema: schemaId(SCHEMA_IDS.workflow),
      name: slug,
      title: str(),
      description: str(),
      whenToUse: text,
      owner: text,
      args: list(shape({ name: str(), required: bool, description: text }, ['name'])),
      steps: list(shape({ id: slug, title: str(), kind: oneOf(...STEP_KINDS), detail: text, agent: slug, instructions: text }, ['id', 'title', 'kind']), 1),
    },
    ['schema', 'name', 'title', 'description', 'steps'],
  ),
}

export const configSchema = (name) => SCHEMAS[name]

const jsonFiles = (dir) =>
  fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => path.join(dir, name))
    : []

export const loadProject = (root) => readJson(at(root, FILES.project))
export const loadTaxonomy = (root) => readJson(at(root, FILES.taxonomy))
export const loadSigners = (root) => readJsonIf(at(root, FILES.signers), { schema: SCHEMA_IDS.signers, signers: [] }).signers ?? []
export const loadReferences = (root) => jsonFiles(at(root, DIRS.references)).map(readJson)
export const loadControls = (root) => readJsonIf(at(root, FILES.controls), { schema: SCHEMA_IDS.controls, version: '0.0.0', controls: [] })
export const loadDepartments = (root) => readJsonIf(at(root, FILES.departments), { schema: SCHEMA_IDS.departments, departments: [] }).departments ?? []
export const loadAgents = (root) => jsonFiles(at(root, DIRS.agents)).map(readJson)
export const loadWorkflows = (root) => jsonFiles(at(root, DIRS.workflows)).map(readJson)

export function loadAgent(root, id) {
  const file = at(root, DIRS.agents, `${id}.json`)
  return fs.existsSync(file) ? readJson(file) : null
}

export function tierOf(taxonomy, tierId) {
  const def = taxonomy.tiers?.[tierId]
  if (!def) fail('unknown-tier', `Tier ${tierId} is not defined in ${FILES.taxonomy}. Tiers: ${Object.keys(taxonomy.tiers ?? {}).join(', ')}.`)
  return { id: tierId, ...def }
}

// Every clause id in the reference library, for checking that a requirement or control cites something real.
export function clauseIndex(references) {
  const index = new Map()
  for (const reference of references) for (const clause of reference.clauses ?? []) index.set(clause.id, { ...clause, standard: reference.id, standard_short: reference.short })
  return index
}

// The tier a project needs: the highest of its type's default and every classification answer's floor.
export function requiredTier(taxonomy, type, classification = {}) {
  const reasons = []
  const typeDef = taxonomy.project_types?.[type]
  let result = typeDef?.tier ?? TIERS[0]
  if (typeDef) reasons.push({ source: `type:${type}`, tier: typeDef.tier, label: typeDef.label })
  for (const [dimension, answer] of Object.entries(classification)) {
    for (const value of [].concat(answer)) {
      const def = taxonomy.dimensions?.[dimension]?.values?.[value]
      if (!def) continue
      reasons.push({ source: `${dimension}:${value}`, tier: def.min_tier, label: def.label })
      result = maxTier(result, def.min_tier)
    }
  }
  return { tier: result, reasons }
}

// Validate every config file. Returns problems instead of throwing, so one bad file does not hide the rest.
export function validateConfig(root) {
  const problems = []
  const add = (level, code, where, message) => problems.push({ level, code, where, message: `${where}: ${message}` })
  const check = (name, file, value) => {
    for (const error of validate(SCHEMAS[name], value, name)) add('error', 'bad-config', file, error)
  }
  const load = (file, required = true) => {
    const absolute = at(root, file)
    if (!fs.existsSync(absolute)) {
      if (required) add('error', 'missing-config', file, 'file is missing')
      return null
    }
    try {
      return readJson(absolute)
    } catch (error) {
      add('error', 'bad-json', file, error.message)
      return null
    }
  }
  const rel = (file) => path.relative(root, file).split(path.sep).join('/')
  const loadEach = (dir) =>
    jsonFiles(at(root, dir))
      .map((file) => ({ file: rel(file), value: load(rel(file)) }))
      .filter((entry) => entry.value)

  const project = load(FILES.project)
  const taxonomy = load(FILES.taxonomy)
  if (project) check('project', FILES.project, project)
  if (taxonomy) {
    check('taxonomy', FILES.taxonomy, taxonomy)
    for (const tierId of TIERS) {
      const def = taxonomy.tiers?.[tierId]
      if (!def) add('error', 'missing-tier', FILES.taxonomy, `tier ${tierId} is not defined`)
      else for (const error of validate(TIER_SCHEMA, def, `tiers.${tierId}`)) add('error', 'bad-tier', FILES.taxonomy, error)
    }
    for (const [typeId, def] of Object.entries(taxonomy.project_types ?? {})) {
      if (!TIERS.includes(def?.tier)) add('error', 'bad-type', FILES.taxonomy, `project_types.${typeId}.tier must be one of ${TIERS.join(', ')}`)
    }
    for (const [dimension, def] of Object.entries(taxonomy.dimensions ?? {})) {
      for (const [value, valueDef] of Object.entries(def?.values ?? {})) {
        if (!TIERS.includes(valueDef?.min_tier)) add('error', 'bad-dimension', FILES.taxonomy, `dimensions.${dimension}.values.${value}.min_tier must be one of ${TIERS.join(', ')}`)
      }
    }
  }
  if (project && taxonomy) {
    if (!taxonomy.project_types?.[project.type]) add('error', 'unknown-type', FILES.project, `type "${project.type}" is not defined in ${FILES.taxonomy}`)
    const needed = requiredTier(taxonomy, project.type, project.classification ?? {})
    if (tierRank(project.tier) < tierRank(needed.tier)) {
      const why = needed.reasons.filter((reason) => reason.tier === needed.tier).map((reason) => reason.source).join(', ')
      add('error', 'tier-too-low', FILES.project, `tier ${project.tier} is below ${needed.tier}, which this project's classification requires (${why})`)
    }
  }

  const signersFile = load(FILES.signers, false)
  if (signersFile) {
    check('signers', FILES.signers, signersFile)
    const seen = new Set()
    for (const signer of signersFile.signers ?? []) {
      if (seen.has(signer.id)) add('error', 'duplicate-signer', FILES.signers, `signer "${signer.id}" appears twice`)
      seen.add(signer.id)
    }
  }

  const references = loadEach(DIRS.references)
  const clauses = new Set()
  for (const { file, value } of references) {
    check('reference', file, value)
    if (`${value.id}.json` !== path.basename(file)) add('error', 'file-name', file, `file name must be ${value.id}.json`)
    for (const clause of value.clauses ?? []) {
      if (!String(clause.id).startsWith(`${value.id}:`)) add('error', 'clause-id', file, `clause "${clause.id}" must start with "${value.id}:"`)
      if (clauses.has(clause.id)) add('error', 'duplicate-clause', file, `clause "${clause.id}" appears twice`)
      clauses.add(clause.id)
    }
  }

  const controls = load(FILES.controls, false)
  if (controls) {
    check('controls', FILES.controls, controls)
    const seen = new Set()
    for (const control of controls.controls ?? []) {
      if (seen.has(control.id)) add('error', 'duplicate-control', FILES.controls, `control "${control.id}" appears twice`)
      seen.add(control.id)
      for (const ref of control.refs ?? []) if (!clauses.has(ref)) add('error', 'unknown-ref', FILES.controls, `control ${control.id} cites "${ref}", which is not in ${DIRS.references}/`)
      for (const problem of enforcementProblems(control.enforced_by, procedureIds(root))) add('error', problem.code, FILES.controls, `control ${control.id} ${problem.message}`)
    }
  }

  const departmentsFile = load(FILES.departments, false)
  const departmentIds = new Set((departmentsFile?.departments ?? []).map((department) => department.id))
  if (departmentsFile) check('departments', FILES.departments, departmentsFile)
  const agents = loadEach(DIRS.agents)
  const agentIds = new Set(agents.map(({ value }) => value.id))
  for (const { file, value } of agents) {
    check('agent', file, value)
    if (`${value.id}.json` !== path.basename(file)) add('error', 'file-name', file, `file name must be ${value.id}.json`)
    // The same rules the control room's "new agent" form applies: lib/agent-edit.mjs owns them.
    for (const problem of agentProblems(value, { departmentIds: departmentsFile ? [...departmentIds] : null, agentIds: [...agentIds], textProblem })) add(problem.level ?? 'error', problem.code, file, problem.message)
  }
  for (const department of departmentsFile?.departments ?? []) {
    if (department.director && agents.length && !agentIds.has(department.director)) add('error', 'unknown-director', FILES.departments, `director "${department.director}" of ${department.id} is not an agent`)
  }

  for (const { file, value } of loadEach(DIRS.workflows)) {
    check('workflow', file, value)
    if (`${value.name}.json` !== path.basename(file)) add('error', 'file-name', file, `file name must be ${value.name}.json`)
    // The same rules the control room's workflow builder applies: lib/workflow-edit.mjs owns them.
    for (const problem of stepProblems(value, { agentIds: agents.length ? [...agentIds] : null })) add('error', problem.code, file, problem.message)
  }
  return problems
}
