import { test } from 'node:test'
import assert from 'node:assert/strict'
import { validateScenario } from '../src/validate.ts'
import { scenarios } from '../src/lab/scenarios.ts'

test('validation preserves built-in programs and does not share references', () => {
  for (const s of scenarios) {
    const copy = validateScenario(JSON.parse(JSON.stringify(s)))
    assert.deepEqual(copy, s)
    assert.notEqual(copy.actions[0], s.actions[0])
  }
})

test('invalid program metadata fails before simulation', () => {
  for (const v of [null, [], 'file', { version: 0 }, { size: 4 }, { mode: 'Raft' }, { duration: 999 },
    { seed: 0 }, { seed: 2 ** 31 }, { name: '  ' }, { duration: Infinity }, { duration: 30001 },
    { size: '3' }, { actions: new Array(101).fill({ at: 0, type: 'heal' }) }, { actions: null }, { extra: 1 }]) {
    assert.throws(() => validateScenario(v && typeof v === 'object' && !Array.isArray(v) ? { ...scenarios[0], ...v } : v))
  }
})

test('invalid times, groups, writes and network conditions are rejected', () => {
  const verify = (actions: unknown[]) => validateScenario({ ...scenarios[0], actions })
  for (const group of [[], [1, 1], [1, -1], [4, 5], [0,1,2,3,4]]) {
    assert.throws(() => verify([{ at: 0, type: 'partition', group }]))
  }
  const write = { type: 'write', key: 'a', value: 'test', at: 5 }
  for (const patch of [{ key: '__proto__' }, { value: '' }, { value: 'x'.repeat(41) }, { target: 5 },
    { type: 'unknown' }, { at: 13000 }, { at: -1 }, { at: 1.5 }, { type: 'heal' }]) {
    assert.throws(() => verify([{ ...write, ...patch }]))
  }
  assert.throws(() => verify([write, { ...write, at: 4 }]))
  assert.throws(() => verify([{ type: 'network', latency: 20, loss: 101, at: 1 }]))
  assert.throws(() => verify([{ type: 'network', latency: 0, loss: 10, at: 1 }]))
  assert.equal(verify([write, { ...write, value: 'two' }]).actions.length, 2)
})
