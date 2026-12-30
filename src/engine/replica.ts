import type { Entry, LabEvent, Packet, Peer } from '../model.ts'
import { label, Monitor, sameEntry } from './monitor.ts'
import { Network, type Rpc } from './network.ts'
import { randomStream } from './random.ts'

export interface Cluster {
  now: number
  replicas: Replica[]
  network: Network
  events: LabEvent[]
  monitor: Monitor
  quorum: number
}

const heartbeat = 100

/**
 * A single Raft server. Replacing published state instead of mutating it lets
 * historical frames share peers and log entries without cloning each heartbeat.
 * Replication cursors count entries (the zero-based offset of the next entry).
 */
export class Replica {
  state: Peer
  deadline = Infinity
  private cluster: Cluster
  private clock: () => number
  private votes = new Set<number>()
  private next: number[] = []
  private matched: number[] = []

  constructor(cluster: Cluster, id: number, seed: number) {
    this.cluster = cluster
    this.state = {
      id, up: true, role: 'follower', term: 0, votedFor: null, log: [], commit: 0, kv: {},
    }
    this.clock = randomStream(seed, id)
    this.resetTimer()
  }

  private resetTimer() {
    this.deadline = this.cluster.now + 300 + Math.floor(this.clock() * 301)
  }

  private emit(kind: LabEvent['kind'], detail: string, index?: number, request?: number) {
    const { id, term } = this.state
    this.cluster.events.push({ at: this.cluster.now, kind, detail, node: id, term, index, request })
  }

  setOnline(up: boolean) {
    if (this.state.up === up) return
    // Crash recovery retains the durable log, currentTerm, vote and applied KV.
    // No old replication cursor or election tally is used after restart.
    this.state = { ...this.state, up, role: 'follower' }
    if (up) {
      this.resetTimer()
      this.emit('recover', `${label(this.state.id)} restarted`)
    } else {
      this.deadline = Infinity
      this.cluster.network.crash(this.state.id, this.cluster.now)
      this.emit('fault', `${label(this.state.id)} crashed`)
    }
  }

  private send(to: number, rpc: Rpc) {
    const { network, now, replicas } = this.cluster
    network.send(now, this.state, replicas[to].state, rpc)
  }

  private sendAppend(to: number) {
    const { log, commit } = this.state
    const prevIndex = this.next[to]
    this.send(to, {
      kind: 'append', prevIndex, prevTerm: log[prevIndex - 1]?.term ?? 0,
      entries: log.slice(prevIndex), commit,
    })
  }

  private broadcast() {
    for (const { state } of this.cluster.replicas) {
      if (state.id !== this.state.id) this.sendAppend(state.id)
    }
  }

  timeout() {
    const { id, term, log, role } = this.state
    if (role === 'leader') {
      this.deadline = this.cluster.now + heartbeat
      this.broadcast()
      return
    }
    this.state = { ...this.state, role: 'candidate', term: term + 1, votedFor: id }
    this.votes = new Set([id])
    this.resetTimer()
    this.emit('election', `${label(id)} started an election for term ${term + 1}`)
    for (const { state } of this.cluster.replicas) {
      if (state.id !== id) this.send(state.id, {
        kind: 'vote', lastIndex: log.length, lastTerm: log.at(-1)?.term ?? 0,
      })
    }
    this.checkVotes()
  }

  private checkVotes() {
    if (this.votes.size < this.cluster.quorum) return
    const { id, term, log } = this.state
    this.state = { ...this.state, role: 'leader' }
    this.emit('leader', `${label(id)} became leader for term ${term}`)
    this.cluster.monitor.elected(this.cluster.now, this.state)
    this.deadline = this.cluster.now + heartbeat
    this.next = this.cluster.replicas.map(() => log.length)
    this.matched = this.cluster.replicas.map(() => 0)
    // A new-term no-op lets the leader commit an inherited prefix even if
    // there is no client traffic in its own term.
    this.append({ term, key: '', value: '', request: 0 })
  }

  private follow(term: number) {
    const p = this.state
    if (p.role === 'follower' && p.term === term) return
    this.state = { ...p, role: 'follower', term, votedFor: term > p.term ? null : p.votedFor }
    if (p.role === 'leader') {
      this.resetTimer()
      this.emit('stepdown', `${label(p.id)} stepped down in term ${term}`)
    }
  }

  private append(entry: Entry) {
    const { id, log } = this.state
    this.state = { ...this.state, log: [...log, entry] }
    this.matched[id] = log.length + 1
    if (entry.request) {
      this.emit('write', `${label(id)} appended ${entry.key}=${entry.value}`, log.length + 1, entry.request)
    }
    this.advance()
    this.broadcast()
  }

  write(key: string, value: string, request: number) {
    const { id, term, up, role } = this.state
    if (!up || role !== 'leader') {
      this.emit('reject', `${label(id)} rejected ${key} · ${up ? 'not leader' : 'offline'}`, undefined, request)
      return
    }
    this.append({ term, key, value, request })
  }

  private apply(through: number) {
    const { commit, log } = this.state
    if (through <= commit) return
    const kv = { ...this.state.kv }
    for (let i = commit; i < through; i++) {
      const entry = log[i]
      this.cluster.monitor.committed(this.cluster.now, this.state, i + 1, entry)
      if (entry.request) kv[entry.key] = entry.value
    }
    this.state = { ...this.state, commit: through, kv }
  }

  private advance() {
    // The quorum-th longest confirmed prefix is on enough distinct servers.
    // Counting replicas can only directly commit an entry of this leader's term.
    const through = [...this.matched].sort((a, b) => b - a)[this.cluster.quorum - 1]
    if (this.state.log[through - 1]?.term === this.state.term) this.apply(through)
  }

  private receiveAppend(from: number, rpc: Extract<Rpc, { kind: 'append' }>) {
    this.follow(this.state.term)
    this.resetTimer()
    const { prevIndex, prevTerm, entries, commit } = rpc
    const { log, id } = this.state
    const reject = () => this.send(from, { kind: 'ack', success: false, index: prevIndex })
    if (prevIndex && log[prevIndex - 1]?.term !== prevTerm) return reject()

    // A delayed, shorter request must never truncate a matching suffix.
    for (let i = 0; i < entries.length; i++) {
      const offset = prevIndex + i
      if (sameEntry(log[offset], entries[i])) continue
      if (offset < this.state.commit) {
        // Reachable under the intentionally broken quorum rule. Preserve the
        // observed state rather than quietly rewriting an applied command.
        this.cluster.monitor.rollback(this.cluster.now, this.state, offset + 1)
        return reject()
      }
      if (offset < log.length) {
        this.emit('repair', `${label(id)} replaced its log from #${offset + 1}`, offset + 1)
      }
      this.state = { ...this.state, log: log.slice(0, offset).concat(entries.slice(i)) }
      break
    }
    const index = prevIndex + entries.length
    this.apply(Math.min(commit, index))
    this.send(from, { kind: 'ack', success: true, index })
  }

  receive({ from, term }: Packet, rpc: Rpc) {
    if (!this.state.up) return
    if (term > this.state.term) this.follow(term)
    const p = this.state
    const current = term === p.term
    switch (rpc.kind) {
      case 'vote': {
        const lastTerm = p.log.at(-1)?.term ?? 0
        const fresh = rpc.lastTerm > lastTerm ||
          (rpc.lastTerm === lastTerm && rpc.lastIndex >= p.log.length)
        const granted = current && fresh && (p.votedFor === null || p.votedFor === from)
        if (granted) {
          this.state = { ...p, votedFor: from }
          this.resetTimer()
        }
        this.send(from, { kind: 'ballot', granted })
        break
      }
      case 'ballot':
        if (current && p.role === 'candidate' && rpc.granted) {
          this.votes.add(from)
          this.checkVotes()
        }
        break
      case 'append':
        if (current) this.receiveAppend(from, rpc)
        else this.send(from, { kind: 'ack', success: false, index: rpc.prevIndex })
        break
      case 'ack':
        if (current && p.role === 'leader') {
          if (rpc.success && rpc.index > this.matched[from]) {
            this.matched[from] = rpc.index
            this.next[from] = rpc.index
            this.advance()
          } else if (!rpc.success && rpc.index === this.next[from] && rpc.index > this.matched[from]) {
            // Only the rejection of our current probe may move the cursor.
            this.next[from]--
            this.sendAppend(from)
          }
        }
        break
    }
  }
}
