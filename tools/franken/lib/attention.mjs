// Two ways a change can stop counting without anything in it being wrong, said the same way by check and status:
// - it was opened at a tier below the project's current tier (the tier was raised while it was open);
// - it was renumbered (./franken renumber) and the signatures made under its old id no longer count.
import { tierRank } from './config.mjs'

// A change keeps the tier it was opened at, and a change below the project's tier covers nothing.
export const isBelowTier = (changeTier, projectTier) => tierRank(changeTier) < tierRank(projectTier)

// The words check and status share. `where` names what sets the project's tier: a base branch, or qms/project.json.
export const belowTierWhy = (id, changeTier, projectTier, where) => `${id} was opened at tier ${changeTier}, below tier ${projectTier} that ${where} sets, and a change below the project's tier covers nothing.`
export const belowTierFix = (id, projectTier) => `Cancel it (./franken cancel ${id} --reason "opened below the project's tier") and open a new change at tier ${projectTier} (./franken open).`

// The note ./franken renumber appends starts with these words; status reads them back.
export const RENUMBER_NOTE = /^Renumbered from (CR-\d{4,}); (\d+) signature\(s\) made under CR-\d{4,} no longer count/

export const belowTierCommand = (id) => `./franken cancel ${id} --reason "opened below the project's tier"`

// The warning on one open change below the project's tier, for status CR-xxxx and the change view of lib/state.mjs,
// or null. `governing` is { tier, from } from lib/base-branch.mjs.
export function belowTierWarning(change, governing) {
  if (change.closed || !isBelowTier(change.tier, governing.tier)) return null
  const why = belowTierWhy(change.id, change.tier, governing.tier, governing.from)
  return { project_tier: governing.tier, from: governing.from, why, detail: `${why} ${belowTierFix(change.id, governing.tier)}`, command: belowTierCommand(change.id), then: `After cancelling it, open a new change at tier ${governing.tier} (./franken open).` }
}

// Items for the "Needs attention" list of ./franken status, from the change views of lib/state.mjs.
// `skip` holds the ids whose usual item a tier warning replaces: signing or closing a change that covers nothing
// is wasted work.
export function attentionItems(changes, governing) {
  const items = []
  const skip = new Set()
  for (const change of changes) {
    if (change.closed) continue
    const warning = belowTierWarning(change, governing)
    if (warning) {
      skip.add(change.id)
      items.push({ kind: 'tier-below', priority: 'alert', for: 'anyone', record: change.id, title: `${change.id}: opened at tier ${change.tier}, below the project's tier ${governing.tier}`, detail: warning.detail, command: warning.command })
      continue
    }
    const note = (change.timeline ?? []).filter((entry) => entry.type === 'note' && RENUMBER_NOTE.test(entry.summary)).at(-1)
    if (!note) continue
    const [, from, count] = RENUMBER_NOTE.exec(note.summary)
    const signedSince = change.timeline.some((entry) => entry.type === 'signature' && entry.seq > note.seq)
    if (Number(count) > 0 && !signedSince) {
      items.push({ kind: 'renumbered', priority: 'action', for: 'human', record: change.id, title: `${change.id}: renumbered from ${from}; its ${count} signature(s) no longer count`, detail: `Signatures made under ${from} do not carry over to ${change.id}. They are listed in its history (./franken show ${change.id}) and must be made again.`, command: change.next_step ?? `./franken status ${change.id}` })
    }
  }
  return { items, skip }
}
