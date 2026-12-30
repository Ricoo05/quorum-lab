import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { simulate } from '../src/engine/index.ts'
import { explore } from '../src/lab/explore.ts'
import { analyze, conflict, frameAt } from '../src/lab/report.ts'
import { scenarios } from '../src/lab/scenarios.ts'
import type { Scenario } from '../src/model.ts'
import { validateScenario } from '../src/validate.ts'

const [isolation, crash, loss, storm, unsafe] = scenarios
const run = (s: Scenario) => analyze(s, simulate(s))
const cli = (...args: string[]) => spawnSync(process.execPath, ['scripts/cli.ts', ...args], {
  cwd: new URL('../', import.meta.url), encoding: 'utf8',
})

test('the browser catalog loads each example by its CLI identifier', () => {
  for (const scenario of scenarios) {
    const id = scenario.name.toLowerCase().replaceAll(' ', '-')
    const source = readFileSync(new URL('../examples/' + id + '.json', import.meta.url), 'utf8')
    assert.deepEqual(validateScenario(JSON.parse(source)), scenario)
  }
})

test('time travel finds the last snapshot at or before the cursor', () => {
  const trace = simulate(isolation)
  assert.equal(frameAt(trace, 0), trace.frames[0])
  for (const [i, frame] of trace.frames.entries()) {
    assert.equal(frameAt(trace, frame.at), frame)
    if (i) assert.equal(frameAt(trace, frame.at - 1), trace.frames[i - 1])
  }
  assert.equal(frameAt(trace, isolation.duration), trace.frames.at(-1))
})

test('leader isolation shows a discarded request, distinct from rejection or commitment', () => {
  const trace = simulate(isolation)
  const report = analyze(isolation, trace)
  assert.equal(report.passed, true)
  assert.equal(report.committed, 5)
  assert.equal(report.writes.find(w => w.value === 'south')?.status, 'uncommitted')
  assert.ok(trace.events.some(e => e.kind === 'repair' && e.node === 0))
  for (const node of frameAt(trace, isolation.duration).peers) {
    assert.equal(node.kv.region, 'north')
    assert.equal(node.kv.capacity, '96')
  }
  const restart = run(crash)
  assert.equal(restart.writes[1].status, 'rejected')
  assert.equal(restart.writes[2].status, 'committed')
})

test('write latency accounts for quorum loss and excludes rejected writes', () => {
  const report = run(loss)
  const slow = report.writes[1]
  assert.equal(slow.status, 'committed')
  assert.ok(slow.latency !== null && slow.at + slow.latency >= 5600)
  assert.equal(report.latencyMs.p95, slow.latency)
  assert.ok(report.latencyMs.p50! < slow.latency)
  assert.ok(run(storm).packetsDropped > 0)
  const empty = run({ ...storm, actions: [{ at: 0, type: 'write', key: 'k', value: 'v' }] })
  assert.deepEqual(empty.latencyMs, { p50: null, p95: null })
  assert.equal(empty.committed, 0)
})

test('conflict requires committed different client values at the same key and index', () => {
  const trace = simulate(unsafe)
  // This detector must work even with no protocol diagnostics.
  const clash = conflict({ ...trace, events: [] })
  assert.ok(clash)
  assert.deepEqual([clash.left.value, clash.right.value], ['west', 'east'])
  assert.equal(clash.left.index, clash.right.index)
  assert.notEqual(clash.left.node, clash.right.node)
  assert.equal(conflict({ ...trace, frames: trace.frames.filter(f => f.at < clash.right.at) }), null)
  for (const change of [{ value: 'west' }, { key: 'zone' }]) {
    const actions = unsafe.actions.map((action, i) =>
      i === 2 && action.type === 'write' ? { ...action, ...change } : action)
    const result = run({ ...unsafe, actions })
    assert.equal(result.conflict, null)
    assert.equal(result.passed, false) // Election safety is still violated.
  }
  assert.equal(run({ ...unsafe, mode: 'raft' }).passed, true)
})

test('search is deterministic, replayable and irreducible by deletion of one action', () => {
  for (const seed of [1, 2, 3, 45, 111, 2147483647]) {
    const result = explore(seed, 20)
    assert.ok(result)
    assert.deepEqual(explore(seed, 20), result)
    const { scenario: s, attempts } = result
    assert.equal(explore(seed, attempts - 1), null)
    assert.deepEqual(validateScenario(s), s)
    assert.ok(run(s).conflict)
    assert.ok(run({ ...s, mode: 'raft' }).passed)
    for (let i = 0; i < s.actions.length; i++) {
      const candidate = { ...s, actions: s.actions.filter((_, j) => j !== i) }
      assert.equal(run(candidate).conflict, null)
    }
  }
})

test('search rejects unbounded inputs and honors zero budget', () => {
  assert.equal(explore(1, 0), null)
  for (const budget of [-1, 1.5, NaN, 1001]) assert.throws(() => explore(45, budget), RangeError)
  for (const seed of [0, 1.5, Infinity, 2147483648]) assert.throws(() => explore(seed, 1), RangeError)
})

test('CLI JSON compares a checked-in file, exports a replayable search, and overrides mode', () => {
  const compared = cli('compare', 'examples/conflicting-commits.json', '--json')
  assert.equal(compared.status, 0, compared.stderr)
  const { raft, unsafe: broken } = JSON.parse(compared.stdout)
  assert.equal(raft.passed, true)
  assert.equal(broken.passed, false)
  assert.deepEqual(JSON.parse(cli('replay', 'conflicting-commits', '--mode', 'raft', '--json').stdout), raft)
  assert.ok(run(validateScenario(JSON.parse(cli('search', '--json').stdout))).conflict)
})

test('CLI distinguishes negative controls, failed verification, empty searches and usage errors', () => {
  assert.equal(cli('verify').status, 0)
  assert.equal(cli('verify', 'leader-isolation', 'conflicting-commits').status, 1)
  assert.equal(cli('search', '--budget', '0').status, 1)
  assert.equal(cli('replay', 'package.json').status, 2)
  assert.equal(cli('compare', 'missing').status, 2)
  assert.equal(cli('verify', '--mode', 'unsafe').status, 2)
})
