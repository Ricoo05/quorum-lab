import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Trash2, X } from 'lucide-react'
import type { Action, Frame, Scenario, Trace } from '../model.ts'
import { frameAt } from '../lab/report.ts'
import { actionName, letter, seconds } from './format.ts'

export function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={ref}
      onCancel={close}
      aria-label={title}
      onClick={(e) => {
        if (e.target === ref.current) close()
      }}
    >
      <div className="dialog-body">
        <div className="row dialog-title">
          <h2>{title}</h2>
          <button className="icon" aria-label="Close dialog" onClick={close}>
            <X size={19} />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}

interface EditorProps {
  scenario: Scenario
  trace: Trace
  frame: Frame
  time: number
  write: boolean
  target?: number
  apply: (action: Action) => void
}

export function Editor({ scenario, trace, frame, time, write, target, apply }: EditorProps) {
  const [kind, setKind] = useState<Action['type']>(
    write ? 'write' : frame.group.length ? 'heal' : 'partition',
  )
  const [group, setGroup] = useState([frame.peers.find((p) => p.up && p.role === 'leader')?.id ?? 0])
  const [latency, setLatency] = useState(frame.latency)
  const [loss, setLoss] = useState(frame.loss)
  const [at, setAt] = useState(time)
  const [selected, setSelected] = useState(target ?? -1)
  const [key, setKey] = useState('region')
  const [value, setValue] = useState('east')
  const peers = frameAt(trace, at).peers
  const viable = peers.filter((p) => p.up === (kind === 'crash'))
  const chosen = viable.find((p) => p.id === selected) ?? viable[0]
  function submit() {
    if (kind === 'write')
      return apply({ at, type: kind, key, value, ...(selected >= 0 && { target: selected }) })
    if (kind === 'network') return apply({ at, type: kind, latency, loss })
    if (kind === 'partition') return apply({ at, type: kind, group })
    if (kind === 'heal') return apply({ at, type: kind })
    if (chosen) apply({ at, type: kind, node: chosen.id })
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        submit()
      }}
    >
      {!write && (
        <div className="segments">
          {(['partition', 'crash', 'restart', 'network', 'heal'] as const).map((k) => (
            <button type="button" key={k} aria-pressed={k === kind} onClick={() => setKind(k)}>
              {k}
            </button>
          ))}
        </div>
      )}
      {kind === 'write' && (
        <>
          <div className="pair">
            <label>
              Key
              <input required maxLength={24} value={key} onChange={(e) => setKey(e.target.value)} />
            </label>
            <label>
              Value
              <input required maxLength={40} value={value} onChange={(e) => setValue(e.target.value)} />
            </label>
          </div>
          <label>
            Send to
            <select value={selected} onChange={(e) => setSelected(Number(e.target.value))}>
              <option value="-1">Highest-term live leader</option>
              {peers.map((p) => (
                <option key={p.id} value={p.id}>
                  Node {letter(p.id)}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {kind === 'network' && (
        <div className="pair">
          <label>
            Latency (ms)
            <input
              type="number"
              min={1}
              max={500}
              required
              value={latency}
              onChange={(e) => setLatency(Number(e.target.value))}
            />
          </label>
          <label>
            Packet loss (%)
            <input
              type="number"
              min={0}
              max={100}
              required
              value={loss}
              onChange={(e) => setLoss(Number(e.target.value))}
            />
          </label>
        </div>
      )}
      {kind === 'partition' && (
        <>
          <p>Select the nodes to isolate together. They will lose contact with the rest of the cluster.</p>
          <div className="segments">
            {peers.map((p) => (
              <button
                type="button"
                key={p.id}
                aria-pressed={group.includes(p.id)}
                onClick={() =>
                  setGroup(group.includes(p.id) ? group.filter((n) => n !== p.id) : [...group, p.id])
                }
              >
                {letter(p.id)}
              </button>
            ))}
          </div>
        </>
      )}
      {kind === 'heal' && (
        <p>
          Restore communication between groups. Offline nodes stay offline and network settings stay the same.
        </p>
      )}
      {(kind === 'crash' || kind === 'restart') && (
        <label>
          Node
          {chosen ? (
            <select value={chosen.id} onChange={(e) => setSelected(Number(e.target.value))}>
              {viable.map((p) => (
                <option value={p.id} key={p.id}>
                  Node {letter(p.id)}
                </option>
              ))}
            </select>
          ) : (
            <p>No nodes are available to {kind} at the selected time.</p>
          )}
        </label>
      )}
      <label>
        Time (ms)
        <input
          type="number"
          min={0}
          max={scenario.duration}
          required
          value={at}
          onChange={(e) => setAt(Number(e.target.value))}
        />
      </label>
      <p>
        The simulator will replay the schedule from the start and pause at this event. Later actions stay in
        place.
      </p>
      <div className="actions">
        <button className="btn primary" disabled={(kind === 'crash' || kind === 'restart') && !chosen}>
          {write ? 'Submit write' : 'Apply ' + kind}
        </button>
      </div>
    </form>
  )
}

export function Configure({ scenario, save }: { scenario: Scenario; save: (s: Scenario) => void }) {
  const [s, set] = useState(scenario)
  const [blank, setBlank] = useState(false)
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        save(blank ? { ...s, actions: [] } : s)
      }}
    >
      <label>
        Scenario name
        <input value={s.name} required maxLength={80} onChange={(e) => set({ ...s, name: e.target.value })} />
      </label>
      <div className="pair">
        <label>
          Nodes
          <select
            value={s.size}
            onChange={(e) => set({ ...s, size: Number(e.target.value) as Scenario['size'] })}
          >
            {[3, 5, 7].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
        <label>
          Quorum rule
          <select value={s.mode} onChange={(e) => set({ ...s, mode: e.target.value as Scenario['mode'] })}>
            <option value="raft">Raft majority</option>
            <option value="unsafe">Unsafe minority</option>
          </select>
        </label>
        <label>
          Seed
          <input
            required
            type="number"
            min={1}
            max={2147483647}
            value={s.seed}
            onChange={(e) => set({ ...s, seed: Number(e.target.value) })}
          />
        </label>
        <label>
          Duration (ms)
          <input
            required
            type="number"
            min={1000}
            max={30000}
            value={s.duration}
            onChange={(e) => set({ ...s, duration: Number(e.target.value) })}
          />
        </label>
        <label>
          Log compaction
          <select
            value={s.compactAfter ?? 0}
            onChange={(e) => {
              const { compactAfter: _, keepEntries, ...rest } = s
              const n = Number(e.target.value)
              set(n ? { ...rest, compactAfter: n, keepEntries: keepEntries ?? 2 } : rest)
            }}
          >
            <option value={0}>Off, keep whole logs</option>
            {[...new Set([2, 4, 8, 16, ...(s.compactAfter ? [s.compactAfter] : [])])]
              .sort((a, b) => a - b)
              .map((n) => (
                <option key={n} value={n}>
                  Every {n} committed entries
                </option>
              ))}
          </select>
        </label>
        {s.compactAfter && (
          <label>
            Recent entries to keep
            <input
              required
              type="number"
              min={0}
              max={100}
              value={s.keepEntries ?? 0}
              onChange={(e) => set({ ...s, keepEntries: Number(e.target.value) })}
            />
          </label>
        )}
      </div>
      <label className="check">
        <input type="checkbox" checked={blank} onChange={(e) => setBlank(e.target.checked)} />
        Start with an empty schedule
      </label>
      {!blank && (
        <div className="list">
          {s.actions.map((a, i) => (
            <div className="list-row" key={i}>
              <time>{seconds(a.at)}</time>
              <span>{actionName(a)}</span>
              <button
                type="button"
                className="icon"
                aria-label={'Remove ' + actionName(a)}
                onClick={() => set({ ...s, actions: s.actions.filter((_, j) => i !== j) })}
              >
                <Trash2 size={15} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="actions">
        <button className="btn primary">Apply settings</button>
      </div>
    </form>
  )
}

export function Guide() {
  return (
    <div className="guide">
      <p>
        Each server keeps its own log. A leader proposes a write, copies it to other nodes and waits for a
        majority before committing it. A term is an election round.
      </p>
      <h3>Try a split</h3>
      <p>
        Choose <b>Leader isolation</b> and press Play. At 3 seconds, A and B lose contact with C, D and E.
        Pause near 5 seconds and inspect A and D. Both claim leadership in different terms. Only D can reach
        three nodes.
      </p>
      <p>
        At 7.6 seconds the link returns. Watch what happens to A’s uncommitted write. Click a node to see its
        local log or send a write directly to it. Click the network delay under the diagram to inspect
        individual packets.
      </p>
      <h3>Break the quorum rule</h3>
      <p>
        Fault finder searches for two different values committed at the same index under a smaller quorum.
        Compare replays the same inputs under both rules.
      </p>
      <h3>Compact the log</h3>
      <p>
        <b>Snapshot catch-up</b> turns on log compaction. Servers replace old committed entries with a
        snapshot but keep the last few. E crashes, misses entries the others discard, and receives the
        snapshot when it returns. A server that is only slightly behind just gets the entries.
      </p>
      <h3>Control time</h3>
      <p>
        Space plays or pauses. Left and right arrows jump between events. Timeline diamonds mark scheduled
        actions. Blue marks a write, red a fault, green a recovery. Change the seed or remove actions in
        Settings.
      </p>
      <p>
        Share copies a link to the exact moment on screen, including your edits. Export saves the scenario as
        a file. Otherwise your changes live in this tab until you close or reload it.
      </p>
    </div>
  )
}
