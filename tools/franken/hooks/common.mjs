// What every frankenrepo hook shares: read the JSON Claude Code sends on stdin, find the project root, and
// run the hook's body. An error the body does not handle ends in exit 0 (the tool call goes ahead) with a
// one-line note on stderr, so a broken hook never breaks the session. Only a deliberate denial exits 2. The
// guard handles its own errors for calls that write, and fails closed for them, also when it runs out of time
// (guard.mjs).
// Input larger than MAX_STDIN_BYTES is not read in part and parsed: the body is told it was cut, with the
// start of the text, and decides (the guard refuses a write it cannot read whole).
import fs from 'node:fs'
import path from 'node:path'
import { FILES } from '../lib/paths.mjs'

export const EXIT_ALLOW = 0
export const EXIT_DENY = 2 // PreToolUse: blocks the tool call and shows stderr to the model
// Below the timeout set in .claude/settings.json (10 s), so the hook decides on its own terms first: the guard
// denies a call that could write when it cannot finish judging it (guard.mjs, timedOut); other hooks allow.
export const SELF_TIMEOUT_MS = 8_000
const KIB = 1024
// Hook input is the tool call: usually a few KiB, but a Write carries the whole file. Far above any file an
// agent writes in one call; a larger input is not parsed (see readInput). A transcript is never sent on stdin.
// The cap also keeps the guard inside SELF_TIMEOUT_MS: measured on a busy laptop (load average 16 to 36), a Bash
// call of 8 MiB of words took about 2 s to judge, alone or 12 at once, while 16 MiB took 4 to 5.5 s and 60 MiB
// about 7.3 s, too close to the timer. 8 MiB leaves four times the margin. (fix round 2, guardrails#3)
export const MAX_STDIN_BYTES = 8 * KIB * KIB
export const HEAD_BYTES = 4 * KIB // the start of a cut input, kept so the tool's name can still be read

// The text on stdin, and whether it was longer than MAX_STDIN_BYTES (then `text` is empty and `head` holds its
// start: half a JSON document must never be parsed as if it were the whole call).
// `seen.head` gets the start of the text as soon as it arrives, for a decision made before the end is read.
export async function readInput(seen = {}) {
  if (process.stdin.isTTY) return { text: '', truncated: false, head: '' }
  const chunks = []
  let total = 0
  let head = null
  for await (const chunk of process.stdin) {
    total += chunk.length
    if (head !== null) continue // read to the end, so the sender is not cut off, but keep nothing more
    chunks.push(chunk)
    if (!seen.head || seen.head.length < HEAD_BYTES) seen.head = Buffer.concat(chunks).subarray(0, HEAD_BYTES).toString('utf8')
    if (total > MAX_STDIN_BYTES) {
      head = Buffer.concat(chunks).subarray(0, HEAD_BYTES).toString('utf8')
      chunks.length = 0
    }
  }
  if (head !== null) return { text: '', truncated: true, head }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated: false, head: '' }
}

export async function readStdin() {
  return (await readInput()).text
}

// Garbage on stdin is not an error worth a message: the hook has nothing to judge and allows.
export function parseInput(text) {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

const isProject = (dir) => Boolean(dir) && fs.existsSync(path.join(dir, FILES.project))

// The project the session works in: $CLAUDE_PROJECT_DIR, else the nearest folder at or above the hook's
// cwd that holds qms/project.json. Null when the session is not inside a frankenrepo project.
export function projectRoot(input, env = process.env) {
  const candidates = [env.CLAUDE_PROJECT_DIR, input?.cwd, process.cwd()].filter(Boolean)
  for (const start of candidates) {
    let dir = path.resolve(start)
    for (;;) {
      if (isProject(dir)) return realpath(dir)
      const parent = path.dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

// The real path of a file that may not exist yet: resolve its nearest existing ancestor.
export function realpath(file) {
  const tail = []
  let current = path.resolve(file)
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...tail.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(file)
      tail.push(path.basename(current))
      current = parent
    }
  }
}

// Run a hook body. The body gets the parsed input (null when there is none or it is not JSON) and
// { truncated, head } for an input over MAX_STDIN_BYTES, and returns { exitCode, stdout, stderr } or nothing
// (allow, silently).
// When the body has not decided within SELF_TIMEOUT_MS, `onTimeout` decides from what was read so far
// ({ input, head }: the parsed input once there is one, and the start of the text) and returns
// { exitCode, stderr }; without it the hook allows. A decision the body has made is never changed by the timer:
// the timer is stopped before the decision is written.
export async function runHook(name, body, { onTimeout } = {}) {
  const seen = { input: null, head: '' }
  const giveUp = setTimeout(() => {
    const verdict = onTimeout?.(seen) ?? { exitCode: EXIT_ALLOW, stderr: `frankenrepo ${name} hook: gave up after ${SELF_TIMEOUT_MS} ms and allowed the call.` }
    process.stderr.write(verdict.stderr.endsWith('\n') ? verdict.stderr : `${verdict.stderr}\n`)
    process.exit(verdict.exitCode)
  }, SELF_TIMEOUT_MS)
  giveUp.unref()
  let result
  try {
    const { text, truncated, head } = await readInput(seen)
    seen.input = truncated ? null : parseInput(text)
    result = (await body(seen.input, { truncated, head })) ?? {}
  } catch (error) {
    process.stderr.write(`frankenrepo ${name} hook failed and allowed the call: ${error?.message ?? error}\n`)
    result = {}
  }
  clearTimeout(giveUp)
  if (result.stdout) process.stdout.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`)
  if (result.stderr) process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`)
  process.exitCode = result.exitCode ?? EXIT_ALLOW
}
