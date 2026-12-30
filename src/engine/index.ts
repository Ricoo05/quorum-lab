import type { Action, Frame, LabEvent, Scenario, Trace } from '../model.ts'
import { label, Monitor } from './monitor.ts'
import { Network } from './network.ts'
import { type Cluster, Replica } from './replica.ts'

function act(cluster: Cluster, action: Action, request: number) {
  const { now: at, replicas, network, events } = cluster
  switch (action.type) {
    case 'write': {
      // The optional router picks the highest-term live leader. Explicitly
      // targeting an old leader lets clients observe the minority side too.
      const target = action.target === undefined
        ? replicas.filter(r => r.state.up && r.state.role === 'leader')
          .sort((a, b) => b.state.term - a.state.term)[0]
        : replicas[action.target]
      if (target) target.write(action.key, action.value, request)
      else events.push({ at, kind: 'reject', detail: `No leader for ${action.key}`, request })
      break
    }
    case 'crash':
    case 'restart':
      replicas[action.node].setOnline(action.type === 'restart')
      break
    case 'network':
      network.latency = action.latency
      network.loss = action.loss
      events.push({
        at, kind: action.loss === 0 && action.latency === 35 ? 'recover' : 'fault',
        detail: `Network set to ${action.latency} ms · ${action.loss}% loss`,
      })
      break
    case 'partition':
      network.partition(action.group, at)
      events.push({ at, kind: 'fault', detail: `Isolated ${action.group.map(label).join(', ')} from the cluster` })
      break
    case 'heal':
      network.partition([], at)
      events.push({ at, kind: 'recover', detail: 'Partition healed' })
      break
  }
}

function capture({ now: at, network, replicas }: Cluster, frames: Frame[]) {
  const prior = frames.at(-1)
  const { group, latency, loss } = network
  if (prior && group === prior.group && latency === prior.latency && loss === prior.loss &&
      replicas.every((r, i) => r.state === prior.peers[i])) return
  frames.push({ at, group, latency, loss, peers: replicas.map(r => r.state) })
}

/**
 * Discrete event simulation for a validated scenario. At each timestamp,
 * client and fault actions run in input order, then packets in send order,
 * then expired timers in server ID order. A timely append beats a timeout.
 * Snapshots that finish writing at this instant replace their entries last.
 */
export function simulate(scenario: Scenario): Trace {
  const { size, seed, duration, mode, compactAfter = Infinity, keepEntries = 0 } = scenario
  const quorum = Math.floor(size / 2) + (mode === 'raft' ? 1 : 0)
  const network = new Network(seed)
  const events: LabEvent[] = []
  const frames: Frame[] = []
  const cluster: Cluster = { now: 0, network, quorum, compactAfter, keepEntries, events, monitor: new Monitor(events), replicas: [] }
  const replicas = Array.from({ length: size }, (_, i) => new Replica(cluster, i, seed))
  cluster.replicas = replicas
  const actions = scenario.actions.map((action, i) => ({ action, request: i + 1 }))
    .sort((a, b) => a.action.at - b.action.at)
  let cursor = 0
  while (cluster.now <= duration) {
    while (actions[cursor]?.action.at === cluster.now) {
      const { action, request } = actions[cursor++]
      act(cluster, action, request)
    }
    network.deliver(cluster.now, (packet, rpc) => replicas[packet.to].receive(packet, rpc))
    for (const replica of replicas) {
      if (replica.deadline === cluster.now) replica.timeout()
    }
    for (const replica of replicas) {
      if (replica.snapshotAt === cluster.now) replica.compact()
    }
    capture(cluster, frames)
    cluster.now = Math.min(
      actions[cursor]?.action.at ?? Infinity,
      network.nextDelivery,
      ...replicas.map(r => r.deadline),
      ...replicas.map(r => r.snapshotAt),
    )
  }
  return { frames, packets: network.packets, events, quorum }
}
