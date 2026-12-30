import type { Action, Scenario } from './model.ts'

function record(v: unknown, label: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw Error(label + ' must be an object.')
  return v as Record<string, unknown>
}

function exact(v: Record<string, unknown>, allowed: string[], label: string) {
  for (const key of Object.keys(v)) {
    if (!allowed.includes(key)) throw Error(label + ' has an unknown field “' + key.slice(0, 32) + '”.')
  }
}

function int(v: unknown, min: number, max: number, label: string) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max)
    throw Error(label + ' must be a whole number from ' + min + ' to ' + max + '.')
  return v
}

function string(v: unknown, max: number, label: string) {
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[\x00-\x1f\x7f]/u.test(v))
    throw Error(label + ' must have 1–' + max + ' printable characters.')
  return v
}

/** Parse into fresh objects. Bound both the simulation and the rendered data. */
export function validateScenario(input: unknown): Scenario {
  const doc = record(input, 'Scenario')
  exact(doc, ['version', 'mode', 'name', 'duration', 'actions', 'size', 'seed', 'compactAfter', 'keepEntries'], 'Scenario')
  if (doc.version !== 1) throw Error('Expected a version 1 scenario.')
  const { size, mode } = doc
  if (size !== 3 && size !== 5 && size !== 7) throw Error('Choose a cluster of 3, 5 or 7 nodes.')
  if (mode !== 'raft' && mode !== 'unsafe') throw Error('Choose raft or unsafe mode.')
  const duration = int(doc.duration, 1000, 30000, 'Duration in ms')
  const seed = int(doc.seed, 1, 2147483647, 'Seed')
  const name = string(doc.name, 80, 'Scenario name')
  const compactAfter = doc.compactAfter === undefined
    ? {} : { compactAfter: int(doc.compactAfter, 1, 100, 'Compaction threshold') }
  const keepEntries = doc.keepEntries === undefined
    ? {} : { keepEntries: int(doc.keepEntries, 0, 100, 'Entries to keep') }
  if (doc.keepEntries !== undefined && doc.compactAfter === undefined) {
    throw Error('Entries to keep needs a compaction threshold.')
  }
  if (!Array.isArray(doc.actions) || doc.actions.length > 100) throw Error('Expected a list of up to 100 actions.')
  let prev = 0
  const actions = Array.from(doc.actions, (item, i): Action => {
    const label = 'Action ' + (i + 1)
    const act = record(item, label)
    const { type } = act
    const at = int(act.at, 0, duration, label + ' time')
    if (at < prev) throw Error('List actions in chronological order.')
    prev = at
    const fields = (...keys: string[]) => exact(act, ['at', 'type', ...keys], label)
    const node = (id: unknown) => int(id, 0, size - 1, label + ' node')
    switch (type) {
      case 'write': {
        fields('key', 'value', 'target')
        const key = string(act.key, 24, label + ' key')
        const value = string(act.value, 40, label + ' value')
        if (!/^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(key)) throw Error(label + ' key must start with a letter and use only A–Z, a–z, 0–9, dot, underscore or hyphen.')
        return act.target === undefined ? { at, type, key, value } : { at, type, key, value, target: node(act.target) }
      }
      case 'network':
        fields('latency', 'loss')
        return { at, type, latency: int(act.latency, 1, 500, label + ' latency'), loss: int(act.loss, 0, 100, label + ' loss') }
      case 'heal':
        fields()
        return { at, type }
      case 'partition': {
        fields('group')
        if (!Array.isArray(act.group) || !act.group.length || act.group.length >= size)
          throw Error(label + ' must put at least one node on each side of the partition.')
        const group = Array.from(act.group, node)
        if (new Set(group).size !== group.length) throw Error(label + ' contains duplicate nodes.')
        return { at, type, group }
      }
      case 'crash':
      case 'restart':
        fields('node')
        return { at, type, node: node(act.node) }
      default:
        throw Error(label + ' has an unknown type.')
    }
  })
  return { version: 1, name, seed, size, mode, duration, ...compactAfter, ...keepEntries, actions }
}
