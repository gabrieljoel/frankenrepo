// Where the running engine lives, and whether the project it judges carries the same engine.
// In CI the gate runs the base branch's engine from one folder against the pull request's tree in another
// (FRANKEN_ROOT). The engine then loads its code and its extra checks only from its own folder, never from the
// tree it judges, and it can tell when that tree brings a different engine with it.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256 } from './canon.mjs'

// tools/franken, the folder above lib/.
export const ENGINE_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
// Where a project keeps its own copy of the engine, relative to its root.
export const PROJECT_ENGINE = 'tools/franken'
// Files an operating system or editor drops next to the code; they are not part of the engine.
const NOT_ENGINE = new Set(['.DS_Store', 'Thumbs.db'])

const real = (dir) => {
  try {
    return fs.realpathSync(dir)
  } catch {
    return null
  }
}

// Every file under dir, as "relative path\0sha256", sorted. Symbolic links are listed by their target text.
function fingerprint(dir) {
  const lines = []
  const walk = (folder) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (NOT_ENGINE.has(entry.name)) continue
      const full = path.join(folder, entry.name)
      const relative = path.relative(dir, full).split(path.sep).join('/')
      if (entry.isDirectory()) walk(full)
      else if (entry.isSymbolicLink()) lines.push(`${relative}\0link:${fs.readlinkSync(full)}`)
      else if (entry.isFile()) lines.push(`${relative}\0${sha256(fs.readFileSync(full))}`)
    }
  }
  walk(dir)
  return lines.sort()
}

// How the project at root relates to the running engine:
//   'same'    the project's tools/franken is this engine's folder, or has the same files with the same content
//   'absent'  the project has no tools/franken
//   'differs' the project carries an engine whose files differ from the running one
export function projectEngine(root) {
  const mine = real(ENGINE_DIR)
  const theirs = real(path.join(root, PROJECT_ENGINE))
  if (!theirs) return 'absent'
  if (theirs === mine) return 'same'
  const a = fingerprint(mine)
  const b = fingerprint(theirs)
  return a.length === b.length && a.every((line, i) => line === b[i]) ? 'same' : 'differs'
}
