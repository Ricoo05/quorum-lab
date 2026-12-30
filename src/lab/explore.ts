import { simulate } from '../engine/index.ts'
import { randomStream } from '../engine/random.ts'
import type { Action, Scenario } from '../model.ts'
import { analyze, conflict, frameAt } from './report.ts'

export interface Witness {
  scenario: Scenario
  attempts: number
}

/** Try a seeded cut. Probe the cluster before routing either client request.
 * Leaders are discovered from the protocol, never assigned by the search. */
function propose(random: () => number): Scenario | null {
  const int = (n: number) => Math.floor(random() * n)
  const size = int(2) ? 5 : 7
  const available = Array.from({ length: size }, (_, i) => i)
  const group = Array.from({ length: Math.floor(size / 2) }, () =>
    available.splice(int(available.length), 1)[0])
  const actions: Action[] = [
    { at: 0, type: 'network', latency: 15 + int(50), loss: int(12) },
    { at: int(251), type: 'partition', group },
  ]
  if (int(2)) actions.push({ at: 260, type: 'crash', node: available[int(available.length)] })

  const first = 1400 + int(600)
  const second = first + 300 + int(400)
  const scenario: Scenario = {
    version: 1, name: 'Conflicting writes', seed: 1 + int(2147483647), mode: 'unsafe',
    size, duration: second + 1500, actions,
  }

  const probe = simulate({ ...scenario, duration: first })
  const leaders = frameAt(probe, first).peers.filter(peer => peer.up && peer.role === 'leader')
  const left = leaders.find(peer => group.includes(peer.id))
  const right = leaders.find(peer => !group.includes(peer.id))
  if (!left || !right || left.log.length !== right.log.length) return null

  return { ...scenario, actions: [
    ...actions,
    { at: first, type: 'write', target: left.id, key: 'region', value: 'west' },
    { at: second, type: 'write', target: right.id, key: 'region', value: 'east' },
  ] }
}

// Require different client values at one log index and a clean Raft replay.
function witnesses(scenario: Scenario): boolean {
  if (!conflict(simulate(scenario))) return false
  const control: Scenario = { ...scenario, mode: 'raft' }
  return analyze(control, simulate(control)).passed
}

// Removing one action can make another redundant. Restart after each deletion
// until no single action can be dropped. A shorter schedule may exist.
function reduce(scenario: Scenario): Scenario {
  for (let i = 0; i < scenario.actions.length;) {
    // The two different client values are both necessary by construction.
    if (scenario.actions[i].type === 'write') {
      i++
      continue
    }
    const candidate = { ...scenario, actions: scenario.actions.filter((_, j) => j !== i) }
    if (witnesses(candidate)) {
      scenario = candidate
      i = 0
    } else i++
  }
  return scenario
}

/** Budget counts proposed schedules, excluding probes, control runs and reduction. */
export function explore(seed: number, budget: number): Witness | null {
  if (!Number.isInteger(seed) || seed < 1 || seed > 2147483647) {
    throw new RangeError('Search seed must be an integer from 1 to 2147483647')
  }
  if (!Number.isInteger(budget) || budget < 0 || budget > 1000) {
    throw new RangeError('Budget must be an integer from 0 to 1000')
  }
  const random = randomStream(seed, 31)
  for (let attempts = 1; attempts <= budget; attempts++) {
    const scenario = propose(random)
    if (scenario && witnesses(scenario)) return { scenario: reduce(scenario), attempts }
  }
  return null
}
