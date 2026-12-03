// Who is acting. Every event names its actor. Agents declare themselves (FRANKEN_ACTOR=agent:<id>);
// a human identity is only accepted from an interactive terminal. This is attribution, not proof:
// what the engine can and cannot prove about identity is written down in qms/procedures.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadAgent, loadSigners } from './config.mjs'
import { ID } from './events.mjs'
import { fail, slug } from './util.mjs'

const ACTOR_REF = new RegExp(ID.actorRef)
export const UNATTRIBUTED = 'unattributed'
// The key files ssh-keygen writes by default (ssh-keygen(1), -f), in the order ssh tries them.
const LOCAL_KEYS = ['id_ed25519', 'id_ecdsa', 'id_rsa']

export function gitConfig(root, key) {
  const result = spawnSync('git', ['config', key], { cwd: root, encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : ''
}

// "ssh-ed25519 AAAA... comment" -> "ssh-ed25519 AAAA...": a key without its comment, for comparing two keys.
const keyOf = (text) => String(text ?? '').trim().split(/\s+/).slice(0, 2).join(' ')

// The public keys of this person's own SSH key pairs (a .pub next to its private key, in ~/.ssh).
function localPublicKeys(home) {
  if (!home) return []
  const dir = path.join(home, '.ssh')
  return LOCAL_KEYS.filter((name) => fs.existsSync(path.join(dir, name)) && fs.existsSync(path.join(dir, `${name}.pub`))).map((name) => {
    try {
      return keyOf(fs.readFileSync(path.join(dir, `${name}.pub`), 'utf8'))
    } catch {
      return ''
    }
  }).filter(Boolean)
}

// The registered signer behind this terminal, or null. Matched by git email first, then by an SSH key pair in
// ~/.ssh whose public key is the one registered for the signer.
export function localSigner(root, signers = loadSigners(root), { home = os.homedir() } = {}) {
  const active = signers.filter((signer) => signer.status === 'active')
  const email = gitConfig(root, 'user.email').toLowerCase()
  const byEmail = email ? active.find((signer) => String(signer.email ?? '').toLowerCase() === email) : null
  if (byEmail) return byEmail
  const mine = localPublicKeys(home)
  return (mine.length && active.find((signer) => signer.ssh_public_key && mine.includes(keyOf(signer.ssh_public_key)))) || null
}

// Human work is recorded under a registered signer's id where the tier's approval gate needs the approver to differ
// from the author (distinct_from_author in qms/taxonomy.json; T3 as shipped), so that rule compares people, not
// spellings (CONTRACT C11). There a human acting under an id that no signer holds is refused, with the ways to fix
// it. At other tiers the work is recorded as before, so a project with no signers still works. `gate` is the
// approval gate of the change's tier.
export function requireRegisteredHuman(ctx, act, gate) {
  const actor = ctx.actor
  if (actor?.kind !== 'human' || !gate?.distinct_from_author) return
  const signers = loadSigners(ctx.root)
  if (signers.some((signer) => signer.id === actor.id)) return
  fail(
    'not-a-signer',
    `At this tier the approver must not be an author, so a human ${act} only under a registered signer id, and no signer in qms/signers.json has the id "${actor.id}". ` +
      'The engine knows you by your git email or your SSH key: set your git email to the one registered for you (git config user.email <email>), or keep the key pair registered for you in ~/.ssh. ' +
      'Not registered yet? A human adds you: ./franken signer add --name "<full name>" --email <git email> --role owner. ' +
      'An agent records work as FRANKEN_ACTOR=agent:<id>.',
  )
}

export function resolveActor({ root, env = process.env, declared, model, tty }) {
  const ref = declared ?? env.FRANKEN_ACTOR
  const withModel = (actor) => {
    const chosen = model ?? env.FRANKEN_MODEL
    return chosen ? { ...actor, model: chosen } : actor
  }
  if (ref) {
    if (!ACTOR_REF.test(ref)) fail('usage', `"${ref}" is not an actor. Use agent:<id>, human:<id> or system:<id>, with a lowercase id.`)
    const [kind, id] = ref.split(':')
    if (kind === 'human') {
      if (!tty) fail('not-human', 'A human identity needs an interactive terminal. Agents act as agent:<id>.')
      const signers = loadSigners(root)
      // A person acts only as themselves (CONTRACT C11): when git email or an SSH key already names a signer, a
      // declared human id must be that signer's.
      const identified = localSigner(root, signers, { home: env.HOME || os.homedir() })
      if (identified && identified.id !== id) {
        fail('not-you', `This terminal is ${identified.name} (signer id "${identified.id}", known by git email or SSH key), and "${ref}" names someone else. A person records and signs only as themselves. Leave out --actor and FRANKEN_ACTOR, and the engine records you as human:${identified.id}.`)
      }
      const signer = signers.find((item) => item.id === id)
      return { kind, id, ...(signer ? { name: signer.name } : {}) }
    }
    if (kind === 'agent') {
      const definition = loadAgent(root, id)
      return withModel({ kind, id, ...(definition ? { name: definition.name, agent_version: definition.version } : {}) })
    }
    return { kind, id }
  }
  if (tty) {
    const signer = localSigner(root, loadSigners(root), { home: env.HOME || os.homedir() })
    if (signer) return { kind: 'human', id: signer.id, name: signer.name }
    // Not a registered signer: fine for reading, refused for recording work (requireRegisteredHuman).
    const name = gitConfig(root, 'user.name') || os.userInfo().username
    return { kind: 'human', id: slug(name) || 'unknown', name }
  }
  // No terminal and no declared identity: an agent that did not say who it is. Recorded, and flagged.
  return withModel({ kind: 'agent', id: UNATTRIBUTED })
}
