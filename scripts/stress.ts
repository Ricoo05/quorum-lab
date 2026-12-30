import { audit } from '../src/audit.ts'
import { simulate } from '../src/engine/index.ts'
import type { Action, Scenario } from '../src/model.ts'
import { validateScenario } from '../src/validate.ts'

// The generator has its own random stream. Changes to the simulator's packet
// schedule must never change which actions a failing seed produces.
function generate(seed: number): Scenario {
  // Spread neighboring seeds before drawing a workload length.
  let state = Math.imul(seed, 0x9e3779b9) >>> 0
  function pick(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state / 0x100000000 * n)
  }

  const size = ([3, 5, 7] as const)[(seed - 1) % 3]
  const ids = Array.from({ length: size }, (_, id) => id)
  const down = new Set<number>()
  const actions: Action[] = [{ at: 800, type: 'write', key: 'start', value: '1' }]
  let at = 1100
  const count = 33 + pick(44)
  for (let i = 0; i < count; i++) {
    // Include simultaneous actions and short bursts between heartbeats.
    if (pick(8) !== 0) at += 1 + pick(300)
    const choice = pick(100)
    if (choice < 40) {
      const target = pick(3) === 0 ? { target: pick(size) } : {}
      actions.push({ at, type: 'write', key: 'k' + pick(4), value: String(i), ...target })
    } else if (choice < 58) {
      const node = pick(size)
      if (down.delete(node)) actions.push({ at, type: 'restart', node })
      else {
        down.add(node)
        actions.push({ at, type: 'crash', node })
      }
    } else if (choice < 74) {
      const mask = 1 + pick((1 << size) - 2)
      const group = ids.filter(id => mask & (1 << id))
      actions.push({ at, type: 'partition', group })
    } else if (choice < 82) {
      actions.push({ at, type: 'heal' })
    } else if (choice < 93) {
      actions.push({ at, type: 'network', latency: 1 + pick(500), loss: pick(101) })
    } else {
      actions.push({ at, type: 'network', latency: 35, loss: 0 })
    }
  }

  // Restore a quiet network so the auditor sees suffix repairs as well as faults.
  for (const node of down) actions.push({ at, type: 'restart', node })
  actions.push({ at, type: 'heal' }, { at, type: 'network', latency: 35, loss: 0 })
  actions.push({ at: at + 4000, type: 'write', key: 'probe', value: String(seed) })
  return validateScenario({ version: 1, name: 'Stress ' + seed, size, seed, mode: 'raft', duration: at + 6000, actions })
}

// The same faults with every pairing of thresholds from 1 to 6 and 0 to 3 kept
// entries, so lagging servers often need entries the leader has discarded.
function compacting(seed: number): Scenario {
  return validateScenario({ ...generate(seed), name: `Stress ${seed} compacted`, compactAfter: 1 + seed % 6, keepEntries: Math.floor(seed / 6) % 4 })
}

function run(count: number, firstSeed: number, compact: boolean) {
  let installed = 0
  let frames = 0
  let packets = 0
  let recovered = 0
  for (let seed = firstSeed; seed < firstSeed + count; seed++) {
    const scenario = compact ? compacting(seed) : generate(seed)
    try {
      const trace = simulate(scenario)
      const findings = audit(trace)
      if (findings.length) throw new Error(JSON.stringify(findings, null, 2))
      frames += trace.frames.length
      packets += trace.packets.length
      installed += trace.events.filter(event => event.kind === 'install').length
      const final = trace.frames.at(-1)!
      if (final.peers.every(peer => peer.kv.probe === String(seed))) recovered++
    } catch (error) {
      console.error(`Reproduce with node scripts/stress.ts 1 ${seed}`)
      console.error(`Export with node scripts/stress.ts --scenario ${seed}${compact ? ' --compact' : ''} > failure.json`)
      throw error
    }
  }
  console.log(`${compact ? 'With compaction, no' : 'No'} safety findings in ${count} runs (seeds ${firstSeed}–${firstSeed + count - 1}).`)
  console.log(`Audited ${frames} frames across ${packets} packets. Final probe applied on every peer in ${recovered}/${count} runs.`)
  if (compact) console.log(`Installed ${installed} snapshots on servers that had fallen behind.`)
}

const compact = process.argv.at(-1) === '--compact'
const args = process.argv.slice(2, compact ? -1 : undefined)
const exportOnly = args[0] === '--scenario'
const count = exportOnly ? 1 : Number(args[0] ?? 100)
const firstSeed = Number(args[1] ?? 1)
if (args.length > 2 || (exportOnly && !args[1]) || (compact && !exportOnly) ||
    !Number.isInteger(count) || count < 1 || count > 100000 ||
    !Number.isInteger(firstSeed) || firstSeed < 1 || firstSeed + count - 1 > 2147483647) {
  console.error('Usage: node scripts/stress.ts [count] [firstSeed] | --scenario seed [--compact]')
  process.exitCode = 2
} else if (exportOnly) {
  console.log(JSON.stringify((compact ? compacting : generate)(firstSeed), null, 2))
} else {
  run(count, firstSeed, false)
  run(count, firstSeed, true)
}
