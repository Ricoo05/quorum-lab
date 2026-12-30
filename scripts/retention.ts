import { simulate } from '../src/engine/index.ts'
import type { Action } from '../src/model.ts'

// How many whole snapshots does a cluster send when nobody crashes or is cut
// off? Each one goes to a server that was only briefly behind.
const runs = 500
console.log(`Snapshots sent per run · 5 servers · 60 writes · compact after 4 · ${runs} seeds`)
for (const loss of [0, 5]) {
  for (const keepEntries of [0, 1, 2, 4]) {
    let sent = 0
    for (let seed = 1; seed <= runs; seed++) {
      const actions: Action[] = [{ at: 0, type: 'network', latency: 35, loss }]
      for (let i = 0; i < 60; i++) {
        actions.push({ at: 1500 + i * 150, type: 'write', key: 'k' + i % 4, value: String(i) })
      }
      const { packets } = simulate({
        version: 1, name: 'Retention', seed, size: 5, mode: 'raft', duration: 12000,
        compactAfter: 4, keepEntries, actions,
      })
      sent += packets.filter(p => p.kind === 'snapshot').length
    }
    console.log(`  ${loss}% loss, keep ${keepEntries}: ${(sent / runs).toFixed(2)}`)
  }
}
