// ./franken check: a verification mark in the reference library must be one the engine could have written. A
// human-verified mark that names an agent or a person who is not a signer is the sign of a plain edit that
// ./franken refs verify did not make. The rules live in lib/refs.mjs, shared with `./franken refs check`; only its
// errors about verification marks fail check (the shape of the files is already checked by verify).
import { libraryReport } from '../lib/refs.mjs'

const MARK_ERRORS = ['human-verified-by', 'human-verified-not-signer', 'incomplete-web-check', 'web-check-by']

export default {
  name: 'references',
  // Checks the tree's data against the rules: run by whichever engine runs check, also the base engine in CI.
  kind: 'data',
  run(ctx) {
    return libraryReport(ctx.root)
      .problems.filter((problem) => problem.level === 'error' && MARK_ERRORS.includes(problem.code))
      .map(({ level, code, where, message }) => ({ level, code, where, message: `${message}. Run ./franken refs check for the whole library` }))
  },
}
