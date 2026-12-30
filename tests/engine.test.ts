import assert from 'node:assert/strict'
import { test } from 'node:test'
import { simulate } from '../src/engine/index.ts'
import { Monitor } from '../src/engine/monitor.ts'
import { Network, type Rpc } from '../src/engine/network.ts'
import { type Cluster, Replica } from '../src/engine/replica.ts'
import type { Action, Entry, LabEvent, Scenario } from '../src/model.ts'

function run(actions: Action[], overrides: Partial<Scenario> = {}) {
  return simulate({
    version: 1, name: 'Test', seed: 45, size: 3, duration: 3000, mode: 'raft', actions, ...overrides,
  })
}

const write = (at: number, value: string): Action => ({ at, type: 'write', key: 'region', value })
const entry: Entry = { term: 1, request: 1, key: 'region', value: 'west' }

// Drive a single server with explicitly reordered / duplicated RPCs. The
// simulator does not normally duplicate packets, but repeated probes can occur.
function fixture(size = 3, compactAfter = Infinity) {
  const events: LabEvent[] = []
  const cluster: Cluster = {
    events, now: 100, quorum: Math.ceil(size / 2), compactAfter, keepEntries: 0, replicas: [],
    network: new Network(45), monitor: new Monitor(events),
  }
  cluster.replicas = Array.from({ length: size }, (_, i) => new Replica(cluster, i, 45))
  const server = cluster.replicas[0]
  let counter = 0
  function receive(from: number, term: number, rpc: Rpc) {
    const end = ++cluster.now
    server.receive({ id: ++counter, kind: rpc.kind, from, to: 0, term, start: end - 1, end, dropped: false }, rpc)
  }
  return { server, receive, cluster }
}

test('seeded replay is deterministic, including packet loss and jitter', () => {
  const actions: Action[] = [
    write(800, 'south'), { at: 1000, type: 'network', latency: 125, loss: 50 },
    { at: 2400, type: 'network', latency: 35, loss: 0 },
  ]
  const a = run(actions)
  const b = run(structuredClone(actions))
  assert.deepEqual(a, b)
  assert.notDeepEqual(a.packets, run(actions, { seed: 46 }).packets)
  assert.ok(a.packets.some(p => p.dropped))
  assert.ok(a.packets.every(p => p.end > p.start && p.from !== p.to))
  assert.equal(a.frames[0].at, 0)
  for (let i = 1; i < a.frames.length; ++i) assert.ok(a.frames[i].at > a.frames[i - 1].at)
})

test('same-time actions run in input order, preserving request IDs and historical states', () => {
  const trace = run([write(0, 'early'), write(800, 'west'), write(800, 'north'), write(1300, 'east')])
  assert.equal(trace.events[0].kind, 'reject')
  assert.equal(trace.events[0].request, 1)
  assert.deepEqual(trace.events.filter(e => e.kind === 'commit').map(e => e.request), [2, 3, 4])
  const earlier = trace.frames.findLast(f => f.at < 1300)!
  for (const p of earlier.peers) {
    assert.deepEqual(p.kv, { region: 'north' })
    assert.deepEqual(p.log.map(e => e.request), [0, 2, 3])
  }
  assert.ok(trace.frames.at(-1)!.peers.every(p => p.kv.region === 'east'))
})

test('a partition cancels a packet arriving at the cut, even if healed at that instant', () => {
  const first = run([]).packets[0]
  assert.equal(first.kind, 'vote')
  assert.equal(first.dropped, false)
  const trace = run([
    { at: first.end, type: 'partition', group: [first.to] },
    { at: first.end, type: 'heal' },
  ])
  assert.equal(trace.packets[0].dropped, true)
  assert.equal(trace.packets[0].dropAt, first.end)
  assert.equal(trace.packets[0].reason, 'partition')
  assert.ok(!trace.packets.some(p => p.kind === 'ballot' && p.from === first.to && p.start === first.end))
})

test('in-flight drops retain the first cause and the time it became visible', () => {
  const first = run([]).packets[0]
  const at = first.start + 1
  const crash: Action = { at, type: 'crash', node: first.to }
  const cut: Action = { at, type: 'partition', group: [first.to] }
  const stopped = run([crash, { ...cut, at: at + 1 }]).packets[0]
  const isolated = run([cut, { ...crash, at: at + 1 }]).packets[0]
  assert.deepEqual(stopped, { ...first, dropped: true, dropAt: at, reason: 'offline' })
  assert.deepEqual(isolated, { ...first, dropped: true, dropAt: at, reason: 'partition' })
  assert.equal(first.dropAt, undefined)
  assert.equal(first.reason, undefined)
})

test('drops at send distinguish offline recipients, cut links and random loss', () => {
  const trace = run([
    { at: 0, type: 'network', latency: 35, loss: 100 },
    { at: 0, type: 'partition', group: [1, 2] },
    { at: 0, type: 'crash', node: 1 },
  ], { size: 5 })
  const packets = trace.packets.slice(0, 4)
  assert.deepEqual(packets.map(p => p.reason), ['offline', 'partition', 'loss', 'loss'])
  assert.ok(packets.every(p => p.dropped && p.start === p.dropAt))
})

test('packet summaries describe the messages as sent, including negative responses', () => {
  const { cluster } = fixture()
  const { network, replicas } = cluster
  const send = (rpc: Rpc) => network.send(100, replicas[0].state, replicas[1].state, rpc)
  send({ kind: 'vote', lastIndex: 3, lastTerm: 2 })
  send({ kind: 'ballot', granted: false })
  send({ kind: 'ballot', granted: true })
  send({ kind: 'append', prevIndex: 2, prevTerm: 1, commit: 1, entries: [entry] })
  send({ kind: 'append', prevIndex: 3, prevTerm: 1, commit: 3, entries: [] })
  send({ kind: 'ack', success: true, index: 3 })
  send({ kind: 'ack', success: false, index: 2 })
  assert.deepEqual(network.packets.map(p => p.summary), [
    'Last index 3 · last term 2', 'Vote denied', 'Vote granted',
    '1 entry · prev 2 (term 1) · commit 1', 'Heartbeat · prev 3 (term 1) · commit 3',
    'Matched through index 3', 'Rejected at prev index 2',
  ])
})

test('total packet loss prevents election until delivery resumes', () => {
  const trace = run([
    { at: 0, type: 'network', latency: 10, loss: 100 },
    write(1200, 'west'),
    { at: 1400, type: 'network', latency: 10, loss: 0 },
    write(2500, 'east'),
  ])
  assert.ok(trace.packets.filter(p => p.start < 1400).every(p => p.dropped))
  assert.ok(trace.events.find(e => e.kind === 'leader')!.at > 1400)
  assert.deepEqual(trace.events.filter(e => e.kind === 'reject').map(e => e.request), [2])
  assert.ok(trace.frames.at(-1)!.peers.every(p => p.kv.region === 'east'))
})

test('recovery preserves votes, term, committed state and log, never leadership', () => {
  const trace = run([
    write(800, 'west'), { at: 1250, type: 'crash', node: 0 },
    { at: 1400, type: 'restart', node: 0 },
  ])
  const before = trace.frames.findLast(f => f.at < 1250)!.peers[0]
  assert.equal(before.role, 'leader')
  assert.equal(before.kv.region, 'west')
  assert.deepEqual(trace.frames.find(f => f.at === 1250)!.peers[0], { ...before, up: false, role: 'follower' })
  assert.deepEqual(trace.frames.find(f => f.at === 1400)!.peers[0], { ...before, role: 'follower' })
})

test('a replacement leader learning an existing commit does not announce the request twice', () => {
  const trace = run([write(750, 'west'), { at: 830, type: 'crash', node: 0 }])
  assert.equal(trace.events.filter(e => e.kind === 'commit').length, 1)
  assert.equal(trace.events.filter(e => e.kind === 'leader').length, 2)
  assert.ok(trace.frames.at(-1)!.peers.every(p => p.kv.region === 'west'))
})

test('majority rule prevents the minority from committing, then repairs its suffix', () => {
  for (const size of [3, 5, 7] as const) {
    const group = Array.from({ length: Math.floor(size / 2) }, (_, i) => i)
    const trace = run([
      { at: 1000, type: 'partition', group },
      { at: 1100, type: 'write', key: 'region', value: 'stale', target: 0 },
      // At size seven the four reachable replicas split five successive votes.
      write(4200, 'new'),
      { at: 4800, type: 'heal' },
    ], { size, duration: 6000 })
    assert.equal(trace.quorum, group.length + 1)
    assert.ok(trace.events.some(e => e.kind === 'write' && e.request === 2))
    assert.deepEqual(trace.events.filter(e => e.kind === 'commit').map(e => e.request), [3])
    assert.ok(trace.events.some(e => e.kind === 'repair' && e.node === 0))
    assert.ok(!trace.events.some(e => e.kind === 'violation'))
    assert.ok(trace.frames.at(-1)!.peers.every(p => p.kv.region === 'new'))
  }
})

test('the intentionally unsafe threshold can lead to contradictory committed entries', () => {
  const trace = run([
    { at: 0, type: 'partition', group: [0] },
    { at: 900, type: 'write', target: 0, key: 'region', value: 'west' },
    { at: 950, type: 'write', target: 2, key: 'region', value: 'east' },
  ], { mode: 'unsafe' })
  assert.equal(trace.quorum, 1)
  assert.ok(trace.events.some(e => e.kind === 'violation' && e.index === 2))
  assert.equal(trace.frames.at(-1)!.peers[0].kv.region, 'west')
  assert.equal(trace.frames.at(-1)!.peers[2].kv.region, 'east')
})

test('every two-way cut of 3, 5 and 7 nodes allows a write on A iff A retains a majority', () => {
  for (const size of [3, 5, 7] as const) {
    // Assign A to a fixed side, then enumerate each nonempty opposing side.
    // Start from a stable term and issue a request after the cut.
    for (let mask = 1; mask < (1 << (size - 1)); mask++) {
      const group = Array.from({ length: size - 1 }, (_, i) => i + 1)
        .filter(id => mask & (1 << (id - 1)))
      const trace = run([
        { at: 1000, type: 'partition', group },
        { at: 1200, type: 'write', target: 0, key: 'cut', value: String(mask) },
      ], { size })
      const committed = trace.frames.at(-1)!.peers[0].kv.cut === String(mask)
      assert.equal(committed, size - group.length > size / 2, `size=${size}, mask=${mask}`)
      assert.ok(!trace.events.some(e => e.kind === 'violation'))
    }
  }
})

test('voting checks freshness by last term then length, and persists through restart', () => {
  const { server, receive } = fixture()
  server.state = { ...server.state, term: 2, log: [{ ...entry, term: 2 }] }
  receive(1, 3, { kind: 'vote', lastIndex: 9, lastTerm: 1 })
  assert.equal(server.state.term, 3)
  assert.equal(server.state.votedFor, null)
  receive(2, 3, { kind: 'vote', lastIndex: 1, lastTerm: 2 })
  assert.equal(server.state.votedFor, 2)
  server.setOnline(false)
  server.setOnline(true)
  receive(1, 3, { kind: 'vote', lastIndex: 2, lastTerm: 2 })
  assert.equal(server.state.votedFor, 2)
})

test('stale and duplicated ballots / acknowledgments cannot form a quorum', () => {
  const { server, receive } = fixture(5)
  server.timeout()
  server.timeout()
  const granted: Rpc = { kind: 'ballot', granted: true }
  receive(1, 1, granted)
  receive(2, 2, granted)
  receive(2, 2, granted)
  assert.equal(server.state.role, 'candidate')
  receive(3, 2, granted)
  assert.equal(server.state.role, 'leader')
  const ack: Rpc = { kind: 'ack', success: true, index: 1 }
  receive(1, 1, ack)
  receive(2, 2, ack)
  receive(2, 2, ack)
  assert.equal(server.state.commit, 0)
  receive(4, 2, ack)
  assert.equal(server.state.commit, 1)
  receive(1, 3, { kind: 'ack', success: false, index: 0 })
  assert.equal(server.state.role, 'follower')
})

test('old-term replication cannot commit until a current-term entry reaches quorum', () => {
  const { server, receive } = fixture()
  server.state = { ...server.state, term: 1, log: [entry] }
  server.timeout()
  receive(1, 2, { kind: 'ballot', granted: true })
  assert.equal(server.state.log[1].request, 0)
  receive(1, 2, { kind: 'ack', index: 1, success: true })
  assert.equal(server.state.commit, 0)
  receive(1, 2, { kind: 'ack', index: 2, success: true })
  assert.equal(server.state.commit, 2)
  assert.deepEqual(server.state.kv, { region: 'west' })
})

test('a stale heartbeat cannot truncate a matching suffix or commit unverified entries', () => {
  const { server, receive } = fixture()
  const append: Rpc = { kind: 'append', prevIndex: 0, prevTerm: 0, commit: 0, entries: [entry] }
  receive(1, 1, { ...append, entries: [entry, { ...entry, request: 2, value: 'east' }] })
  receive(1, 1, { ...append, commit: 2 })
  assert.equal(server.state.log.length, 2)
  assert.equal(server.state.commit, 1)
  assert.equal(server.state.kv.region, 'west')
  receive(2, 2, { ...append, prevIndex: 2, prevTerm: 2, entries: [], commit: 2 })
  assert.equal(server.state.commit, 1)
  receive(2, 2, { ...append, prevIndex: 1, prevTerm: 1, entries: [{ ...entry, term: 2, request: 3, value: 'north' }], commit: 2 })
  assert.equal(server.state.kv.region, 'north')
})
