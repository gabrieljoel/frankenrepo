// Renumber a change that never reached the base branch, when another branch took the same id first.
import { renumberChange } from '../lib/renumber.mjs'
import { fail } from '../lib/util.mjs'

export default {
  name: 'renumber',
  group: 'Change control',
  summary: 'Give a change that is not on the base branch the next free id (after an id collision)',
  usage: './franken renumber CR-0001 [--base origin/main]',
  detail: 'Two branches that each open a change before either is merged can give both the same id. ./franken check --base\nreports it and names this command. Run it on your branch, before merging the base into it. The change gets the\nnext id above every id on any branch, its evidence moves with it, and a note in the new record names the old id.\nThis is the one case where the engine rewrites a record, allowed only because the record never reached the base:\nit is refused when the base already holds that record. Signatures made under the old id no longer count and must be\nmade again; status says so. A change that holds a human rejection is refused, because the rejection would be lost.',
  options: { base: { type: 'string', help: 'the base branch: the default branch or a remote-tracking branch (default: origin/HEAD, origin/main, origin/master, main, master, then git config init.defaultBranch, the first that exists)' } },
  run(ctx, { opts, positionals }) {
    const id = positionals[0]
    if (!id) fail('usage', 'Which change? Usage: ./franken renumber CR-0001 [--base origin/main]')
    const result = renumberChange(ctx, id, { base: opts.base })
    const lines = [`Renumbered ${result.from} as ${result.to}${result.collides ? ` (${result.base} holds another ${result.from})` : ''}.`]
    if (result.dropped.length) lines.push(`${result.dropped.length} signature(s) made under ${result.from} no longer count and must be made again: ${result.dropped.join(', ')}.${result.droppedClose ? ` Its release rested on them, so it is open again: sign and close ${result.to} again.` : ''}`)
    for (const other of result.references) lines.push(`Warning: ${other} names ${result.from}, which now means the change on ${result.base}. Records are not edited: if ${other} meant this change, note it there (./franken note ${other} --text "...means ${result.to}").`)
    lines.push(`Next: commit the renumbered record, merge ${result.base} into this branch, then ./franken status ${result.to}`)
    return { text: lines, data: { ok: true, ...result } }
  },
}
