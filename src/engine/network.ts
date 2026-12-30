import type { Entry, Packet, Peer, Snapshot } from '../model.ts'
import { randomStream } from './random.ts'

// Requests carry a snapshot of the sender's state. Neither delivery nor an
// acknowledgement may consult the sender's potentially newer log.
export type Rpc =
  | { kind: 'vote'; lastIndex: number; lastTerm: number }
  | { kind: 'ballot'; granted: boolean }
  | { kind: 'append'; prevIndex: number; prevTerm: number; entries: Entry[]; commit: number }
  | { kind: 'snapshot'; snapshot: Snapshot }
  | { kind: 'ack'; success: boolean; index: number }

interface Envelope {
  packet: Packet
  rpc: Rpc
}

function summarize(rpc: Rpc): string {
  switch (rpc.kind) {
    case 'vote':
      return `Last index ${rpc.lastIndex} · last term ${rpc.lastTerm}`
    case 'ballot':
      return rpc.granted ? 'Vote granted' : 'Vote denied'
    case 'append': {
      const n = rpc.entries.length
      const contents = n ? `${n} ${n === 1 ? 'entry' : 'entries'}` : 'Heartbeat'
      return `${contents} · prev ${rpc.prevIndex} (term ${rpc.prevTerm}) · commit ${rpc.commit}`
    }
    case 'snapshot':
      return `Snapshot through index ${rpc.snapshot.index} (term ${rpc.snapshot.term})`
    case 'ack':
      return rpc.success ? `Matched through index ${rpc.index}` : `Rejected at prev index ${rpc.index}`
  }
}

function drop(packet: Packet, at: number, reason: NonNullable<Packet['reason']>) {
  // A packet cancelled mid-flight stays in the delivery queue until its
  // scheduled arrival. Later faults must not change its original diagnosis.
  if (packet.dropped) return
  packet.dropped = true
  packet.dropAt = at
  packet.reason = reason
}

export class Network {
  latency = 35
  loss = 0
  group: number[] = []
  packets: Packet[] = []
  private queue: Envelope[] = []
  private jitter: () => number
  private coin: () => number

  constructor(seed: number) {
    this.jitter = randomStream(seed, 10)
    this.coin = randomStream(seed, 11)
  }

  private separated(a: number, b: number) {
    return this.group.includes(a) !== this.group.includes(b)
  }

  // A cut cancels packets in flight. Healing cannot bring them back.
  partition(group: number[], at: number) {
    this.group = [...group]
    for (const { packet } of this.queue) {
      if (this.separated(packet.from, packet.to)) drop(packet, at, 'partition')
    }
  }

  crash(node: number, at: number) {
    for (const { packet } of this.queue) {
      if (packet.to === node) drop(packet, at, 'offline')
    }
  }

  send(start: number, from: Peer, to: Peer, rpc: Rpc) {
    const delay = Math.max(1, Math.round(this.latency * (0.75 + 0.5 * this.jitter())))
    // Draw once per send, even for an unreachable destination.
    const lost = this.coin() * 100 < this.loss
    const packet: Packet = {
      id: this.packets.length + 1, from: from.id, to: to.id, start,
      end: start + delay, kind: rpc.kind, term: from.term, dropped: false,
      summary: summarize(rpc),
    }
    if (!to.up) drop(packet, start, 'offline')
    else if (this.separated(from.id, to.id)) drop(packet, start, 'partition')
    else if (lost) drop(packet, start, 'loss')
    this.packets.push(packet)
    if (packet.dropped) return

    // The queue is small (at most seven peers). Keep earliest at the end,
    // ordering equal delivery times by send sequence, oldest first.
    let at = this.queue.length
    while (at && this.queue[at - 1].packet.end <= packet.end) at--
    this.queue.splice(at, 0, { packet, rpc })
  }

  get nextDelivery() {
    return this.queue.at(-1)?.packet.end ?? Infinity
  }

  deliver(now: number, receive: (packet: Packet, rpc: Rpc) => void) {
    while (this.nextDelivery === now) {
      const { packet, rpc } = this.queue.pop()!
      if (!packet.dropped) receive(packet, rpc)
    }
  }
}
