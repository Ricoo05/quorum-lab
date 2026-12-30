import { useEffect, useRef, useState } from 'react'
import {
  Activity,
  Archive,
  ArrowDown,
  ArrowDownToLine,
  Check,
  CircleCheck,
  CircleX,
  Crown,
  Database,
  FilePenLine,
  Filter,
  GitPullRequest,
  HardDriveDownload,
  Link,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Zap,
} from 'lucide-react'
import { baseOf, entryAt, lastIndex } from '../log.ts'
import type { EventKind, Frame, LabEvent, Peer } from '../model.ts'
import { colors, letter, roles, role, seconds, titles } from './format.ts'

const icons = {
  election: Radio,
  leader: Crown,
  stepdown: ArrowDown,
  write: FilePenLine,
  reject: CircleX,
  commit: CircleCheck,
  repair: GitPullRequest,
  fault: Zap,
  recover: Link,
  compact: Archive,
  install: HardDriveDownload,
  violation: ShieldAlert,
}
const tone = {
  election: 'violet',
  leader: 'orange',
  stepdown: 'gray',
  write: 'blue',
  reject: 'red',
  commit: 'green',
  repair: 'violet',
  fault: 'red',
  recover: 'green',
  compact: 'gray',
  install: 'violet',
  violation: 'red',
}
const groups: Record<string, EventKind[]> = {
  All: [],
  Elections: ['leader', 'election', 'stepdown'],
  Writes: ['write', 'commit', 'reject', 'repair'],
  Snapshots: ['compact', 'install'],
  Faults: ['fault', 'recover', 'violation'],
}

interface EventsProps {
  events: LabEvent[]
  time: number
  seek: (at: number) => void
}

export function Events({ events, time, seek }: EventsProps) {
  const [filter, setFilter] = useState('All')
  const feed = useRef<HTMLDivElement>(null)
  const shown = events
    .filter((e) => e.at <= time && (!groups[filter].length || groups[filter].includes(e.kind)))
    .reverse()
  const count = shown.length
  useEffect(() => {
    if (feed.current) feed.current.scrollTop = 0
  }, [count, filter])
  return (
    <section className="panel events">
      <div className="panel-head">
        <h2>
          <Activity />
          Event log<span className="count">{count}</span>
        </h2>
        <label className="select-filter">
          <Filter size={13} />
          {filter === 'All' ? 'All events' : filter}
          <select value={filter} aria-label="Filter events" onChange={(e) => setFilter(e.target.value)}>
            {Object.keys(groups).map((g) => (
              <option key={g} value={g}>
                {g === 'All' ? 'All events' : g}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="feed" ref={feed}>
        {!count && (
          <div className="empty">
            No {filter === 'All' ? 'events' : filter.toLowerCase()} yet. Advance the clock to see more.
          </div>
        )}
        {shown.map((e, i) => {
          const Icon = icons[e.kind]
          return (
            <button
              className="event"
              key={count - i}
              onClick={() => seek(e.at)}
              title={'Jump to ' + seconds(e.at)}
            >
              <span className={'token ' + tone[e.kind]}>
                <Icon size={15} strokeWidth={2.15} />
              </span>
              <span>
                <strong>{titles[e.kind]}</strong>
                <span className="event-text">{e.detail}</span>
              </span>
              <time>{seconds(e.at)}</time>
            </button>
          )
        })}
      </div>
    </section>
  )
}

export function NodeName({ peer }: { peer: Peer }) {
  return (
    <span className={'node-name ' + colors[role(peer)]}>
      <b>{letter(peer.id)}</b>
      {roles[role(peer)]}
    </span>
  )
}

export function Replication({
  frame,
  onNode,
  failed,
  onAudit,
}: {
  frame: Frame
  onNode: (id: number) => void
  failed: boolean
  onAudit: () => void
}) {
  const [kv, setKV] = useState(false)
  const { peers } = frame
  // Positions that every server has compacted need no column of their own.
  const first = Math.min(...peers.map(baseOf)) + 1
  const last = Math.max(first, ...peers.map(lastIndex))
  const cols = last - first + 1
  const compacted = peers.some((p) => p.snapshot)
  const scroller = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const div = scroller.current
    if (div) div.scrollLeft = kv || div.clientWidth < 610 ? 0 : div.scrollWidth
  }, [last, cols, kv])
  return (
    <section className="panel log-panel">
      <div className="panel-head">
        <h2>
          <Database />
          Replication log
        </h2>
        <button className={'status ' + (failed ? 'red' : 'green')} onClick={onAudit}>
          {failed ? <ShieldAlert size={15} /> : <ShieldCheck size={15} />}
          {failed ? 'Safety violation' : 'Checks passing'}
        </button>
        <div className="switch">
          <button aria-pressed={!kv} onClick={() => setKV(false)}>
            Log entries
          </button>
          <button aria-pressed={kv} onClick={() => setKV(true)}>
            State
          </button>
        </div>
      </div>
      <div className="scroll" ref={scroller}>
        <table className={kv ? 'kv' : 'entries'}>
          <thead>
            <tr>
              <th>Node</th>
              <th>Term</th>
              <th>Commit index</th>
              {compacted && !kv && <th className="snap">Snapshot</th>}
              {kv ? (
                <th>Applied values</th>
              ) : (
                Array.from({ length: cols }, (_, i) => <th key={i}>Index {first + i}</th>)
              )}
            </tr>
          </thead>
          <tbody>
            {peers.map((p) => (
              <tr key={p.id}>
                <th>
                  <button className="plain" onClick={() => onNode(p.id)}>
                    <NodeName peer={p} />
                  </button>
                </th>
                <td>{p.term}</td>
                <td>{p.commit}</td>
                {compacted && !kv && (
                  <td className={'snap' + (p.snapshot ? '' : ' vacant')}>
                    {p.snapshot ? (
                      <button className="entry archived" onClick={() => onNode(p.id)}>
                        <Archive size={12} />
                        #1–{p.snapshot.index}
                      </button>
                    ) : (
                      '—'
                    )}
                  </td>
                )}
                {kv ? (
                  <td>
                    {Object.keys(p.kv).length
                      ? Object.entries(p.kv).map(([k, v]) => (
                          <code key={k}>
                            {k}={v}
                          </code>
                        ))
                      : '—'}
                  </td>
                ) : (
                  Array.from({ length: cols }, (_, i) => {
                    const index = first + i
                    const e = entryAt(p, index)
                    const applied = index <= p.commit
                    return (
                      <td key={i} data-index={index} className={e ? 'filled' : 'vacant'}>
                        {e ? (
                          <button
                            onClick={() => onNode(p.id)}
                            className={'entry ' + (applied ? 'done' : 'pending')}
                            title={'Term ' + e.term + ' · ' + (applied ? 'Committed' : 'Uncommitted')}
                          >
                            {applied ? <Check size={12} /> : <ArrowDownToLine size={12} />}
                            {e.request ? e.key + '=' + e.value : 'no-op'}
                          </button>
                        ) : index <= baseOf(p) ? (
                          <span title="Compacted into the snapshot">in snapshot</span>
                        ) : (
                          '—'
                        )}
                      </td>
                    )
                  })
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  )
}

export function Inspector({ peer, fault, target }: { peer: Peer; fault: () => void; target: () => void }) {
  return (
    <>
      <div className="row inspect">
        <NodeName peer={peer} /> Term {peer.term} · Vote{' '}
        {peer.votedFor === null ? '—' : letter(peer.votedFor)} · Commit {peer.commit}
      </div>
      <h3>Applied state</h3>
      <div className="values">
        {Object.keys(peer.kv).length
          ? Object.entries(peer.kv).map(([k, v]) => (
              <code key={k}>
                {k}={v}
              </code>
            ))
          : 'No applied writes yet.'}
      </div>
      <h3>Local log</h3>
      <div className="list">
        {peer.snapshot && (
          <div className="list-row">
            <span>#1–{peer.snapshot.index}</span>
            <code>snapshot, last term {peer.snapshot.term}</code>
            <span className="green">Committed</span>
          </div>
        )}
        {!lastIndex(peer) && 'Empty log.'}
        {peer.log.map((e, i) => (
          <div className="list-row" key={i}>
            <span>
              #{baseOf(peer) + i + 1} · T{e.term}
            </span>
            <code>{e.request ? e.key + '=' + e.value : 'no-op'}</code>
            <span className={baseOf(peer) + i < peer.commit ? 'green' : 'orange'}>
              {baseOf(peer) + i < peer.commit ? 'Committed' : 'Pending'}
            </span>
          </div>
        ))}
      </div>
      <div className="actions">
        <button onClick={target} className="btn">
          Write here
        </button>
        <button onClick={fault} className="btn primary">
          {peer.up ? 'Crash' : 'Restart'} node {letter(peer.id)}
        </button>
      </div>
    </>
  )
}
