// Where an --out option may write (dashboard, state and demo). These commands need no actor and no change, so
// their output must never land on something the rules protect. During the 2026-12-02 verification a relative
// `dashboard --out` written from the wrong folder replaced a change record with an HTML page.
//
// - A relative --out is resolved against the project root (FRANKEN_ROOT, or the folder the engine found), never
//   against the current folder.
// - The target is followed through symbolic links, then refused when it lies in a record folder
//   (qms/change-control, qms/human-record, qms/telemetry), a generated folder (.claude/agents, .claude/workflows),
//   .git, or is one of the config files (qms/signers.json, qms/project.json ...) or a governed path of
//   qms/project.json. The same holds for any other frankenrepo project the target falls in.
// - A folder (demo --out) anywhere inside a project is refused unless it is under .franken/.
// - The command's own default output, and anything under .franken/, is always allowed: those are local and
//   ignored by git.
// - The output is written to a new file in the target's folder and renamed over the target (writeOut), so a hard
//   link, another name for a protected file that no path check can see, is replaced, never written through.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { matchesAny } from './manifest.mjs'
import { DIRS, FILES, GENERATED_DIRS, RECORD_DIRS } from './paths.mjs'
import { fail, toPosix } from './util.mjs'

const GIT_FOLDER = '.git'
const CONFIG_FILES = Object.values(FILES)
const MAX_LINKS = 40 // links followed before giving up, as the kernel does (Linux MAXSYMLINKS)

const lower = (text) => text.toLowerCase()
// macOS and Windows file systems ignore case, so QMS/Change-Control is the same folder: compare without it.
const under = (rel, dir) => lower(rel) === lower(dir) || lower(rel).startsWith(`${lower(dir)}/`)
const inside = (rel) => rel !== '..' && !rel.startsWith('../') && !path.isAbsolute(rel)

// The real path of a folder that may not exist yet: its nearest existing ancestor, resolved, plus the rest.
function realFolder(dir) {
  const tail = []
  let current = path.resolve(dir)
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...tail.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(dir, ...tail.reverse())
      tail.push(path.basename(current))
      current = parent
    }
  }
}

// The file a write to `file` really reaches: links are followed even when they point at nothing yet, because
// writing through such a link creates its target.
export function realTarget(file) {
  let current = path.resolve(file)
  for (let hops = 0; hops < MAX_LINKS; hops += 1) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false })
    if (!stat?.isSymbolicLink()) return path.join(realFolder(path.dirname(current)), path.basename(current))
    current = path.resolve(path.dirname(current), fs.readlinkSync(current))
  }
  fail('unsafe-out', `${file} is a chain of more than ${MAX_LINKS} links. Name a plain file instead.`)
}

// The nearest folder at or above `dir` that holds qms/project.json, or null.
function projectAbove(dir) {
  let current = dir
  for (;;) {
    if (fs.existsSync(path.join(current, FILES.project))) return current
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function governedOf(root) {
  try {
    const governed = JSON.parse(fs.readFileSync(path.join(root, FILES.project), 'utf8')).governed
    return Array.isArray(governed) ? governed.filter((item) => typeof item === 'string') : []
  } catch {
    return [] // an unreadable project file: the fixed folders above still hold
  }
}

// Why `rel` (relative to the project `root`) is not a place for this output, or null when it is fine.
function refusal(root, rel, { folder }) {
  if (under(rel, DIRS.local)) return null
  if (folder) return rel === '' ? 'the project itself' : 'a folder inside the project (only a folder under .franken/ is)'
  if (RECORD_DIRS.some((dir) => under(rel, dir))) return 'a record (records are written only by the engine and only grow)'
  if (GENERATED_DIRS.some((dir) => under(rel, dir))) return 'a generated file (built from its JSON)'
  if (under(rel, GIT_FOLDER)) return "git's own folder"
  if (CONFIG_FILES.some((file) => lower(rel) === lower(file))) return `a config file the engine reads${lower(rel) === lower(FILES.signers) ? ' (it decides who may sign)' : ''}`
  const governed = governedOf(root)
  if (matchesAny(governed, rel) || matchesAny(governed.map(lower), lower(rel))) return `a governed path (${FILES.project})`
  return null
}

// The absolute path an --out option names, or a refusal that says what to use instead. `out` is what was
// typed (null when the option was left out: the default is used as it is). `defaultOut` is relative to the
// project root, or null when the command prints to the terminal without --out (state). `folder` is true for an
// output folder (demo).
export function resolveOut(ctx, out, { defaultOut = null, folder = false, command }) {
  const fallback = defaultOut === null ? null : path.join(ctx.root, defaultOut)
  if (out === null || out === undefined || out === '') return fallback
  const requested = path.resolve(ctx.root, out)
  if (requested === fallback) return requested
  const real = realTarget(requested)
  const roots = new Set([realFolder(ctx.root)])
  const owner = projectAbove(path.dirname(real))
  if (owner) roots.add(owner)
  for (const root of roots) {
    const rel = toPosix(path.relative(root, real))
    if (!inside(rel)) continue
    const why = refusal(root, rel, { folder })
    if (why) {
      const where = rel === '' ? root : `${rel} in ${root}`
      const instead = folder ? 'a folder under .franken/ or outside the project' : 'a file outside the records, the generated folders and the governed paths, such as one under .franken/'
      fail('unsafe-out', `--out ${out} points at ${where}, which is ${why}. ./franken ${command} never writes there. ${defaultOut === null ? 'Leave out --out to print to the terminal' : `Leave out --out to write to the default, ${defaultOut}`}, or name ${instead}. A relative --out is read from the project root, not the current folder.`)
    }
  }
  if (!folder && fs.statSync(real, { throwIfNoEntry: false })?.isDirectory()) fail('usage', `--out ${out} is a folder. Name a file inside it instead.`)
  return requested
}

// Write an --out file: to a new temporary file next to the target, then renamed over it. A rename replaces the
// name, not the file it named, so if the target was a hard link to a record or qms/signers.json, that file keeps
// its content. A symbolic link is followed first (realTarget, already checked by resolveOut), so a link to a
// safe file still updates that file.
const TEMP_SUFFIX_BYTES = 6
export function writeOut(file, content) {
  const target = realTarget(file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${crypto.randomBytes(TEMP_SUFFIX_BYTES).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(temp, content, { flag: 'wx' })
    fs.renameSync(temp, target)
  } finally {
    fs.rmSync(temp, { force: true })
  }
  return target
}
