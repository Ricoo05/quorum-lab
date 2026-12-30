import { baseOf, entryAt, lastIndex, termAt } from '../log.ts'
import type { Entry, LabEvent, Packet, Peer, Snapshot } from '../model.ts'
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
  compactAfter: number
  keepEntries: number
}

const heartbeat = 100
const snapshotDelay = 10

/**
 * A single Raft server. Replacing published state instead of mutating it lets
 * historical frames share peers and log entries without cloning each heartbeat.
 * Replication cursors count entries (the zero-based offset of the next entry).
 */
export class Replica {
  state: Peer
  deadline = Infinity
  snapshotAt = Infinity
  private writing: Snapshot | null = null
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
      this.scheduleSnapshot()
      this.emit('recover', `${label(this.state.id)} restarted`)
    } else {
      this.deadline = Infinity
      // A half-written snapshot is lost. The log it would have replaced is not.
      this.snapshotAt = Infinity
      this.writing = null
      this.cluster.network.crash(this.state.id, this.cluster.now)
      this.emit('fault', `${label(this.state.id)} crashed`)
    }
  }

  private send(to: number, rpc: Rpc) {
    const { network, now, replicas } = this.cluster
    network.send(now, this.state, replicas[to].state, rpc)
  }

  private sendAppend(to: number) {
    const { log, commit, snapshot } = this.state
    const prevIndex = this.next[to]
    if (snapshot && prevIndex < snapshot.index) {
      // The entries this follower needs were discarded. Send their result.
      this.send(to, { kind: 'snapshot', snapshot })
      return
    }
    this.send(to, {
      kind: 'append', prevIndex, prevTerm: termAt(this.state, prevIndex) ?? 0,
      entries: log.slice(prevIndex - baseOf(this.state)), commit,
    })
  }

  private broadcast() {
    for (const { state } of this.cluster.replicas) {
      if (state.id !== this.state.id) this.sendAppend(state.id)
    }
  }

  timeout() {
    const { id, term, role } = this.state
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
        kind: 'vote', lastIndex: lastIndex(this.state), lastTerm: this.lastTerm(),
      })
    }
    this.checkVotes()
  }

  private lastTerm() {
    return termAt(this.state, lastIndex(this.state)) ?? 0
  }

  private checkVotes() {
    if (this.votes.size < this.cluster.quorum) return
    const { id, term } = this.state
    this.state = { ...this.state, role: 'leader' }
    this.emit('leader', `${label(id)} became leader for term ${term}`)
    this.cluster.monitor.elected(this.cluster.now, this.state)
    this.deadline = this.cluster.now + heartbeat
    this.next = this.cluster.replicas.map(() => lastIndex(this.state))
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
    const index = lastIndex(this.state)
    this.matched[id] = index
    if (entry.request) {
      this.emit('write', `${label(id)} appended ${entry.key}=${entry.value}`, index, entry.request)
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
    const { commit } = this.state
    if (through <= commit) return
    const kv = { ...this.state.kv }
    for (let index = commit + 1; index <= through; index++) {
      const entry = entryAt(this.state, index)!
      this.cluster.monitor.committed(this.cluster.now, this.state, index, entry)
      if (entry.request) kv[entry.key] = entry.value
    }
    this.state = { ...this.state, commit: through, kv }
    this.scheduleSnapshot()
  }

  // Stop short of the commit index, so a follower that is only a few entries
  // behind can still be sent those entries. The current state is then too new
  // for the snapshot. Rebuild the older one from committed, immutable entries.
  private scheduleSnapshot() {
    const { commit, snapshot } = this.state
    const base = baseOf(this.state)
    const index = commit - this.cluster.keepEntries
    if (this.writing || index - base < this.cluster.compactAfter) return
    const kv = { ...snapshot?.kv }
    for (let i = base + 1; i <= index; i++) {
      const entry = entryAt(this.state, i)!
      if (entry.request) kv[entry.key] = entry.value
    }
    this.writing = { index, term: termAt(this.state, index)!, kv }
    this.snapshotAt = this.cluster.now + snapshotDelay
  }

  /** Swap the covered prefix for the finished snapshot. */
  compact() {
    const snapshot = this.writing!
    this.writing = null
    this.snapshotAt = Infinity
    const base = baseOf(this.state)
    // The leader may have installed a newer snapshot here in the meantime.
    if (snapshot.index > base) {
      this.state = { ...this.state, snapshot, log: this.state.log.slice(snapshot.index - base) }
      const count = snapshot.index - base
      this.emit('compact',
        `${label(this.state.id)} replaced ${count} ${count === 1 ? 'entry' : 'entries'} with a snapshot through #${snapshot.index}`,
        snapshot.index)
    }
    this.scheduleSnapshot()
  }

  private advance() {
    // The quorum-th longest confirmed prefix is on enough distinct servers.
    // Counting replicas can only directly commit an entry of this leader's term.
    const through = [...this.matched].sort((a, b) => b - a)[this.cluster.quorum - 1]
    if (entryAt(this.state, through)?.term === this.state.term) this.apply(through)
  }

  private receiveAppend(from: number, rpc: Extract<Rpc, { kind: 'append' }>) {
    this.follow(this.state.term)
    this.resetTimer()
    const { prevIndex, prevTerm, entries, commit } = rpc
    const { id } = this.state
    const base = baseOf(this.state)
    const reject = () => this.send(from, { kind: 'ack', success: false, index: prevIndex })
    // Below our snapshot the entries are gone, but they were committed. Skip to
    // the first one we can still compare.
    if (prevIndex >= base && termAt(this.state, prevIndex) !== prevTerm) return reject()

    // A delayed, shorter request must never truncate a matching suffix.
    for (let i = Math.max(0, base - prevIndex); i < entries.length; i++) {
      const position = prevIndex + i + 1
      if (sameEntry(entryAt(this.state, position), entries[i])) continue
      if (position <= this.state.commit) {
        // Reachable under the intentionally broken quorum rule. Preserve the
        // observed state rather than quietly rewriting an applied command.
        this.cluster.monitor.rollback(this.cluster.now, this.state, position)
        return reject()
      }
      if (position <= lastIndex(this.state)) {
        this.emit('repair', `${label(id)} replaced its log from #${position}`, position)
      }
      this.state = { ...this.state, log: this.state.log.slice(0, position - base - 1).concat(entries.slice(i)) }
      break
    }
    const index = prevIndex + entries.length
    this.apply(Math.min(commit, index))
    this.send(from, { kind: 'ack', success: true, index })
  }

  private receiveSnapshot(from: number, snapshot: Snapshot) {
    this.follow(this.state.term)
    this.resetTimer()
    const { index, term, kv } = snapshot
    const held = termAt(this.state, index)
    if (index <= this.state.commit) {
      // Late or repeated. Our own state already includes it, and going back
      // would undo applied writes.
      const conflicting = held !== undefined && held !== term
      if (conflicting) this.cluster.monitor.rollback(this.cluster.now, this.state, index)
      this.send(from, { kind: 'ack', success: !conflicting, index })
      return
    }
    // A matching entry proves the suffix after it belongs to the same history.
    const log = held === term ? this.state.log.slice(index - baseOf(this.state)) : []
    this.state = { ...this.state, snapshot, log, commit: index, kv }
    this.emit('install', `${label(this.state.id)} installed ${label(from)}’s snapshot through #${index}`, index)
    this.send(from, { kind: 'ack', success: true, index })
  }

  receive({ from, term }: Packet, rpc: Rpc) {
    if (!this.state.up) return
    if (term > this.state.term) this.follow(term)
    const p = this.state
    const current = term === p.term
    switch (rpc.kind) {
      case 'vote': {
        const lastTerm = this.lastTerm()
        const fresh = rpc.lastTerm > lastTerm ||
          (rpc.lastTerm === lastTerm && rpc.lastIndex >= lastIndex(p))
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
      case 'snapshot':
        if (current) this.receiveSnapshot(from, rpc.snapshot)
        else this.send(from, { kind: 'ack', success: false, index: rpc.snapshot.index })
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
