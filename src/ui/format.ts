import type { Action, EventKind, Peer } from '../model.ts'

export const letter = (id: number) => String.fromCharCode(65 + id)
export const seconds = (ms: number) => (ms / 1000).toFixed(3) + 's'
export const role = (p: Peer) => (p.up ? p.role : 'offline')
export const roles = { leader: 'Leader', follower: 'Follower', candidate: 'Candidate', offline: 'Offline' }
export const colors = { leader: 'orange', follower: 'blue', candidate: 'violet', offline: 'gray' }
export const titles: Record<EventKind, string> = {
  election: 'Election started',
  leader: 'Leader elected',
  stepdown: 'Leader stepped down',
  write: 'Write proposed',
  reject: 'Write rejected',
  commit: 'Write committed',
  repair: 'Log repaired',
  fault: 'Fault injected',
  recover: 'Recovery',
  compact: 'Log compacted',
  install: 'Snapshot installed',
  violation: 'Safety violation',
}
export const actionName = (a: Action) => {
  switch (a.type) {
    case 'crash':
      return 'Crash ' + letter(a.node)
    case 'restart':
      return 'Restart ' + letter(a.node)
    case 'network':
      return 'Network · ' + a.latency + ' ms · ' + a.loss + '% loss'
    case 'heal':
      return 'Heal partition'
    case 'partition':
      return 'Isolate ' + a.group.map(letter).join(', ')
    case 'write':
      return (
        (a.target === undefined ? 'Write' : 'Write to ' + letter(a.target)) + ' · ' + a.key + '=' + a.value
      )
  }
}

export function save(data: unknown, name: string) {
  const link = document.createElement('a')
  link.download = name + '.json'
  link.href = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' }),
  )
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 5000)
}
