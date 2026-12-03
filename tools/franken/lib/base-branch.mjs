// The branch a change will merge into, and the tier it sets (CONTRACT C6).
// `check --base` is told the base. Local `check`, `status` and `renumber` are not, so they look for the default
// branch: the remote's default (origin/HEAD), then the usual names, the first that exists here, then the branch
// `git config init.defaultBranch` names. Each is looked up by its full ref (refs/remotes/..., refs/heads/...).
// A local `main` that is behind `origin/main` is not what a pull request merges into, so the remote-tracking names
// come first.
// The project's tier is the one committed on that branch, else at HEAD, never an uncommitted edit: a change that
// raises the tier is judged at the tier it was opened at until the raise is merged.
import { spawnSync } from 'node:child_process'
import { TIERS } from './events.mjs'
import { FILES } from './paths.mjs'

// The candidates by their full refs, so a local branch that is merely named "origin/main" (refs/heads/origin/main)
// is never taken for the remote-tracking one. A short name is ambiguous: git prefers refs/heads/ to refs/remotes/.
const DEFAULT_REFS = ['refs/remotes/origin/HEAD', 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master']
// A full ref as people write it: "refs/heads/main" -> "main", "refs/remotes/origin/main" -> "origin/main".
export const shortRefName = (full) => String(full).replace(/^refs\/(heads|remotes)\//, '')
export const BASE_CANDIDATES = DEFAULT_REFS.map(shortRefName)

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' })
  return { ok: result.status === 0, out: result.stdout ?? '' }
}

// Does a name lead to a commit here? A full ref ("refs/...") must exist under exactly that name: git would otherwise
// fall back to refs/heads/<name>, and `git branch refs/remotes/origin/main` makes a local branch stored as
// refs/heads/refs/remotes/origin/main that anyone can point anywhere. Once the exact ref exists, git reads the name
// as that ref first, so handing the same name to git show or merge-base reads it and never the local namesake.
// A revision written from a full ref ("refs/remotes/origin/main~1") is held to the same rule for its ref part.
// Anything else (a short name, a commit) is resolved the usual way.
const FULL_REF = 'refs/'
// Where the ref name ends in a revision: the operators of gitrevisions(7) (~, ^, :, @{).
const REVISION_OPERATOR = /[~^:]|@\{/
export const isFullRef = (ref) => String(ref).startsWith(FULL_REF)
export const exactRefExists = (root, ref) => git(root, ['show-ref', '--verify', '--quiet', '--', String(ref)]).ok
const refPart = (ref) => String(ref).split(REVISION_OPERATOR)[0]
// A remote-tracking ref that is a symbolic ref (origin/HEAD is one) must end at another remote-tracking ref.
// `git symbolic-ref refs/remotes/origin/HEAD refs/heads/evil` passes show-ref --verify, and would make a local branch
// anyone can move stand in for the remote's default branch (check6 regression 3). git symbolic-ref follows a chain of
// symbolic refs to its end. Returns the target that lies outside refs/remotes/, or ''.
const REMOTE_REFS = 'refs/remotes/'
function targetOutsideRemotes(root, ref) {
  if (!String(ref).startsWith(REMOTE_REFS)) return ''
  const target = git(root, ['symbolic-ref', '-q', '--', String(ref)])
  const name = target.ok ? target.out.trim() : ''
  return name && !name.startsWith(REMOTE_REFS) ? name : ''
}
const fullRefStands = (root, ref) => exactRefExists(root, ref) && !targetOutsideRemotes(root, ref)
export const refResolves = (root, ref) => (!isFullRef(ref) || fullRefStands(root, refPart(ref))) && git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).ok
// For the message when a full ref does not resolve: the local branch that merely carries its name, if there is one,
// or the ref outside refs/remotes/ that a remote-tracking symbolic ref points at.
export function localNamesake(root, ref) {
  if (!isFullRef(ref)) return ''
  const outside = targetOutsideRemotes(root, refPart(ref))
  if (outside) return ` ${refPart(ref)} is a symbolic ref to ${outside}, which is not a remote-tracking branch, so it is never taken for the remote's branch. Run git remote set-head origin --auto to point it back.`
  if (exactRefExists(root, refPart(ref))) return ''
  const local = `refs/heads/${refPart(ref)}`
  return exactRefExists(root, local) ? ` No ref exists under exactly that name; only the local branch ${local} carries it, and a local branch is never taken for ${refPart(ref)}.` : ''
}

// The branch git names as the default for new repositories (git config init.defaultBranch), as
// refs/remotes/origin/<name> or refs/heads/<name>, when one of those exists here. It is the last guess before HEAD,
// for a repository whose default branch has none of the usual names (a local "trunk", say).
function configuredDefault(root) {
  const name = git(root, ['config', '--get', 'init.defaultBranch']).out.trim()
  if (!name) return null
  return [`refs/remotes/origin/${name}`, `refs/heads/${name}`].find((ref) => refResolves(root, ref)) ?? null
}

// The default branch as { ref, name }: `ref` is the full ref to hand git, `name` the short one for messages. Null
// outside git, or when none of the usual refs exists and init.defaultBranch names no branch here either. A
// remote-tracking ref someone made by hand (git update-ref refs/remotes/origin/main ...) cannot be told from a
// fetched one here; CI judges a pull request against the real base.
export function defaultBranch(root) {
  if (!git(root, ['rev-parse', '--is-inside-work-tree']).ok) return null
  const ref = DEFAULT_REFS.find((item) => refResolves(root, item)) ?? configuredDefault(root)
  return ref ? { ref, name: shortRefName(ref) } : null
}

// The full name of a ref ("main" -> "refs/heads/main"), or '' when it is not a branch or tag name. git 2.56 prints
// --end-of-options back instead of honoring it with --symbolic-full-name, so a name that starts with "-" (which no
// branch may) is refused here instead.
export const fullRefName = (root, ref) => (String(ref).startsWith('-') ? '' : git(root, ['rev-parse', '--symbolic-full-name', String(ref)]).out.trim())

// The ref a --base name means. git reads an ambiguous short name as the local branch (refs/heads/ before
// refs/remotes/), so a local branch anyone can make called "origin/main" would stand in for the fetched one. When
// refs/remotes/<name> exists, the name means it, whatever local branch shares the name. A full ref ("refs/...") or
// a commit is left as it is (refResolves then insists that a full ref exists under exactly its name, and that a
// remote-tracking symbolic ref ends at a remote-tracking ref).
export function remoteFirst(root, name) {
  const text = String(name ?? '')
  if (!text || text.startsWith('-') || isFullRef(text)) return text
  const remote = `refs/remotes/${text}`
  // A remote-tracking symbolic ref that points outside refs/remotes/ is handed on by its full name, so refResolves
  // refuses it and the message says why, instead of git following it to the local branch.
  if (exactRefExists(root, remote) && targetOutsideRemotes(root, remote)) return remote
  return refResolves(root, remote) && fullRefName(root, text) !== remote ? remote : text
}

// The tier qms/project.json sets on a revision, or null when it is not there or names no known tier. The path is
// read relative to the project root (./), which need not be the top of the git repository.
function tierAt(root, ref) {
  const shown = git(root, ['show', `${ref}:./${FILES.project}`])
  if (!shown.ok) return null
  try {
    const tier = JSON.parse(shown.out).tier
    return TIERS.includes(tier) ? tier : null
  } catch {
    return null
  }
}

// The tier a change is judged against, and the words for where it comes from. Outside git, or before the first
// commit, there is nothing committed, so the working tree's qms/project.json is all there is.
export function governingTier(root, workingProject) {
  const branch = defaultBranch(root)
  const onBranch = branch ? tierAt(root, branch.ref) : null
  if (onBranch) return { tier: onBranch, from: `${FILES.project} on ${branch.name}`, ref: branch.name }
  const atHead = tierAt(root, 'HEAD')
  if (atHead) return { tier: atHead, from: `${FILES.project} at HEAD`, ref: 'HEAD' }
  return { tier: workingProject.tier, from: FILES.project, ref: null }
}
