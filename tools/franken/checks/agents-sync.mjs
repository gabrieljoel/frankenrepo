// agents-sync: the Claude Code agents in .claude/agents/ match what org/agents/*.json compiles to, and the
// org holds together (each department has its director, no reporting cycle, no verifier with an editing tool).
// The comparison is lib/agents.mjs, the same one `./franken agents check` runs.
import { syncProblems } from '../lib/agents.mjs'

export default {
  name: 'agents-sync',
  // Compares the tree with its own engine's generator or command list: skipped when the tree carries another engine.
  kind: 'engine',
  run(ctx) {
    return syncProblems(ctx.root)
  },
}
