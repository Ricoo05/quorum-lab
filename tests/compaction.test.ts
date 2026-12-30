import assert from 'node:assert/strict'
import { test } from 'node:test'
import { audit } from '../src/audit.ts'
import { simulate } from '../src/engine/index.ts'
import { Monitor } from '../src/engine/monitor.ts'
import { Network, type Rpc } from '../src/engine/network.ts'
import { type Cluster, Replica } from '../src/engine/replica.ts'
import { analyze } from '../src/lab/report.ts'
import { scenarios } from '../src/lab/scenarios.ts'
import { baseOf, lastIndex, termAt } from '../src/log.ts'
import type { Entry, Peer, Snapshot, Trace } from '../src/model.ts'
import { validateScenario } from '../src/validate.ts'

const catchup = scenarios.find(s => s.name === 'Snapshot catch-up')!
const put = (term: number, request: number, value: string): Entry => ({ term, request, key: 'zone', value })
const one = put(1, 1, 'a')
const two = put(1, 2, 'b')
const three = put(2, 3, 'c')

// Drive server A directly with hand-ordered RPCs.
function fixture(compactAfter = Infinity, keepEntries = 0) {
  const cluster: Cluster = {
    events: [], now: 100, quorum: 2, compactAfter, keepEntries, replicas: [],
    network: new Network(45), monitor: new Monitor([]),
  }
  cluster.replicas = [0, 1, 2].map(id => new Replica(cluster, id, 45))
  const server = cluster.replicas[0]
  const receive = (from: number, term: number, rpc: Rpc) => {
    const end = ++cluster.now
    server.receive({ id: end, kind: rpc.kind, from, to: 0, term, start: end - 1, end, dropped: false }, rpc)
    return cluster.network.packets.at(-1)!.summary
  }
  return { cluster, server, receive }
}
const install = (snapshot: Snapshot): Rpc => ({ kind: 'snapshot', snapshot })
const append = (prevIndex: number, prevTerm: number, entries: Entry[], commit: number): Rpc =>
  ({ kind: 'append', prevIndex, prevTerm, entries, commit })

test('a returning server receives a snapshot once the entries it needs are gone', () => {
  const trace = simulate(catchup)
  const report = analyze(catchup, trace)
  assert.equal(report.passed, true)
  assert.equal(report.committed, 7)
  const arrival = trace.events.find(e => e.kind === 'install' && e.node === 4)!
  const before = trace.frames.findLast(f => f.at < arrival.at)!.peers
  assert.ok(lastIndex(before[4]) < baseOf(before[0]), 'the leader no longer holds the next entry')
  for (const p of trace.frames.at(-1)!.peers) {
    assert.deepEqual(p.kv, { region: 'south', capacity: '96', traffic: '100%' })
    assert.ok(p.log.length < catchup.compactAfter! + catchup.keepEntries!)
  }
})

test('compaction changes storage, not results', () => {
  const { compactAfter: _, keepEntries: __, ...whole } = catchup
  const final = (s: typeof catchup) => simulate(s).frames.at(-1)!.peers.map(p => [p.commit, p.kv])
  const expected = final(whole)
  assert.ok(simulate(whole).frames.every(f => f.peers.every(p => !p.snapshot)))
  for (const compactAfter of [1, 2, 3, 7, 100]) {
    for (const keepEntries of [0, 1, 5]) assert.deepEqual(final({ ...whole, compactAfter, keepEntries }), expected)
  }
})

test('a snapshot keeps the state from when it began, while newer writes continue', () => {
  const { cluster, server, receive } = fixture(2)
  receive(1, 1, append(0, 0, [one, two], 2))
  const due = server.snapshotAt
  receive(1, 2, append(2, 1, [three], 3))
  assert.equal(server.state.kv.zone, 'c')
  cluster.now = due
  server.compact()
  assert.deepEqual(server.state.snapshot, { index: 2, term: 1, kv: { zone: 'b' } })
  assert.deepEqual(server.state.log, [three])
  assert.equal(server.state.commit, 3)
  assert.equal(termAt(server.state, 2), 1)
  assert.equal(termAt(server.state, 1), undefined)
})

test('a crash abandons an unfinished snapshot and keeps the log', () => {
  const { server, receive } = fixture(2)
  receive(1, 1, append(0, 0, [one, two], 2))
  server.setOnline(false)
  assert.equal(server.snapshotAt, Infinity)
  assert.deepEqual(server.state.log, [one, two])
  server.setOnline(true)
  assert.ok(server.snapshotAt < Infinity, 'the restarted server tries again')
})

test('installing keeps a matching suffix and discards a conflicting log', () => {
  const snapshot = { index: 2, term: 1, kv: { zone: 'b' } }
  const matching = fixture()
  matching.receive(1, 2, append(0, 0, [one, two, three], 0))
  assert.equal(matching.receive(1, 2, install(snapshot)), 'Matched through index 2')
  assert.deepEqual(matching.server.state.log, [three])
  assert.equal(matching.server.state.commit, 2)

  const conflicting = fixture()
  conflicting.receive(1, 3, append(0, 0, [one, three, three], 0))
  conflicting.receive(2, 4, install(snapshot))
  assert.deepEqual(conflicting.server.state.log, [])
  assert.deepEqual(conflicting.server.state.kv, { zone: 'b' })
})

test('late snapshots and appends cannot move a server backwards', () => {
  const { server, receive } = fixture()
  receive(1, 2, install({ index: 3, term: 2, kv: { zone: 'c' } }))
  const state = server.state
  assert.equal(receive(1, 2, install({ index: 2, term: 1, kv: { zone: 'b' } })), 'Matched through index 2')
  assert.equal(server.state, state)
  // This append starts inside the snapshot. Only entry 4 is new.
  receive(1, 2, append(0, 0, [one, two, three, put(2, 4, 'd')], 4))
  assert.deepEqual(server.state.log.map(e => e.request), [4])
  assert.equal(server.state.kv.zone, 'd')
  receive(1, 2, append(1, 1, [two], 2))
  assert.equal(server.state.commit, 4)
  assert.equal(receive(2, 1, install({ index: 9, term: 1, kv: {} })), 'Rejected at prev index 9')
  assert.equal(server.state.commit, 4)
})

test('votes and new entries count the compacted prefix', () => {
  const { server, receive } = fixture()
  receive(1, 2, install({ index: 3, term: 2, kv: { zone: 'c' } }))
  assert.equal(receive(1, 3, { kind: 'vote', lastIndex: 2, lastTerm: 2 }), 'Vote denied')
  assert.equal(receive(2, 3, { kind: 'vote', lastIndex: 3, lastTerm: 2 }), 'Vote granted')
  server.timeout()
  receive(1, 4, { kind: 'ballot', granted: true })
  assert.equal(server.state.role, 'leader')
  assert.equal(lastIndex(server.state), 4)
  assert.equal(receive(1, 4, { kind: 'ack', success: false, index: 3 }), 'Snapshot through index 3 (term 2)')
})

test('the auditor rejects snapshots that disagree with committed history', () => {
  const base: Peer = {
    id: 0, up: true, role: 'follower', term: 2, votedFor: null, log: [one, two], commit: 2, kv: { zone: 'b' },
  }
  const history = (next: Peer): Trace => ({
    frames: [base, next].map((p, at) => ({ at, peers: [p], group: [], latency: 35, loss: 0 })),
    packets: [], events: [], quorum: 1,
  })
  const rules = (snapshot: Snapshot, kv = snapshot.kv) =>
    audit(history({ ...base, log: [], commit: snapshot.index, kv, snapshot })).map(f => f.rule)
  assert.deepEqual(rules({ index: 2, term: 1, kv: { zone: 'b' } }), [])
  assert.deepEqual(rules({ index: 2, term: 1, kv: { zone: 'a' } }), ['Snapshot contents'])
  assert.deepEqual(rules({ index: 2, term: 2, kv: { zone: 'b' } }), ['Snapshot contents'])
  assert.deepEqual(rules({ index: 3, term: 1, kv: { zone: 'b' } }), ['Snapshot contents'])
  assert.deepEqual(rules({ index: 2, term: 1, kv: { zone: 'b' } }, { zone: 'x' }), ['Applied state'])
  const short = { ...base, log: [], snapshot: { index: 2, term: 1, kv: { zone: 'b' } }, commit: 1 }
  assert.ok(audit(history(short)).some(f => f.rule === 'Commit index'))
})

test('the threshold is optional, bounded and preserved', () => {
  assert.equal(validateScenario(catchup).compactAfter, 4)
  assert.ok(!('compactAfter' in validateScenario(scenarios[0])))
  for (const compactAfter of [0, 101, 1.5, '4', null]) {
    assert.throws(() => validateScenario({ ...catchup, compactAfter }), /Compaction threshold/)
  }
})

test('a snapshot that keeps recent entries holds the older state, not the current one', () => {
  const { cluster, server, receive } = fixture(1, 2)
  receive(1, 2, append(0, 0, [one, two], 2))
  assert.equal(server.snapshotAt, Infinity, 'two entries are kept, so nothing is due yet')
  receive(1, 2, append(2, 1, [three], 3))
  cluster.now = server.snapshotAt
  server.compact()
  assert.deepEqual(server.state.snapshot, { index: 1, term: 1, kv: { zone: 'a' } })
  assert.deepEqual(server.state.log, [two, three])
  assert.equal(server.state.kv.zone, 'c')
  // The next snapshot builds on the previous one.
  receive(1, 2, append(3, 2, [put(2, 4, 'd')], 4))
  cluster.now = server.snapshotAt
  server.compact()
  assert.deepEqual(server.state.snapshot, { index: 2, term: 1, kv: { zone: 'b' } })
})

test('keeping recent entries spares a server that is only slightly behind', () => {
  const installs = (keepEntries: number) =>
    simulate({ ...catchup, keepEntries }).events.filter(e => e.kind === 'install').map(e => e.node)
  assert.deepEqual(installs(0), [4, 1], 'B lacked one acknowledgement and still got a whole snapshot')
  assert.deepEqual(installs(2), [4], 'E really needs the discarded entries')
})

test('entries to keep are bounded and need a threshold', () => {
  assert.equal(validateScenario(catchup).keepEntries, 2)
  for (const keepEntries of [-1, 101, 0.5, null]) {
    assert.throws(() => validateScenario({ ...catchup, keepEntries }), /Entries to keep/)
  }
  assert.throws(() => validateScenario({ ...scenarios[0], keepEntries: 2 }), /needs a compaction threshold/)
})
