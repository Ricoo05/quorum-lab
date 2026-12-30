import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { audit } from '../src/audit.ts'
import { simulate } from '../src/engine/index.ts'
import { scenarios } from '../src/lab/scenarios.ts'
import type { Entry, Peer, Trace } from '../src/model.ts'
import { validateScenario } from '../src/validate.ts'

// Directly mutate observation histories. No simulator hook can "help" the
// auditor identify these faults and all event and packet streams are empty.
const west: Entry = { term: 1, key: 'zone', value: 'west', request: 1 }
const east: Entry = { term: 2, key: 'zone', value: 'east', request: 2 }
const noop: Entry = { term: 3, key: '', value: '', request: 0 }

function peer(id: number, props: Partial<Peer> = {}): Peer {
  return { id, up: true, role: 'follower', term: 1, votedFor: null, log: [], commit: 0, kv: {}, ...props }
}

function trace(...history: Peer[][]): Trace {
  return {
    frames: history.map((peers, i) => ({ at: i * 100, peers, group: [], latency: 35, loss: 0 })),
    packets: [], events: [], quorum: 2,
  }
}

function witness(history: Trace, rule: string) {
  const findings = audit(history).filter(item => item.rule === rule)
  assert.equal(findings.length, 1, 'expected exactly one finding for ' + rule)
  return findings[0]
}

test('election safety remembers a leader after a crash and deduplicates later witnesses', () => {
  const a = peer(0, { role: 'leader' })
  const offline = { ...a, up: false }
  const b = peer(1, { role: 'leader' })
  const history = trace([a, peer(1), peer(2)], [offline, b, peer(2)], [offline, b, peer(2, { role: 'leader' })])
  const item = witness(history, 'Election safety')
  assert.deepEqual(item.nodes, [0, 1])
  assert.equal(item.at, 100)
  assert.match(item.detail, /A and B/)
})

test('different terms can have concurrent leaders', () => {
  const a = peer(0, { role: 'leader' })
  const b = peer(1, { role: 'leader', term: 2 })
  assert.deepEqual(audit(trace([a, b, peer(2)])), [])
})

test('term and votes survive a restart within the same term', () => {
  const a = peer(0, { term: 3, votedFor: 1 })
  const offline = { ...a, up: false }
  assert.deepEqual(audit(trace([a], [offline], [a])), [])
  witness(trace([a], [offline], [peer(0)]), 'Persistent term')
  witness(trace([a], [offline], [{ ...a, votedFor: null }]), 'Persistent vote')
  witness(trace([a], [{ ...a, votedFor: 2 }]), 'Persistent vote')
  assert.deepEqual(audit(trace([a], [{ ...a, term: 4, votedFor: 2 }])), [])
})

test('a leader cannot drop entries while it continues to lead the same term', () => {
  const a = peer(0, { role: 'leader', log: [west] })
  const history = trace([a], [{ ...a, log: [] }])
  assert.equal(witness(history, 'Leader append-only').at, 100)
})

test('commit indices are bounded and cannot go backwards', () => {
  const committed = peer(0, { log: [west], commit: 1, kv: { zone: 'west' } })
  for (const commit of [-1, 0.5, 2]) witness(trace([{ ...committed, commit }]), 'Commit index')
  witness(trace([committed], [{ ...committed, commit: 0, kv: {} }]), 'Commit index')
})

test('log terms are ordered and bounded by the current term', () => {
  for (const log of [[east, west], [noop], [{ ...west, term: 0 }]]) {
    witness(trace([peer(0, { term: 2, log })]), 'Log order')
  }
})

test('log matching includes content, request identity and the full preceding prefix', () => {
  const a = peer(0, { term: 3, log: [west, noop] })
  for (const entry of [east, { ...west, request: 4 }, { ...west, value: 'other' }]) {
    const b = peer(1, { term: 3, log: [entry, noop] })
    assert.deepEqual(witness(trace([a, b]), 'Log matching').nodes, [0, 1])
  }
  // Replacing an uncommitted suffix after another term begins is legal.
  assert.deepEqual(audit(trace([peer(0, { log: [west] })], [peer(0, { log: [east], term: 2 })])), [])
})

test('committed history detects conflicting commands even when both machines end with identical values', () => {
  const a = peer(0, { log: [west], commit: 1, kv: { zone: 'west' } })
  const b = peer(1, { term: 2, log: [{ ...east, value: 'west' }], commit: 1, kv: { zone: 'west' } })
  const item = witness(trace([a, peer(1)], [{ ...a, up: false }, b]), 'Committed prefix')
  assert.equal(item.at, 100)
  assert.deepEqual(item.nodes, [0, 1])
})

test('leader completeness compares terms even if the lower-term commit is observed later', () => {
  const a = peer(0, { log: [west], commit: 1, kv: { zone: 'west' } })
  const b = peer(1, { term: 2, role: 'leader' })
  for (const history of [
    trace([a, peer(1)], [a, b]),
    trace([peer(0), b], [a, b]),
  ]) {
    assert.equal(witness(history, 'Leader completeness').at, 100)
  }
})

test('an older entry committed indirectly in term three need not have appeared on a term-two leader', () => {
  const earlier = peer(1, { term: 2, role: 'leader' })
  const a = peer(0, { role: 'leader', term: 3, log: [west, noop], commit: 2, kv: { zone: 'west' } })
  const c = peer(2, { term: 3, log: a.log })
  assert.deepEqual(audit(trace([peer(0), earlier, peer(2)], [a, earlier, c])), [])
})

test('applied state replays overwrites, skips no-ops and ignores uncommitted suffixes', () => {
  const uncommitted = { ...east, request: 3, value: 'north', term: 3 }
  const a = peer(0, { term: 3, log: [west, east, noop, uncommitted], commit: 3, kv: { zone: 'east' } })
  const b = { ...a, id: 1 }
  assert.deepEqual(audit(trace([a, b, peer(2)])), [])
  const corrupt: Peer['kv'][] = [{}, { zone: 'north' }, { zone: 'west' }, { zone: 'east', extra: '' }]
  for (const kv of corrupt) {
    witness(trace([{ ...a, kv }, b]), 'Applied state')
  }
})

test('audit detects a real conflicting history without relying on simulator reports', () => {
  const scenario = scenarios.find(item => item.mode === 'unsafe')!
  const bad = simulate(scenario)
  const item = witness({ ...bad, events: [], packets: [] }, 'Committed prefix')
  assert.equal(item.nodes.length, 2)
  const safe = simulate({ ...scenario, mode: 'raft' })
  assert.deepEqual(audit({ ...safe, events: bad.events }), [])
})

const stress = fileURLToPath(new URL('../scripts/stress.ts', import.meta.url))

test('stress export is deterministic, validated and replayable at the seed boundary', () => {
  const args = [stress, '--scenario', '2147483647']
  const exportJSON = () => execFileSync(process.execPath, args, { encoding: 'utf8' })
  const json = exportJSON()
  assert.equal(exportJSON(), json)
  const scenario = validateScenario(JSON.parse(json))
  assert.equal(scenario.seed, 2147483647)
  assert.deepEqual(audit(simulate(scenario)), [])
})

test('stress runner rejects invalid ranges and missing export seeds', () => {
  for (const args of [['0'], ['2', '2147483647'], ['--scenario']]) {
    const result = spawnSync(process.execPath, [stress, ...args], { encoding: 'utf8' })
    assert.equal(result.status, 2)
    assert.match(result.stderr, /Usage/)
  }
})
