// ./franken check: the Claude Code workflow scripts in .claude/workflows/ match the definitions in workflows/.
// The comparison lives in lib/workflows.mjs, shared with `./franken workflows check`.
import { syncProblems } from '../lib/workflows.mjs'

export default {
  name: 'workflows-sync',
  // Compares the tree with its own engine's generator or command list: skipped when the tree carries another engine.
  kind: 'engine',
  run(ctx) {
    return syncProblems(ctx.root).map(({ level, code, where, message }) => ({ level, code, where, message }))
  },
}
