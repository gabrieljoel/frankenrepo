// Human record commands: keep what a human actually said, and let them sign for it.
import { addStatement, attestStatements, loadHumanRecords, openHumanRecord, say, withdrawStatement } from '../lib/human.mjs'
import { HUMAN_RECORD_KINDS, STATEMENT_ORIGINS } from '../lib/events.mjs'
import { visible } from '../lib/text.mjs'
import { fail } from '../lib/util.mjs'

const GROUP = 'Human record'
const TEXT_COLUMN = 96

const needRecord = (positionals, usage) => {
  if (!positionals[0]) fail('usage', `Which record? Usage: ${usage}`)
  return positionals[0]
}

const statementLine = (statement) => {
  const mark = statement.withdrawn ? 'withdrawn ' : statement.attested ? 'attested  ' : 'UNATTESTED'
  const flat = statement.text.replace(/\s+/g, ' ')
  return `  ${statement.id}  ${mark}  ${statement.at ? `[${statement.at}] ` : ''}${flat.length > TEXT_COLUMN ? `${flat.slice(0, TEXT_COLUMN - 1)}…` : flat}`
}

const humanNew = {
  name: 'human new',
  group: GROUP,
  summary: 'Open a human record for a meeting, a message or a document',
  usage: './franken human new --title "<what this is>" [--kind meeting-transcript] [--occurred-at 2026-12-02] [--participant "<name>"]...',
  options: {
    title: { type: 'string', required: true, help: 'what this record holds' },
    kind: { type: 'string', help: `one of ${HUMAN_RECORD_KINDS.join(', ')} (default meeting-transcript)` },
    'occurred-at': { type: 'string', help: 'when it was said, if known' },
    participant: { type: 'list', help: 'who took part; repeat for more' },
    note: { type: 'string', help: 'how the words were captured, and anything left out' },
  },
  run(ctx, { opts }) {
    const { id } = openHumanRecord(ctx, { title: opts.title, kind: opts.kind, occurred_at: opts.occurred_at ?? null, participants: opts.participant ?? opts.participants ?? [], note: opts.note ?? '' })
    return { text: [`Opened ${id}.`, `Add what was said: ./franken human add ${id} --text "<their exact words>" --speaker "<who>"`], data: { ok: true, id } }
  },
}

const humanAdd = {
  name: 'human add',
  group: GROUP,
  summary: 'Record a statement word for word. It stays unattested until a registered signer attests it',
  usage: './franken human add HR-0001 --text "<their exact words>" --speaker "<who>" [--at 16:17] [--kind directive|context] [--lang es]',
  options: {
    text: { type: 'string', required: true, help: 'the exact words, not a summary' },
    speaker: { type: 'string', help: 'who said it' },
    at: { type: 'string', help: 'where in the source: a timestamp, a page, a message link' },
    kind: { type: 'string', help: 'directive (something to do) or context (default directive)' },
    lang: { type: 'string', help: 'language of the words (es, en, ...)' },
    origin: { type: 'string', help: `one of ${STATEMENT_ORIGINS.join(', ')} (default transcribed)` },
  },
  run(ctx, { opts, positionals }) {
    const record = needRecord(positionals, humanAdd.usage)
    const { id } = addStatement(ctx, record, { text: opts.text, speaker: opts.speaker, at: opts.at, lang: opts.lang, kind: opts.kind, origin: opts.origin })
    return { text: `Recorded ${id} in ${record} (not attested yet).`, data: { ok: true, id, record } }
  },
}

const humanSay = {
  name: 'human say',
  group: GROUP,
  summary: 'A human types a statement directly. Typing it is the attestation',
  usage: './franken human say "<what you want on the record>" [--kind directive|context]',
  options: { kind: { type: 'string', help: 'directive or context (default directive)' }, as: { type: 'string', help: 'signer id, when your git email does not identify you' } },
  run(ctx, { opts, positionals }) {
    const text = positionals.join(' ').trim()
    if (!text) fail('usage', `Say what? Usage: ${humanSay.usage}`)
    const result = say(ctx, text, { kind: opts.kind, as: opts.as })
    return { text: `Recorded and attested as ${result.id} in ${result.record}.`, data: { ok: true, ...result } }
  },
}

const humanAttest = {
  name: 'human attest',
  group: GROUP,
  summary: 'A human signs for statements someone else wrote down',
  usage: './franken human attest HR-0001 [--id HS-0003]... [--method typed|ssh]',
  options: {
    id: { type: 'list', split: true, help: 'only these statements (default: every unattested one in the record)' },
    method: { type: 'string', help: 'typed or ssh (default typed)' },
    key: { type: 'string', help: 'SSH private key to sign with' },
    as: { type: 'string', help: 'signer id, when your git email does not identify you' },
  },
  async run(ctx, { opts, positionals }) {
    const record = needRecord(positionals, humanAttest.usage)
    const event = await attestStatements(ctx, record, { ids: opts.id ?? opts.ids, method: opts.method, key: opts.key, as: opts.as })
    return { text: `Attested ${event.data.ids.length} statement(s) in ${record}.`, data: { ok: true, record, ids: event.data.ids } }
  },
}

const humanWithdraw = {
  name: 'human withdraw',
  group: GROUP,
  summary: 'Withdraw a statement that was recorded wrongly. It stays in the record, marked withdrawn',
  usage: './franken human withdraw HR-0001 --id HS-0003 --reason "<why>"',
  options: { id: { type: 'string', required: true, help: 'the statement' }, reason: { type: 'string', required: true, help: 'why it is withdrawn' } },
  run(ctx, { opts, positionals }) {
    const record = needRecord(positionals, humanWithdraw.usage)
    withdrawStatement(ctx, record, { id: opts.id, reason: opts.reason })
    return { text: `${opts.id} withdrawn.`, data: { ok: true } }
  },
}

const humanList = {
  name: 'human list',
  group: GROUP,
  summary: 'Every human record, or the statements in one',
  usage: './franken human list [HR-0001]',
  options: {},
  run(ctx, { positionals }) {
    const records = loadHumanRecords(ctx.root)
    if (positionals[0]) {
      const record = records.find((item) => item.id === positionals[0])
      if (!record) fail('unknown-record', `${positionals[0]} does not exist.`)
      const head = [`${record.id}  ${record.title}`, `  ${record.kind}${record.occurred_at ? `, ${record.occurred_at}` : ''}${record.participants.length ? `, with ${record.participants.join(', ')}` : ''}`, ...(record.note ? [`  note: ${record.note}`] : []), '']
      return { text: [...head, ...record.statements.map(statementLine)].map((line) => visible(line)), data: record }
    }
    if (!records.length) return { text: 'No human records yet. Start one: ./franken human new --title "<what this is>"', data: [] }
    const lines = records.map((record) => {
      const live = record.statements.filter((statement) => !statement.withdrawn)
      return `${record.id}  ${String(live.filter((statement) => statement.attested).length).padStart(3)}/${String(live.length).padEnd(3)} attested  ${record.title}`
    })
    return { text: lines.map((line) => visible(line)), data: records.map(({ id, title, kind, statements }) => ({ id, title, kind, statements: statements.length, attested: statements.filter((statement) => statement.attested).length })) }
  },
}

export default [humanNew, humanAdd, humanSay, humanAttest, humanWithdraw, humanList]
