// Signatures. Only a human signs, and a signature always says who, in what role, what it means,
// and exactly what it covers (the record's head hash and the manifest of the files).
// Two methods: "typed" (the signer types their full name at an interactive terminal) and
// "ssh" (the signer's SSH key signs the payload, which anyone can check against the registered public key).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { canonical } from './canon.mjs'
import { localSigner } from './actor.mjs'
import { loadSigners } from './config.mjs'
import { fail, sameName } from './util.mjs'
import { visible } from './text.mjs'

export const SSH_NAMESPACE = 'frankenrepo'
const DEFAULT_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa']

// What an SSH signature is computed over. It binds the signer and the meaning to one exact state of one record.
export const signaturePayload = ({ stream, meaning, signer, role, covers }) =>
  canonical({ purpose: 'frankenrepo-signature', stream, meaning, signer, role, covers })

// One OpenSSH public key line, as in a .pub file: a key type, then the key in base64, then an optional comment.
// The key types are the ones ssh-keygen writes (see ssh-keygen(1), -t).
const SSH_KEY_TYPES = ['ssh-ed25519', 'ssh-rsa', 'ssh-dss', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'sk-ssh-ed25519@openssh.com', 'sk-ecdsa-sha2-nistp256@openssh.com']
const SSH_KEY_BODY = /^[A-Za-z0-9+/]+={0,2}$/
// The base64 body is the key in the SSH wire format: a list of length-prefixed fields (RFC 4251 section 5,
// "string" and "mpint"), each with a 4-byte big-endian length. Which fields each key type holds: RFC 4253
// section 6.6 (ssh-rsa, ssh-dss), RFC 5656 section 3.1 (ecdsa), RFC 8709 section 4 (ssh-ed25519), and
// OpenSSH PROTOCOL.u2f (the sk- types, which add the application string).
const LENGTH_BYTES = 4
const ED25519_KEY_BYTES = 32 // RFC 8032 section 5.1.5
const EC_POINT_BYTES = { nistp256: 65, nistp384: 97, nistp521: 133 } // uncompressed point: 0x04, then x and y (SEC 1 section 2.3.3)
const EC_UNCOMPRESSED = 0x04
const RSA_MIN_BITS = 1024 // OpenSSH refuses smaller RSA keys (SSH_RSA_MINIMUM_MODULUS_SIZE in sshkey.h)
const BITS_PER_BYTE = 8
const KEY_FIELDS = {
  'ssh-ed25519': ['ed25519'],
  'ssh-rsa': ['mpint', 'mpint'],
  'ssh-dss': ['mpint', 'mpint', 'mpint', 'mpint'],
  'ecdsa-sha2-nistp256': ['curve', 'point'],
  'ecdsa-sha2-nistp384': ['curve', 'point'],
  'ecdsa-sha2-nistp521': ['curve', 'point'],
  'sk-ssh-ed25519@openssh.com': ['ed25519', 'string'],
  'sk-ecdsa-sha2-nistp256@openssh.com': ['curve', 'point', 'string'],
}

// Read the wire-format fields of a key blob. Returns the problem as a sentence, or null when every field is there,
// has the right size, and nothing is left over.
function blobProblem(type, blob) {
  let offset = 0
  const field = () => {
    if (offset + LENGTH_BYTES > blob.length) return null
    const length = blob.readUInt32BE(offset)
    if (offset + LENGTH_BYTES + length > blob.length) return null
    const value = blob.subarray(offset + LENGTH_BYTES, offset + LENGTH_BYTES + length)
    offset += LENGTH_BYTES + length
    return value
  }
  const named = field()
  if (!named || named.toString('latin1') !== type) return `its key data does not start with its key type ${type}, so it is damaged or not a key`
  const curve = type.startsWith('ecdsa-sha2-') || type.startsWith('sk-ecdsa-sha2-') ? type.replace(/^(sk-)?ecdsa-sha2-/, '').replace(/@openssh\.com$/, '') : null
  for (const kind of KEY_FIELDS[type]) {
    const value = field()
    if (!value) return 'its key data ends too early, so it is cut short or not a key'
    if (kind === 'ed25519' && value.length !== ED25519_KEY_BYTES) return `an ed25519 key is ${ED25519_KEY_BYTES} bytes and this one is ${value.length}`
    if (kind === 'curve' && value.toString('latin1') !== curve) return `its curve "${value.toString('latin1')}" does not match its key type ${type}`
    if (kind === 'point' && (value.length !== EC_POINT_BYTES[curve] || value[0] !== EC_UNCOMPRESSED)) return `its ${curve} point has the wrong size or form`
    if (kind === 'mpint' && !value.length) return 'one of its numbers is empty'
  }
  if (offset !== blob.length) return 'its key data has bytes left over after the key, so it is damaged or not a key'
  if (type === 'ssh-rsa') {
    const modulus = readRsaModulus(blob)
    const bits = modulus.length * BITS_PER_BYTE - Math.clz32(modulus[0]) + (32 - BITS_PER_BYTE)
    if (bits < RSA_MIN_BITS) return `an RSA key needs at least ${RSA_MIN_BITS} bits and this one has ${bits}`
  }
  return null
}

// The RSA modulus n, the third field, without its leading zero bytes.
function readRsaModulus(blob) {
  let offset = 0
  let value = null
  for (let index = 0; index < 3; index += 1) {
    const length = blob.readUInt32BE(offset)
    value = blob.subarray(offset + LENGTH_BYTES, offset + LENGTH_BYTES + length)
    offset += LENGTH_BYTES + length
  }
  let start = 0
  while (start < value.length - 1 && value[start] === 0) start += 1
  return value.subarray(start)
}

// The fingerprint ssh-keygen -l prints for a key: SHA256 of the key data, in base64 without padding.
export function keyFingerprint(text) {
  const body = String(text ?? '').trim().split(/[ \t]+/)[1] ?? ''
  return `SHA256:${createHash('sha256').update(Buffer.from(body, 'base64')).digest('base64').replace(/=+$/, '')}`
}

// Ask ssh-keygen to read the key as well, when it is installed: it is the tool that will sign and verify with it.
function sshKeygenProblem(key) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'franken-key-'))
  try {
    const file = path.join(dir, 'key.pub')
    fs.writeFileSync(file, `${key}\n`)
    const result = spawnSync('ssh-keygen', ['-l', '-f', file], { encoding: 'utf8' })
    if (result.error) return null // not installed: the parse above stands alone
    if (result.status !== 0) return `ssh-keygen cannot use it: ${(result.stderr || result.stdout || 'no output').trim().split('\n').at(-1)}`
    return null
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// Why a text is not a usable SSH public key, or null when it is one. A private key and an empty text get their
// own words. The key data is parsed field by field, so a line that only looks like a key is refused.
export function publicKeyProblem(text) {
  const key = String(text ?? '').trim()
  if (key.includes('PRIVATE KEY')) return 'it is a private key. Give the public key (the .pub file)'
  if (!key) return 'it is empty. Give the SSH public key (the .pub file)'
  const [type, body, ...rest] = key.split(/[ \t]+/)
  const oneLine = !/[\r\n]/.test(key)
  if (!oneLine || !SSH_KEY_TYPES.includes(type) || !body || !SSH_KEY_BODY.test(body) || (rest.length && !rest.join(' ').trim())) {
    return `it is not an SSH public key, which is one line: a key type (${SSH_KEY_TYPES[0]}, ${SSH_KEY_TYPES[1]}, ...), then the key in base64, then an optional comment. Give the .pub file ssh-keygen wrote`
  }
  const problem = blobProblem(type, Buffer.from(body, 'base64')) ?? sshKeygenProblem(key)
  return problem ? `it is not a usable SSH public key: ${problem}. Give the .pub file ssh-keygen wrote` : null
}

export function sshAvailable() {
  const result = spawnSync('ssh-keygen', ['-Y', 'sign'], { encoding: 'utf8' })
  return !result.error
}

export function defaultKeyPath() {
  const dir = path.join(os.homedir(), '.ssh')
  return DEFAULT_KEYS.map((name) => path.join(dir, name)).find((file) => fs.existsSync(file)) ?? null
}

export function sshSign(payload, keyPath) {
  if (!keyPath || !fs.existsSync(keyPath)) fail('no-key', `No SSH private key at ${keyPath ?? '~/.ssh'}. Pass --key <path>.`)
  // The payload goes in on stdin. A passphrase prompt, if the key has one, is read from the terminal itself.
  const result = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', keyPath, '-n', SSH_NAMESPACE], { input: payload, encoding: 'utf8' })
  if (result.error) fail('no-ssh', `ssh-keygen is not available: ${result.error.message}`)
  if (result.status !== 0 || !result.stdout.includes('BEGIN SSH SIGNATURE')) fail('sign-failed', `ssh-keygen could not sign with that key: ${(result.stderr || 'no output').trim().split('\n').at(-1)}`)
  return result.stdout.trim()
}

// Verify an SSH signature against one registered public key. Returns { ok, detail } and never throws.
export function sshVerify(payload, signature, principal, publicKey) {
  if (!publicKey) return { ok: false, detail: `no SSH public key is registered for ${principal}` }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'franken-verify-'))
  try {
    const allowed = path.join(dir, 'allowed_signers')
    const sigFile = path.join(dir, 'payload.sig')
    fs.writeFileSync(allowed, `${principal} namespaces="${SSH_NAMESPACE}" ${publicKey.trim()}\n`)
    fs.writeFileSync(sigFile, `${signature.trim()}\n`)
    const result = spawnSync('ssh-keygen', ['-Y', 'verify', '-f', allowed, '-I', principal, '-n', SSH_NAMESPACE, '-s', sigFile], { input: payload, encoding: 'utf8' })
    if (result.error) return { ok: false, unavailable: true, detail: `ssh-keygen is not available: ${result.error.message}` }
    return { ok: result.status === 0, detail: (result.stdout || result.stderr || '').trim() }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// A human act needs a terminal, and a process that has said it is an agent (FRANKEN_ACTOR or --actor) is
// refused even with one. Signing is one such act; deciding who may sign is another, since an agent that could
// register a signer or give one a key could sign through it. `declared` is the --actor option, for a command
// that runs outside a project and so has no resolved actor. This is attribution, not proof: a process that
// fakes a terminal and drops FRANKEN_ACTOR gets through, which the Claude Code guard hook is there to stop.
export function requireHumanAtTerminal(ctx, { act, declared } = {}) {
  const next = 'Agents ask the human to run this command, without FRANKEN_ACTOR set.'
  if (!ctx.tty) fail('not-human', `Only a human at an interactive terminal ${act}. ${next}`)
  const ref = ctx.actor ? `${ctx.actor.kind}:${ctx.actor.id}` : (declared ?? ctx.env?.FRANKEN_ACTOR ?? '')
  if (ref && ref.split(':')[0] !== 'human') fail('not-human', `Only a human ${act}, and this process acts as ${ref}. ${next}`)
}

// The human at this terminal, as a registered signer. Fails when there is no terminal or no registration.
export function requireHumanSigner(ctx, { as } = {}) {
  if (!ctx.tty) fail('not-human', 'Signing needs a human at an interactive terminal. Agents never sign: prepare the record and hand it to a human.')
  // A process that has said it is an agent (FRANKEN_ACTOR or --actor) does not sign, even with a terminal.
  if (ctx.actor && ctx.actor.kind !== 'human') fail('not-human', `This process acts as ${ctx.actor.kind}:${ctx.actor.id}, and only a human signs. Agents prepare the record and hand it to a human, who runs this command without FRANKEN_ACTOR set.`)
  const signers = loadSigners(ctx.root)
  const signer = as ? signers.find((item) => item.id === as) : localSigner(ctx.root, signers, { home: ctx.env?.HOME || os.homedir() })
  if (!signer) {
    const hint = as ? `"${as}" is not in qms/signers.json.` : 'Your git email does not match any signer in qms/signers.json.'
    fail('not-a-signer', `${hint} A signer is added with: ./franken signer add --name "<full name>" --email <email> --role owner`)
  }
  if (signer.status !== 'active') fail('revoked', `${signer.name} is no longer an active signer.`)
  return signer
}

// Ask the signer to type their full name. The record, meaning and coverage are shown first: sign what you see.
export async function typedConfirmation(ctx, signer, lines) {
  const shown = [...lines, '', `Type your full name to sign as ${signer.name}, or press Enter to stop:`].map((line) => visible(line)).join('\n')
  const answer = await ctx.ask(`${shown}\n> `)
  if (!sameName(answer, signer.name)) fail('not-signed', 'Not signed: the name typed does not match the signer.')
  return true
}
