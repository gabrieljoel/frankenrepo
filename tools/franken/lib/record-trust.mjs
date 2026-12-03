// Can sign and close trust the change records they read? Both judge a change partly by other change records: a
// rejection carried from a cancelled change (CONTRACT C10) depends on the times of cancels and reviews in several
// records. A record whose chain does not verify, or one written with an overridden clock (FRANKEN_NOW) in a project
// that is not a demo, can move those times, so verify rejects it, and sign and close refuse while it is there.
// The messages are verify's own (lib/check.mjs uses the same words), so the two never disagree.
import fs from 'node:fs'
import { loadProject } from './config.mjs'
import { listStreamIds, parseStream, streamFile, verifyEvents } from './ledger.mjs'
import { fail } from './util.mjs'

export const SIMULATED_CLOCK = 'written with an overridden clock, which only a demo project may do'

const isDemo = (root) => {
  try {
    return loadProject(root).demo === true
  } catch {
    return false
  }
}

// What verify would report as an error in the change records, as "<where>: <message>" lines.
export function untrustedChangeRecords(root) {
  const demo = isDemo(root)
  const problems = []
  for (const id of listStreamIds(root, 'CR')) {
    const { events, problems: parseProblems } = parseStream(fs.readFileSync(streamFile(root, id), 'utf8'), id)
    const chain = parseProblems.length ? [] : verifyEvents(events, id)
    for (const problem of [...parseProblems, ...chain]) problems.push(`${id}: ${problem.message}`)
    if (demo) continue
    for (const event of events) if (event?.clock === 'simulated') problems.push(`${id}#${event.seq}: ${SIMULATED_CLOCK}`)
  }
  return problems
}

// Refuse to sign or close while verify fails for a change record. `what` is "signed" or "closed".
export function needTrustedRecords(root, id, what) {
  const problems = untrustedChangeRecords(root)
  if (!problems.length) return
  fail(
    'records-unverified',
    [
      `${id} cannot be ${what} while ./franken verify fails for the change records. Sign and close compare times across records (a rejection carried from a cancelled change), so they trust none of them until verify passes:`,
      ...problems.map((problem) => `  - ${problem}`),
      'Run ./franken verify to see every problem. FRANKEN_NOW belongs only in a demo project: unset it. A branch whose records fail verify fails ./franken check too and cannot merge; take it back to a commit before the bad entry and record those steps again.',
    ].join('\n'),
  )
}
