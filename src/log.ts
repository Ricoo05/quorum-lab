import type { Entry, Peer } from './model.ts'

// Log positions are one-based and never change. After compaction the array
// holds only the entries that follow the snapshot, so nothing outside this file
// and the auditor should index `log` with an absolute position.

/** Last position covered by the snapshot, or 0 when the log is whole. */
export const baseOf = (p: Peer) => p.snapshot?.index ?? 0

export const lastIndex = (p: Peer) => baseOf(p) + p.log.length

/** Undefined past the end and for entries that only survive inside a snapshot. */
export const entryAt = (p: Peer, index: number): Entry | undefined => p.log[index - baseOf(p) - 1]

/** The snapshot keeps the term of its last entry so the next append can still be checked. */
export function termAt(p: Peer, index: number): number | undefined {
  if (index === 0) return 0
  if (index === p.snapshot?.index) return p.snapshot.term
  return entryAt(p, index)?.term
}
