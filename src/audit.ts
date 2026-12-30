import type { Entry, Peer, Trace } from './model.ts'

// Deliberately separate from the engine's accessors in log.ts.
const base = (p: Peer) => p.snapshot ? p.snapshot.index : 0
const entryOf = (p: Peer, index: number): Entry | undefined => p.log[index - base(p) - 1]
const termOf = (p: Peer, index: number) =>
  (index === base(p) ? p.snapshot?.term : entryOf(p, index)?.term) ?? 0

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

function same(a: Record<string, string>, b: Map<string, string>) {
  return Object.keys(a).length === b.size &&
    [...b].every(([key, value]) => Object.hasOwn(a, key) && a[key] === value)
}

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

  function checkLeader(leader: Peer, index: number, commit: Commit) {
    // Entries inside a snapshot are checked by replaying its contents instead.
    if (index <= base(leader) || leader.term <= commit.term || equal(entryOf(leader, index), commit.entry)) return
    report('Leader completeness',
      `${name(leader.id)} led term ${leader.term} without ${describe(commit.entry)} at index ${index}, committed by ${name(commit.node)} in term ${commit.term}.`,
      commit.node, leader.id)
  }

  /** A snapshot must equal the replay of entries other frames showed being committed. */
  function checkSnapshot(peer: Peer, prior: Peer | undefined) {
    const { id, snapshot } = peer
    const node = name(id)
    if (prior?.snapshot && (!snapshot || snapshot.index < prior.snapshot.index)) {
      report('Snapshot contents', `${node} went back from its snapshot through index ${prior.snapshot.index}.`, id)
    }
    if (!snapshot) return
    const { index, term, kv } = snapshot
    const replay = new Map<string, string>()
    for (let i = 1; i <= index; i++) {
      const known = committed.get(i)
      if (!known) {
        report('Snapshot contents', `${node}'s snapshot covers index ${i}, which no server was seen to commit.`, id)
        return
      }
      if (known.entry.request !== 0) replay.set(known.entry.key, known.entry.value)
    }
    const last = committed.get(index)
    if (!last || last.entry.term !== term) {
      report('Snapshot contents',
        `${node}'s snapshot ends at index ${index} in term ${term}, which does not match the committed entry.`, id)
    } else if (!same(kv, replay)) {
      report('Snapshot contents',
        `${node}'s snapshot differs from replaying the committed entries through index ${index}.`, id)
    }
  }

  for (const frame of trace.frames) {
    at = frame.at
    for (const peer of frame.peers) {
      const { id, term, votedFor, log, commit, kv } = peer
      const node = name(id)
      const start = base(peer)
      const end = start + log.length
      const prior = previous.get(id)
      if (prior === peer) continue
      previous.set(id, peer)

      if (prior && term < prior.term) {
        report('Persistent term', `${node} went from term ${prior.term} back to ${term}.`, id)
      }
      if (prior && prior.term === term && prior.votedFor !== null && prior.votedFor !== votedFor) {
        report('Persistent vote', `${node} changed its vote for ${name(prior.votedFor)} in term ${term}.`, id)
      }
      if (!Number.isInteger(commit) || commit < start || commit > end) {
        report('Commit index', `${node} reports commit ${commit} with ${log.length} entries${start ? ` after index ${start}` : ''}.`, id)
      } else if (prior && commit < prior.commit) {
        report('Commit index', `${node} moved its commit index from ${prior.commit} back to ${commit}.`, id)
      }

      if (peer.snapshot !== prior?.snapshot) checkSnapshot(peer, prior)

      if (peer.up && peer.role === 'leader') {
        const old = leaders.get(term)
        if (old && old.id !== id) {
          report('Election safety', `${name(old.id)} and ${node} both led term ${term}.`, old.id, id)
        }
        if (!old) leaders.set(term, peer)
        if (prior?.up && prior.role === 'leader' && prior.term === term) {
          const changed = prior.log.findIndex((entry, i) => {
            const index = base(prior) + i + 1
            return index > start && !equal(entryOf(peer, index), entry)
          })
          if (changed >= 0) {
            report('Leader append-only', `${node} changed index ${base(prior) + changed + 1} while leading term ${term}.`, id)
          }
        } else {
          for (const [index, item] of committed) checkLeader(peer, index, item)
        }
      }

      const replay = new Map(Object.entries(peer.snapshot?.kv ?? {}))
      for (let index = start + 1; index <= end; index++) {
        const entry = entryOf(peer, index)!
        const before = termOf(peer, index - 1)
        if (entry.term < before || entry.term > term || entry.term < 1) {
          report('Log order', `${node} has an out-of-order term at index ${index}.`, id)
        }

        // Induction on index. Equal predecessor terms imply identical predecessor
        // prefixes because we have already checked that pair (index, term).
        let byTerm = prefixes.get(index)
        if (!byTerm) prefixes.set(index, byTerm = new Map())
        const witness = byTerm.get(entry.term)
        if (!witness) {
          byTerm.set(entry.term, peer)
        } else if (!equal(entryOf(witness, index), entry) || termOf(witness, index - 1) !== before) {
          report('Log matching',
            `${name(witness.id)} and ${node} have different prefixes ending at index ${index} in term ${entry.term}.`,
            witness.id, id)
        }

        if (index > commit) continue
        if (entry.request !== 0) replay.set(entry.key, entry.value)
        const seen = committed.get(index)
        if (seen && !equal(seen.entry, entry)) {
          report('Committed prefix',
            `At index ${index}, ${name(seen.node)} committed ${describe(seen.entry)} and ${node} committed ${describe(entry)}.`,
            seen.node, id)
        } else if (!seen || term < seen.term) {
          // A leader may learn about a quorum after a higher term has begun.
          // Use the observation term, never the entry's original term.
          const item = { entry, node: id, term }
          committed.set(index, item)
          for (const leader of leaders.values()) checkLeader(leader, index, item)
        }
      }
      if (!same(kv, replay)) {
        report('Applied state', `${node}'s stored values differ from replay through index ${commit}.`, id)
      }
    }
  }

  return [...findings.values()]
}
