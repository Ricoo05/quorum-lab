import { useState } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import type { Packet, Trace } from '../model.ts'
import { letter, seconds } from './format.ts'

const kind = { append: 'AppendEntries', snapshot: 'InstallSnapshot', ack: 'Append reply', vote: 'RequestVote', ballot: 'Vote reply' }
const result = (p: Packet, time: number) => {
  if (p.dropAt !== undefined && p.dropAt <= time) return 'Dropped'
  return p.end <= time ? 'Delivered' : 'In flight'
}

export function Packets({ trace, time, seek }: { trace: Trace; time: number; seek: (at: number) => void }) {
  const [filter, setFilter] = useState('All')
  const [node, setNode] = useState(-1)
  const [page, setPage] = useState(0)
  const rows = trace.packets
    .filter(
      (p) =>
        p.start <= time &&
        (filter === 'All' || filter === result(p, time)) &&
        (node === -1 || p.from === node || p.to === node),
    )
    .reverse()
  const pages = Math.max(1, Math.ceil(rows.length / 12))
  return (
    <>
      <div className="pair packet-filters">
        <label>
          Status
          <select
            value={filter}
            onChange={(e) => {
              setFilter(e.target.value)
              setPage(0)
            }}
          >
            {['All', 'Delivered', 'Dropped', 'In flight'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
        <label>
          Endpoint
          <select
            value={node}
            onChange={(e) => {
              setNode(Number(e.target.value))
              setPage(0)
            }}
          >
            <option value={-1}>Any node</option>
            {trace.frames[0].peers.map((p) => (
              <option key={p.id} value={p.id}>
                Node {letter(p.id)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <p>
        {rows.length} packets through {seconds(time)}. Select a packet to jump to its send time.
      </p>
      <div className="packet-rows">
        {rows.slice(page * 12, page * 12 + 12).map((p) => {
          const status = result(p, time)
          return (
            <button key={p.id} className="list-row packet" onClick={() => seek(p.start)}>
              <time>{seconds(p.start)}</time>
              <span>
                <strong>
                  {letter(p.from)} → {letter(p.to)} · {kind[p.kind]}
                </strong>
                <small>
                  Term {p.term} · {p.summary}
                </small>
              </span>
              <span className={status === 'Dropped' ? 'red' : status === 'Delivered' ? 'green' : 'blue'}>
                {status}
                <small>
                  {status === 'Dropped'
                    ? p.reason + ' · ' + seconds(p.dropAt!)
                    : status === 'Delivered'
                      ? seconds(p.end)
                      : time - p.start + ' ms elapsed'}
                </small>
              </span>
            </button>
          )
        })}
      </div>
      <div className="actions">
        <button
          className="icon"
          aria-label="Previous page"
          onClick={() => setPage(page - 1)}
          disabled={!page}
        >
          <ChevronLeft />
        </button>
        <span>
          {page + 1} / {pages}
        </span>
        <button
          className="icon"
          aria-label="Next page"
          onClick={() => setPage(page + 1)}
          disabled={page + 1 >= pages}
        >
          <ChevronRight />
        </button>
      </div>
    </>
  )
}
