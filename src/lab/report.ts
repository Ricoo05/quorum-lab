import { audit } from '../audit.ts'
import { entryAt } from '../log.ts'
import type { Entry, Frame, Scenario, Trace } from '../model.ts'

export interface Receipt extends Entry {
  node: number
  index: number
  at: number
}

export interface Conflict {
  left: Receipt
  right: Receipt
}

/** Return the latest visible state, including all transitions at this millisecond. */
export function frameAt(trace: Trace, at: number): Frame {
  let low = 0
  let high = trace.frames.length
  while (low + 1 < high) {
    const mid = (low + high) >>> 1
    if (trace.frames[mid].at <= at) low = mid
    else high = mid
  }
  return trace.frames[low]
}

// Observe committed prefixes independently of leader events. A follower may
// learn about more than one newly committed entry in the same heartbeat.
function* receipts(trace: Trace): Generator<Receipt> {
  const previous = new Map<number, number>()
  for (const frame of trace.frames) {
    for (const peer of frame.peers) {
      for (let i = previous.get(peer.id) ?? 0; i < peer.commit; i++) {
        // An installed snapshot advances the commit index without showing its entries.
        const item = entryAt(peer, i + 1)
        if (item && item.request !== 0) yield { ...item, node: peer.id, index: i + 1, at: frame.at }
      }
      previous.set(peer.id, peer.commit)
    }
  }
}

/** Narrower than a protocol violation. Require two different client values at
 * one (log index, key), even if they were observed at different virtual times. */
export function conflict(trace: Trace): Conflict | null {
  const seen = new Map<string, Receipt>()
  for (const item of receipts(trace)) {
    const id = item.index + '/' + item.key
    const earlier = seen.get(id)
    if (!earlier) seen.set(id, item)
    else if (earlier.node !== item.node && earlier.value !== item.value) return { left: earlier, right: item }
  }
  return null
}

export interface WriteOutcome {
  request: number
  key: string
  value: string
  at: number
  status: 'committed' | 'rejected' | 'uncommitted'
  latency: number | null
}

export function analyze(scenario: Scenario, trace: Trace) {
  const first = new Map<number, Receipt>()
  for (const receipt of receipts(trace)) {
    if (!first.has(receipt.request)) first.set(receipt.request, receipt)
  }
  const rejected = new Set(trace.events.filter(e => e.kind === 'reject').map(e => e.request))
  const writes = scenario.actions.flatMap<WriteOutcome>((action, i) => {
    if (action.type !== 'write') return []
    const request = i + 1
    const commit = first.get(request)
    return [{
      request, key: action.key, value: action.value, at: action.at,
      status: commit ? 'committed' : rejected.has(request) ? 'rejected' : 'uncommitted',
      latency: commit ? commit.at - action.at : null,
    }]
  })
  const latencies = writes.flatMap(w => w.latency === null ? [] : [w.latency]).sort((a, b) => a - b)
  const percentile = (p: number): number | null => latencies[Math.ceil(p * latencies.length) - 1] ?? null
  const violations = trace.events.filter(e => e.kind === 'violation')
  const clash = conflict(trace)
  const findings = audit(trace)
  return {
    name: scenario.name,
    seed: scenario.seed,
    mode: scenario.mode,
    quorum: trace.quorum,
    size: scenario.size,
    duration: scenario.duration,
    leadersElected: trace.events.filter(e => e.kind === 'leader').length,
    snapshotsTaken: trace.events.filter(e => e.kind === 'compact').length,
    snapshotsInstalled: trace.events.filter(e => e.kind === 'install').length,
    packetsSent: trace.packets.length,
    packetsDropped: trace.packets.filter(p => p.dropped).length,
    committed: first.size,
    latencyMs: { p50: percentile(0.5), p95: percentile(0.95) },
    writes,
    violations,
    findings,
    conflict: clash,
    passed: violations.length === 0 && findings.length === 0 && clash === null,
  }
}
