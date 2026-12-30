import type { Entry, Peer, Trace } from './model.ts'

export interface Finding {
  at: number
  rule: string
  detail: string
  nodes: number[]
}

interface Commit {
  entry: Entry
  node: number
  term: number
}

const name = (id: number) => String.fromCharCode(65 + id)
const equal = (a: Entry | undefined, b: Entry) =>
  a?.term === b.term && a.request === b.request && a.key === b.key && a.value === b.value

function describe(entry: Entry) {
  return entry.request
    ? `${entry.key}=${entry.value} (request ${entry.request}, term ${entry.term})`
    : `a term ${entry.term} no-op`
}

/**
 * Check immutable snapshots independently of the simulator, packet log and event stream.
 * Keep only the first witness per rule so one bad append cannot flood the timeline.
 */
export function audit(trace: Trace): Finding[] {
  const findings = new Map<string, Finding>()
  const previous = new Map<number, Peer>()
  const leaders = new Map<number, Peer>()
  const committed = new Map<number, Commit>()
  const prefixes = new Map<number, Map<number, Peer>>() // index -> term -> first snapshot
  let at = 0

  function report(rule: string, detail: string, ...nodes: number[]) {
    if (findings.has(rule)) return
    findings.set(rule, { at, rule, detail, nodes: [...new Set(nodes)] })
  }

  function checkLeader(leader: Peer, i: number, commit: Commit) {
    if (leader.term <= commit.term || equal(leader.log[i], commit.entry)) return
    report('Leader completeness',
      `${name(leader.id)} led term ${leader.term} without ${describe(commit.entry)} at index ${i + 1}, committed by ${name(commit.node)} in term ${commit.term}.`,
      commit.node, leader.id)
  }

  for (const frame of trace.frames) {
    at = frame.at
    for (const peer of frame.peers) {
      const { id, term, votedFor, log, commit, kv } = peer
      const node = name(id)
      const prior = previous.get(id)
      if (prior === peer) continue
      previous.set(id, peer)

      if (prior && term < prior.term) {
        report('Persistent term', `${node} went from term ${prior.term} back to ${term}.`, id)
      }
      if (prior && prior.term === term && prior.votedFor !== null && prior.votedFor !== votedFor) {
        report('Persistent vote', `${node} changed its vote for ${name(prior.votedFor)} in term ${term}.`, id)
      }
      if (!Number.isInteger(commit) || commit < 0 || commit > log.length) {
        report('Commit index', `${node} reports commit ${commit} with ${log.length} entries.`, id)
      } else if (prior && commit < prior.commit) {
        report('Commit index', `${node} moved its commit index from ${prior.commit} back to ${commit}.`, id)
      }

      if (peer.up && peer.role === 'leader') {
        const old = leaders.get(term)
        if (old && old.id !== id) {
          report('Election safety', `${name(old.id)} and ${node} both led term ${term}.`, old.id, id)
        }
        if (!old) leaders.set(term, peer)
        if (prior?.up && prior.role === 'leader' && prior.term === term) {
          const changed = prior.log.findIndex((entry, i) => !equal(log[i], entry))
          if (changed >= 0) {
            report('Leader append-only', `${node} changed index ${changed + 1} while leading term ${term}.`, id)
          }
        } else {
          for (const [i, item] of committed) checkLeader(peer, i, item)
        }
      }

      const replay = new Map<string, string>()
      for (let i = 0; i < log.length; i++) {
        const entry = log[i]
        const before = log[i - 1]?.term ?? 0
        if (entry.term < before || entry.term > term || entry.term < 1) {
          report('Log order', `${node} has an out-of-order term at index ${i + 1}.`, id)
        }

        // Induction on i. Equal predecessor terms imply identical predecessor
        // prefixes because we have already checked that pair (index, term).
        let byTerm = prefixes.get(i)
        if (!byTerm) prefixes.set(i, byTerm = new Map())
        const witness = byTerm.get(entry.term)
        if (!witness) {
          byTerm.set(entry.term, peer)
        } else if (!equal(witness.log[i], entry) || (witness.log[i - 1]?.term ?? 0) !== before) {
          report('Log matching',
            `${name(witness.id)} and ${node} have different prefixes ending at index ${i + 1} in term ${entry.term}.`,
            witness.id, id)
        }

        if (i >= commit) continue
        if (entry.request !== 0) replay.set(entry.key, entry.value)
        const seen = committed.get(i)
        if (seen && !equal(seen.entry, entry)) {
          report('Committed prefix',
            `At index ${i + 1}, ${name(seen.node)} committed ${describe(seen.entry)} and ${node} committed ${describe(entry)}.`,
            seen.node, id)
        } else if (!seen || term < seen.term) {
          // A leader may learn about a quorum after a higher term has begun.
          // Use the observation term, never the entry's original term.
          const item = { entry, node: id, term }
          committed.set(i, item)
          for (const leader of leaders.values()) checkLeader(leader, i, item)
        }
      }
      if (Object.keys(kv).length !== replay.size ||
          [...replay].some(([key, value]) => !Object.hasOwn(kv, key) || kv[key] !== value)) {
        report('Applied state', `${node}'s stored values differ from replay through index ${commit}.`, id)
      }
    }
  }

  return [...findings.values()]
}
