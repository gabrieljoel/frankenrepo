// Change ids across branches. Two branches that each open a change before either is merged would both take the
// next number of their own working tree and collide on merge. So a new change takes the next number above every
// change id this repository can see: the working tree, every local branch and every remote-tracking branch. Two
// clones that have not fetched each other's branches can still collide; check --base reports that, and
// ./franken renumber resolves it.
import { spawnSync } from 'node:child_process'
import { listStreamIds } from './ledger.mjs'
import { DIRS } from './paths.mjs'
import { pad } from './util.mjs'

const GIT_BUFFER_BYTES = 64 * 1024 * 1024
const CHANGE_FILE = /(?:^|\/)CR-(\d{4,})\.jsonl$/
const REF_SPACES = ['refs/heads', 'refs/remotes']

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: GIT_BUFFER_BYTES })
  return result.status === 0 ? result.stdout : null
}

// The change numbers recorded on one commit (any revision git understands).
export function changeNumbersAt(root, rev) {
  const out = git(root, ['ls-tree', '--name-only', '-z', rev, '--', `${DIRS.changes}/`])
  if (out === null) return []
  return out.split('\0').map((name) => CHANGE_FILE.exec(name)?.[1]).filter(Boolean).map(Number)
}

// Every change number on a local or remote-tracking branch. Empty outside git.
export function changeNumbersOnBranches(root) {
  const out = git(root, ['for-each-ref', '--format=%(objectname)', ...REF_SPACES])
  if (out === null) return []
  const commits = [...new Set(out.split('\n').filter(Boolean))]
  return commits.flatMap((commit) => changeNumbersAt(root, commit))
}

// The highest change number anywhere in sight, or 0 when there is none.
export function highestChangeNumber(root) {
  const local = listStreamIds(root, 'CR').map((id) => Number(id.slice('CR-'.length)))
  return Math.max(0, ...local, ...changeNumbersOnBranches(root))
}

export const nextChangeId = (root) => `CR-${pad(highestChangeNumber(root) + 1)}`
