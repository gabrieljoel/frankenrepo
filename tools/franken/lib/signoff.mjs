// Sign-off rules that look past one event: when a signature goes out of date, which person did the work, which
// rejections a change inherits from a cancelled one, and whether a signer can still fill an approval role.
// lib/changes.mjs calls these; the gates in lib/gates.mjs then judge the change as usual.
import fs from 'node:fs'
import { actorRef, foldChange, samePerson } from './fold.mjs'
import { assignDistinct, standingVerdicts } from './gates.mjs'
import { listStreamIds, readStream, streamFile } from './ledger.mjs'
import { globsIntersect, matchesAny } from './manifest.mjs'
import { ANY_DEPTH, isScopeEntry, WILDCARD } from './scope-syntax.mjs'
import { uniq } from './util.mjs'

// When a signature goes out of date (CONTRACT C13) is one rule in lib/fold.mjs (INVALIDATING_EVENTS), applied as
// the record is folded into agg.lastInvalidatingSeq.

// ---------------------------------------------------------------------------------------------------------
// Which person did the work (CONTRACT C11)

// samePerson lives in fold.mjs, so gates.mjs can use it too without an import cycle.

// The work entries of a change recorded by this signer, under whatever id they used.
export const workBy = (agg, signer) => agg.work.filter((work) => samePerson(work.actor, signer))

// ---------------------------------------------------------------------------------------------------------
// Whether a signer can still fill an approval role (engine#10)

// Could the approval gate still be met with this signer in this role? `standing` are the approval signatures
// that count now, `pool` the active signers who could still sign. Each role is filled by a different person.
export function roleCanCount({ roles, signerId, role, standing, pool }) {
  const byRole = new Map(roles.map((item) => [item, uniq([...standing.filter((signature) => signature.role === item).map((signature) => signature.signer), ...pool.filter((signer) => signer.roles.includes(item)).map((signer) => signer.id)])]))
  byRole.set(role, [signerId])
  return Boolean(assignDistinct(roles, byRole))
}

// ---------------------------------------------------------------------------------------------------------
// Rejections a change inherits from a cancelled change (CONTRACT C10)

const cache = new Map() // root -> { key, carried }

// A fingerprint of the change records, so the scan below is redone only when a record changed. The scan reads the
// records and nothing else (overlap and cover are decided from the scopes and the recorded work, never from the
// files on disk), so a key over the records is the whole input.
function fingerprint(root, ids) {
  return ids
    .map((id) => {
      const stat = fs.statSync(streamFile(root, id), { throwIfNoEntry: false })
      return stat ? `${id}:${stat.size}:${stat.mtimeMs}` : `${id}:-`
    })
    .join('|')
}

// Do two scopes touch the same files? Yes when a glob of one could match a path a glob of the other could match
// (decided from the globs alone, so deleting a file changes nothing), or when a file the cancelled change recorded
// as work falls under the other scope.
function overlaps(cancelled, scope) {
  if (!scope.length || !cancelled.scope.length) return false
  if (cancelled.scope.some((glob) => scope.some((other) => globsIntersect(glob, other)))) return true
  return cancelled.files.some((file) => matchesAny(scope, file))
}

// A rejection carried into another change. It keeps its reviewer, lens, id and findings, so the gates treat it
// like any other standing rejection, and says where it came from. `carried_at` is the moment of the latest cancel
// that put it on this change, and `carried_via` the change cancelled then: only a verdict recorded after that
// moment answers it (CONTRACT C10).
const carried = (review, from, at, via) => ({
  ...review,
  seq: 0,
  inherited_from: from,
  carried_at: at,
  carried_via: via,
  reasoning: `${review.reasoning} [carried over from ${from}, which was cancelled while this rejection stood${via !== from ? `, through ${via}, cancelled while it carried it` : ''}]`,
})
// The moment after which a verdict can answer a review: the cancel that carried it here, or the review itself.
const answerFloor = (review) => String(review.carried_at ?? review.ts)

// Put the carried rejections into a change's reviews, in time order. A review the same reviewer records in the
// same lens on this change after the cancel that carried the rejection here comes later, so it answers the carried
// one; a review recorded before that cancel comes earlier and does not.
export function withCarried(reviews, inherited) {
  const merged = [...reviews]
  for (const review of [...inherited].sort((a, b) => answerFloor(a).localeCompare(answerFloor(b)))) {
    const at = merged.findIndex((item) => !item.inherited_from && String(item.ts) > answerFloor(review))
    merged.splice(at === -1 ? merged.length : at, 0, review)
  }
  return merged
}

// A review on a change answers a carried rejection when the same reviewer records an approve or reject in the same
// lens after the cancel that carried it there.
const sameVoice = (review, rejection) => review.verdict !== 'comment' && actorRef(review.actor) === actorRef(rejection.actor) && (review.lens ?? '') === (rejection.lens ?? '')
const answers = (review, rejection) => sameVoice(review, rejection) && String(review.ts) > answerFloor(rejection)

// Does a scope cover every path another glob names? Decided from the globs alone, never from the files on disk, so
// deleting or adding a file cannot make a scope start covering (CONTRACT C10). Conservative: when it cannot tell,
// the answer is no, so a rejection keeps carrying. Both sides are read by the scope syntax (lib/scope-syntax.mjs). A
// carrier entry the syntax refuses (only a record written before that rule can hold one, such as "./") covers
// nothing, and a cancelled entry it refuses is covered only by "**". A glob with a wildcard is covered by the same
// glob, by "**", or by a folder ("dir", "dir/" or "dir/**") that holds its literal start. A plain path p may name a
// file or a folder (a plain path covers everything below it, as in matchesAny), so it stands for both p and p/**,
// and a scope covers it only when it covers both: it matches p, and a folder in it holds p/**. "code/*" matches
// code/a but holds nothing below it, and "code/a/**" holds what is below code/a but not a file code/a, so neither
// covers the plain path code/a; "code/a", "code", "code/**" and "**" do.
const normalized = (glob) => glob.replace(/\/$/, `/${ANY_DEPTH}`)
const folderOf = (glob) => {
  const g = normalized(glob)
  if (g === ANY_DEPTH) return ''
  if (g.endsWith(`/${ANY_DEPTH}`) && !WILDCARD.test(g.slice(0, -ANY_DEPTH.length - 1))) return g.slice(0, -ANY_DEPTH.length - 1)
  return WILDCARD.test(g) ? null : g
}
const inFolder = (folder, target) => folder === '' || target === folder || target.startsWith(`${folder}/`)
// Does one glob cover every path a glob with a wildcard names?
function globCovers(outer, inner) {
  if (normalized(outer) === inner) return true
  const folder = folderOf(outer)
  if (folder === null) return false
  const start = inner.split('/').filter((part, index, parts) => parts.slice(0, index + 1).every((item) => !WILDCARD.test(item))).join('/')
  return start !== '' ? inFolder(folder, start) : folder === ''
}
function scopeCovers(scope, glob) {
  if (!isScopeEntry(glob)) return scope.some((outer) => folderOf(outer) === '')
  const inner = normalized(glob)
  if (WILDCARD.test(inner)) return scope.some((outer) => globCovers(outer, inner))
  return matchesAny(scope, inner) && scope.some((outer) => globCovers(outer, `${inner}/${ANY_DEPTH}`))
}
// Exported for the soundness test (test/fix7.test.mjs), which holds it against the matcher.
export function coversScope(scope, source) {
  const usable = scope.filter(isScopeEntry)
  return source.scope.every((inner) => scopeCovers(usable, inner)) && source.files.every((file) => matchesAny(usable, file))
}
// A change's scope as it stood when the event with this sequence number was recorded.
const scopeAt = (change, seq) => change.scopes.filter((item) => item.seq < seq).at(-1).scope

// Where each standing rejection of a cancelled change goes (CONTRACT C10). A rejection that stood when its change
// was cancelled carries into every change whose scope overlaps that change and that was open at the moment of the
// cancel or opened later, whatever its id. On each carrier, only the same reviewer's verdict in that lens, recorded
// on that change after the cancel, replaces it: an approve clears it, a reject stands as that change's own
// rejection (the gates see to that, because the carried rejection sits in the change's reviews at the moment of the
// cancel). A carried rejection stands for its carrier, so a carrier cancelled while it still stood there passes it
// on the same way; a change it reaches through several cancels needs an answer after the latest of them. Carrying
// from a cancelled change into changes opened later stops once some carrier has the reviewer's approve in that
// lens, recorded after that cancel, on a scope that covered the cancelled change's whole scope at the moment of the
// approve. A reject never stops it, and a scope widened after the approve does not count back.
// Returns [{ change, at, via }]: each carrier, the moment of the latest cancel that reached it and that change.
function carriersOf(changes, origin, rejection, touches) {
  // Open at the moment the source was cancelled, or opened later: not closed by then.
  const openAt = (change, source) => !change.closed || String(change.closed.ts) > String(source.closed.ts)
  // Cancels in time order, from the origin's on. Whatever reaches a change was cancelled before it, so by the time
  // a cancelled change comes up, we know whether the rejection still stood on it.
  const cancelled = changes.filter((change) => change.closed?.outcome === 'cancelled' && String(change.closed.ts) >= String(origin.closed.ts)).sort((a, b) => String(a.closed.ts).localeCompare(String(b.closed.ts)))
  const spread = (stops) => {
    const reach = new Map() // id -> { change, at, via }
    const sources = []
    for (const source of cancelled) {
      if (source !== origin) {
        const hit = reach.get(source.id)
        // It passes the rejection on only when the rejection still stood on it at its cancel.
        if (!hit || source.reviews.some((review) => answers(review, { ...rejection, carried_at: hit.at }) && String(review.ts) <= String(source.closed.ts))) continue
      }
      sources.push(source)
      const stop = stops.get(source.id)
      for (const change of changes) {
        if (change === origin || change === source) continue
        if (!openAt(change, source) || (stop && String(change.opened_at) > stop) || !touches(source, change)) continue
        const at = String(source.closed.ts)
        const hit = reach.get(change.id)
        if (!hit || at > hit.at) reach.set(change.id, { change, at, via: source.id })
      }
    }
    return { sources, reach }
  }
  // When carrying stops for each source: the first approve by the reviewer in the lens, after that source's cancel,
  // on a carrier whose scope at that moment covered the source's whole scope.
  const stopsFor = ({ sources, reach }) => {
    const stops = new Map()
    for (const source of sources) {
      const after = { ...rejection, carried_at: String(source.closed.ts) }
      const times = [...reach.values()]
        .filter(({ change }) => change !== source)
        .flatMap(({ change }) => change.reviews.filter((review) => review.verdict === 'approve' && answers(review, after) && coversScope(scopeAt(change, review.seq), source)))
        .map((review) => String(review.ts))
        .sort()
      if (times.length) stops.set(source.id, times[0])
    }
    return stops
  }
  const key = (stops) => [...stops].sort().join('|')
  let stops = new Map()
  const seen = new Map()
  // The stops depend on the carriers and the carriers on the stops, so repeat until they agree. Each round can only
  // move on to stops it has not seen; if they never agree, every change that carried it in any round keeps it, from
  // the latest cancel that reached it in any round.
  for (let round = 0; round <= changes.length + 1; round += 1) {
    const result = spread(stops)
    for (const [id, hit] of result.reach) if (!seen.has(id) || hit.at > seen.get(id).at) seen.set(id, hit)
    const next = stopsFor(result)
    if (key(next) === key(stops)) return [...result.reach.values()]
    stops = next
  }
  return [...seen.values()]
}

// Each scope a change had, with the sequence number of the event that set it (the scope rule is foldChange's).
function scopeHistory(events) {
  const history = [{ seq: events[0].seq, scope: [...events[0].data.scope] }]
  for (const event of events.slice(1).filter((item) => item.type === 'scope.changed')) {
    const { scope } = history.at(-1)
    history.push({ seq: event.seq, scope: [...scope.filter((glob) => !event.data.remove.includes(glob)), ...event.data.add.filter((glob) => !scope.includes(glob))] })
  }
  return history
}

function carriedRejections(root) {
  const ids = listStreamIds(root, 'CR')
  const key = fingerprint(root, ids)
  const hit = cache.get(root)
  if (hit?.key === key) return hit.carried
  const changes = []
  for (const id of ids) {
    try {
      const events = readStream(root, id)
      const agg = foldChange(events)
      changes.push({ id, scope: agg.scope, scopes: scopeHistory(events), files: uniq(agg.work.flatMap((work) => work.files ?? [])), opened_at: agg.opened_at, closed: agg.closed, reviews: agg.reviews })
    } catch {
      // a damaged record is reported by verify; it carries nothing and inherits nothing
    }
  }
  const overlapCache = new Map()
  const touches = (source, change) => {
    const pair = `${source.id}\u0000${change.id}`
    if (!overlapCache.has(pair)) overlapCache.set(pair, overlaps(source, change.scope))
    return overlapCache.get(pair)
  }
  const out = new Map()
  for (const origin of changes.filter((change) => change.closed?.outcome === 'cancelled')) {
    for (const rejection of standingVerdicts(origin).filter((review) => review.verdict === 'reject')) {
      for (const { change, at, via } of carriersOf(changes, origin, rejection, touches)) {
        out.set(change.id, [...(out.get(change.id) ?? []), carried(rejection, origin.id, at, via)])
      }
    }
  }
  cache.set(root, { key, carried: out })
  return out
}

// The rejections this change inherits from cancelled changes over the same files (see carriedRejections). Each
// stands on this change until its reviewer records an approve or reject in that lens on this change.
export function inheritedRejections(root, agg) {
  return carriedRejections(root).get(agg.id) ?? []
}

// The inherited rejections with whether each still stands on this change, for status and the signing prompt.
export function carriedStatus(agg) {
  const standing = new Set(standingVerdicts(agg).map((review) => review.id))
  return agg.reviews
    .filter((review) => review.inherited_from)
    .map((review) => {
      const answer = agg.reviews.filter((item) => !item.inherited_from && answers(item, review)).at(-1)
      return { id: review.id, from: review.inherited_from, by: actorRef(review.actor), lens: review.lens ?? null, standing: standing.has(review.id), answered_by: answer?.id ?? null }
    })
}

export const carriedLine = (item) =>
  `${item.id} by ${item.by}${item.lens ? ` (${item.lens} lens)` : ''} rejected ${item.from}, which was cancelled; ${item.standing ? `it stands on this change until ${item.by} records an approve or reject ${item.lens ? `in the ${item.lens} lens` : 'with no lens'} here` : `answered here by ${item.answered_by}`}`
