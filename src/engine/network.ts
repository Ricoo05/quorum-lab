import type { Entry, Packet, Peer } from '../model.ts'
import { randomStream } from './random.ts'

// Requests carry a snapshot of the sender's state. Neither delivery nor an
// acknowledgement may consult the sender's potentially newer log.
export type Rpc =
  | { kind: 'vote'; lastIndex: number; lastTerm: number }
  | { kind: 'ballot'; granted: boolean }
  | { kind: 'append'; prevIndex: number; prevTerm: number; entries: Entry[]; commit: number }
  | { kind: 'ack'; success: boolean; index: number }

interface Envelope {
  packet: Packet
  rpc: Rpc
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
  partition(group: number[]) {
    this.group = [...group]
    for (const { packet } of this.queue) {
      if (this.separated(packet.from, packet.to)) packet.dropped = true
    }
  }

  crash(node: number) {
    for (const { packet } of this.queue) {
      if (packet.to === node) packet.dropped = true
    }
  }

  send(start: number, from: Peer, to: Peer, rpc: Rpc) {
    const delay = Math.max(1, Math.round(this.latency * (0.75 + 0.5 * this.jitter())))
    const dropped = this.coin() * 100 < this.loss || !to.up || this.separated(from.id, to.id)
    const packet: Packet = {
      id: this.packets.length + 1, from: from.id, to: to.id, start,
      end: start + delay, kind: rpc.kind, term: from.term, dropped,
    }
    this.packets.push(packet)
    if (dropped) return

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
