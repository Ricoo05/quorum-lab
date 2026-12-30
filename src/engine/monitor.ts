import { baseOf, entryAt } from '../log.ts'
import type { Entry, LabEvent, Peer } from '../model.ts'

export function label(id: number) {
  return String.fromCharCode(65 + id)
}

function describe(entry: Entry) {
  return entry.request ? `${entry.key}=${entry.value}` : `no-op (term ${entry.term})`
}

// Request IDs are unique within a run. No-ops all have ID zero.
export function sameEntry(a: Entry | undefined, b: Entry) {
  return a?.term === b.term && a.request === b.request
}

// Historical witnesses survive crashes and role changes. They are never
// consulted by the protocol when taking a vote or computing a commit index.
export class Monitor {
  private leaders = new Map<number, number>()
  private applied = new Map<number, { node: number; term: number; entry: Entry }>()
  private announced = new Set<number>()
  private seen = new Set<string>()
  private events: LabEvent[]

  constructor(events: LabEvent[]) {
    this.events = events
  }

  private report(id: string, at: number, p: Peer, detail: string, index?: number, request?: number) {
    if (this.seen.has(id)) return
    this.seen.add(id)
    this.events.push({ at, kind: 'violation', node: p.id, term: p.term, detail, index, request })
  }

  elected(at: number, p: Peer) {
    const other = this.leaders.get(p.term)
    if (other !== undefined && other !== p.id) {
      this.report(`election-${p.term}`, at, p,
        `${label(other)} and ${label(p.id)} both won term ${p.term}`)
    } else {
      this.leaders.set(p.term, p.id)
    }
    for (const [index, { entry, node, term }] of this.applied) {
      // An inherited entry may have been written long before a new leader
      // committed it. Check completeness against the *commit* term.
      // Entries inside a snapshot are gone. The auditor checks its contents.
      if (index > baseOf(p) && term < p.term && !sameEntry(entryAt(p, index), entry)) {
        this.report(`missing-${p.term}-${p.id}`, at, p,
          `${label(p.id)} won without ${label(node)}’s committed entry #${index}`, index, entry.request)
        break
      }
    }
  }

  committed(at: number, p: Peer, index: number, entry: Entry) {
    const prior = this.applied.get(index)
    if (!prior) {
      this.applied.set(index, { node: p.id, term: p.term, entry })
    } else if (!sameEntry(prior.entry, entry)) {
      this.report(`conflict-${index}`, at, p,
        `Conflicting commits at #${index} · ${label(prior.node)} ${describe(prior.entry)} vs ${label(p.id)} ${describe(entry)}`,
        index, entry.request)
    }
    // The replacement leader can learn an existing commit via its own no-op.
    // Emit just one notification for the original client operation.
    if (p.role === 'leader' && entry.request && !this.announced.has(entry.request)) {
      this.announced.add(entry.request)
      this.events.push({
        at, kind: 'commit', node: p.id, term: p.term, index, request: entry.request,
        detail: `${label(p.id)} committed ${describe(entry)}`,
      })
    }
  }

  rollback(at: number, p: Peer, index: number) {
    this.report(`overwrite-${index}-${p.id}`, at, p,
      `${label(p.id)} refused to overwrite committed entry #${index}`, index, entryAt(p, index)?.request)
  }
}
