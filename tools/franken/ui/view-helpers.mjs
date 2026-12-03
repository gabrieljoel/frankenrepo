// Pure helpers for the control room page (tools/franken/ui/app.js). No imports and no DOM: the page loads this
// file verbatim the way it loads the shared engine modules (lib/dashboard.mjs inlines it), and the tests import
// it directly, so what the tests prove is what the page runs.

export const MS = { minute: 60000, hour: 3600000, day: 86400000 }
// Up to two days a wait reads better in hours; past that, in days.
export const HOURS_SHOWN_AS_HOURS = 48

// A wait or an age in words: "<1 min", "12 min", "5 h", "3 d". Empty for a value that is not a duration.
export function fmtDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < MS.minute) return '<1 min'
  if (ms < MS.hour) return `${Math.round(ms / MS.minute)} min`
  if (ms < HOURS_SHOWN_AS_HOURS * MS.hour) return `${Math.round(ms / MS.hour)} h`
  return `${Math.round(ms / MS.day)} d`
}

// The width in pixels one x-axis label needs: "W10" or "01-12" in the axis font plus space on both sides.
export const AXIS_LABEL_SLOT = 70

// Which points of an x axis get a label, given their x positions from left to right. Every n-th point is labelled
// so the labels fit the width, and the last point always is. A regular label closer than one slot to the last
// one is dropped, so the two never draw on top of each other.
export function axisLabelIndexes(xs, slot = AXIS_LABEL_SLOT) {
  const count = xs.length
  if (!count) return []
  const last = count - 1
  const span = Math.abs(xs[last] - xs[0])
  const fit = Math.max(1, Math.floor(span / slot))
  const every = Math.max(1, Math.ceil(count / fit))
  const shown = []
  for (let i = 0; i < last; i += 1) if (i % every === 0 && Math.abs(xs[last] - xs[i]) >= slot) shown.push(i)
  shown.push(last)
  return shown
}

// A step edit from the page, as a patch: a field set to undefined means the person cleared it. updateStep (lib/
// workflow-edit.mjs) merges through JSON, which drops undefined keys, so the old value would survive. This removes
// each cleared field from the step after the merge. Returns a new definition.
export function dropClearedFields(definition, stepId, patch) {
  const cleared = Object.keys(patch ?? {}).filter((key) => patch[key] === undefined)
  if (!cleared.length) return definition
  return {
    ...definition,
    steps: (definition.steps ?? []).map((step) => {
      if (step.id !== stepId) return step
      const copy = { ...step }
      for (const key of cleared) delete copy[key]
      return copy
    }),
  }
}

// The patch for a new meaning on a human step. Only meaning "decision" carries a command (lib/workflows.mjs);
// any other meaning builds its sign command from roles and meaning, so a leftover command is cleared.
export function humanMeaningPatch(step, meaning) {
  return { meaning, command: meaning === 'decision' ? step?.command : undefined }
}
