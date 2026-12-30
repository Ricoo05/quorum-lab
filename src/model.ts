// Time is virtual and measured in whole milliseconds. Node IDs are zero-based.
export type Mode = 'raft' | 'unsafe'
export type Action =
  | { at: number; type: 'write'; key: string; value: string; target?: number }
  | { at: number; type: 'crash' | 'restart'; node: number }
  | { at: number; type: 'partition'; group: number[] }
  | { at: number; type: 'heal' }
  | { at: number; type: 'network'; latency: number; loss: number }

export interface Scenario {
  version: 1
  name: string
  seed: number
  size: 3 | 5 | 7
  mode: Mode
  duration: number
  actions: Action[]
}

export interface Entry {
  term: number
  key: string
  value: string
  // One-based action ordinal identifies a client request. 0 denotes a no-op.
  request: number
}

export interface Peer {
  id: number
  up: boolean
  role: 'leader' | 'candidate' | 'follower'
  term: number
  votedFor: number | null
  // No sentinel element. Commit is a count, 0 means nothing committed.
  log: Entry[]
  commit: number
  kv: Record<string, string>
}

export interface Packet {
  id: number
  from: number
  to: number
  start: number
  end: number
  kind: 'vote' | 'ballot' | 'append' | 'ack'
  term: number
  dropped: boolean
  // The trace records final outcomes. Replays expose a drop only at dropAt.
  dropAt?: number
  reason?: 'loss' | 'offline' | 'partition'
  summary?: string
}

export type EventKind = 'election' | 'leader' | 'stepdown' | 'write' | 'reject' | 'commit' | 'repair' | 'fault' | 'recover' | 'violation'
export interface LabEvent {
  at: number
  kind: EventKind
  node?: number
  term?: number
  detail: string
  index?: number
  request?: number
}

export interface Frame {
  at: number
  peers: Peer[]
  group: number[]
  latency: number
  loss: number // percent in [0, 100]
}

export interface Trace {
  frames: Frame[]
  packets: Packet[]
  events: LabEvent[]
  quorum: number
}
