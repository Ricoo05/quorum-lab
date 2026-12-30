import { useEffect, useId, useState } from 'react'
import {
  Activity,
  ArrowRight,
  CircleCheck,
  Database,
  Download,
  Grid2X2,
  Layers,
  Power,
  RotateCcw,
  TriangleAlert,
  Unplug,
} from 'lucide-react'
import report from '../../native/evidence.json'
import { save } from './format.ts'
import './system.css'

const { nodes, replicas } = report.topology
const outages: { down: number[]; writable: number[]; unavailable: number[]; recovered: boolean }[] =
  report.outages
const example = (shard: number) => 'order/' + (1840 + shard)
const shardName = (shard: number) => 'S' + shard

// The native router hashes bytes, not JavaScript UTF-16 code units.
function route(key: string) {
  const bytes = new TextEncoder().encode(key)
  if (!bytes.length || bytes.length > 128 || bytes.includes(0)) return null
  let hash = 2166136261
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 16777619)
  return (hash >>> 0) % replicas.length
}

// Draw a separate storage tray for each group hosted on a server.
function Rack({ shards, selected, down }: { shards: number[]; selected: number | null; down: boolean }) {
  const uid = useId()
  return (
    <svg viewBox="0 0 108 105" aria-hidden="true" className="sd-rack">
      <defs>
        {[
          ['#f2f7ff', '#acc5ff', '#5a88e1', '#324d97'],
          ['#ffdbc0', '#ff9257', '#f95d22', '#bd3206'],
          ['#f0f2f7', '#ccd0db', '#9ca4b3', '#667083'],
        ].map(([top, bottom, left, right], index) => (
          <g key={index}>
            <linearGradient id={uid + 'top' + index} x2="30%" y2="100%">
              <stop stopColor={top} />
              <stop offset="1" stopColor={bottom} />
            </linearGradient>
            <linearGradient id={uid + 'side' + index}>
              <stop stopColor={bottom} />
              <stop offset=".48" stopColor={left} />
              <stop offset=".52" stopColor={right} />
              <stop offset="1" stopColor={left} />
            </linearGradient>
          </g>
        ))}
      </defs>
      {shards.map((shard, index) => {
        const tone = down ? 2 : shard === selected ? 1 : 0
        return (
          <g key={shard} transform={'translate(0 ' + (2 - index) * 20 + ')'}>
            <path
              d="M6 22v15q0 4 5 6l37 17q6 3 12 0l37-17q5-2 5-6V22Z"
              stroke={['#5074bd', '#dd4d18', '#858b9a'][tone]}
              fill={'url(#' + uid + 'side' + tone + ')'}
            />
            <path
              d="M10 19 48 3q6-2.5 12 0l38 16q8 4 0 8L60 44q-6 3-12 0L10 27q-8-4 0-8Z"
              fill={'url(#' + uid + 'top' + tone + ')'}
              stroke={['#7498df', '#f67a3e', '#97a1b3'][tone]}
            />
            <path d="m9 27 39 17q6 3 12 0l39-17" stroke="white" strokeOpacity=".75" fill="none" />
            <g transform="translate(13 41) skewY(24)" fill={['#183579', '#651f0b', '#454d5a'][tone]}>
              <text fontFamily="var(--mono)" fontWeight="800" fontSize="12">
                {shardName(shard)}
              </text>
              <circle cx="28" cy="-4" r="2.4" fill={down ? '#686d7c' : '#fff'} />
            </g>
            <path
              d="M66 48v4m5-6v4m5-6v4m5-6v4m5-6v4m5-7v4"
              stroke="#000"
              opacity=".24"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </g>
        )
      })}
    </svg>
  )
}

function Placement({
  selected,
  down,
  onSelect,
  onToggle,
}: {
  selected: number | null
  down: number[]
  onSelect: (id: number) => void
  onToggle: (node: number) => void
}) {
  const up = (node: number) => !down.includes(node)
  const votes = replicas.map((group) => group.filter(up).length)
  const writable = votes.filter((count) => count >= 2).length
  const canWrite = selected !== null && votes[selected] >= 2
  // Put the selected route above crossing links.
  const order = replicas.map((_, i) => i).filter((i) => i !== selected)
  if (selected !== null) order.push(selected)
  const paths = order.flatMap((shard) =>
    replicas[shard].map((node) => {
      const x = 100 + shard * 200
      const y = 100 + nodes.indexOf(node) * 200
      return (
        <path
          key={shard + '-' + node}
          d={`M${x} 0 C${x} 60 ${y} 40 ${y} 100`}
          className={(shard === selected ? 'sd-route ' : '') + (up(node) ? '' : 'sd-broken')}
        />
      )
    }),
  )
  return (
    <>
      <div className="sd-grid">
        <div className="sd-five">
          {votes.map((count, id) => (
            <button
              key={id}
              className="sd-shard"
              aria-pressed={selected === id}
              title={'Try ' + example(id)}
              aria-label={`Route to S${id}, ${count} of 3 replicas online`}
              onClick={() => onSelect(id)}
            >
              <span>
                <Database size={15} /> S{id}
              </span>
              <small className={count < 2 ? 'red' : ''}>{count}/3</small>
            </button>
          ))}
        </div>
        <svg className="sd-paths" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
          {paths}
        </svg>
        <div className="sd-five">
          {nodes.map((node) => {
            const shards = replicas.flatMap((group, id) => (group.includes(node) ? [id] : []))
            return (
              <button
                key={node}
                className="sd-node"
                aria-label={(up(node) ? 'Stop' : 'Start') + ' N' + node}
                title={(up(node) ? 'Stop' : 'Start') + ' N' + node + ' · ' + shards.map(shardName).join(', ')}
                onClick={() => onToggle(node)}
              >
                <Rack shards={shards} selected={selected} down={!up(node)} />
                <strong>N{node}</strong>
                <span className={up(node) ? 'green' : 'red'}>
                  <Power size={12} />
                  {up(node) ? 'Online' : 'Offline'}
                </span>
              </button>
            )
          })}
        </div>
      </div>
      <div className="sd-result" role="status">
        <strong className={selected === null ? 'gray' : canWrite ? 'green' : 'red'}>
          {canWrite ? <CircleCheck size={18} /> : <TriangleAlert size={18} />}
          {selected === null ? 'No route' : 'S' + selected + (canWrite ? ' writable' : ' blocked')}
        </strong>
        <span>
          {selected === null ? 'Enter a valid key' : votes[selected] + ' of 3 replicas online · 2 required'}
        </span>
        <b>
          {writable} / {replicas.length} writable shards
        </b>
      </div>
    </>
  )
}

const same = (a: number[], b: number[]) => a.length === b.length && a.every((id) => b.includes(id))

function Matrix({ down, choose }: { down: number[]; choose: (ids: number[]) => void }) {
  const trial = outages.find((test) => same(test.down, down))
  return (
    <section className="panel sd-matrix">
      <div className="panel-head">
        <h2>
          <Grid2X2 /> Failure matrix
        </h2>
        <span className="sd-kind">Recorded</span>
      </div>
      <div className="sd-cases">
        <p>Choose two failed nodes to see how many shards accepted writes. The diagonal shows one failure.</p>
        <table aria-label="Writable shard count after stopping row and column nodes">
          <thead>
            <tr>
              <td />
              {nodes.map((node) => (
                <th key={node} scope="col">
                  N{node}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {nodes.map((a) => (
              <tr key={a}>
                <th scope="row">N{a}</th>
                {nodes.map((b) => {
                  const ids = a === b ? [a] : [a, b]
                  const result = outages.find((test) => same(test.down, ids))
                  const count = result?.writable.length
                  const label = ids.map((id) => 'N' + id).join(' + ') + ' offline'
                  return (
                    <td key={b}>
                      <button
                        disabled={!result}
                        aria-label={label + ', ' + (result ? count + ' writable' : 'untested')}
                        aria-pressed={same(ids, down)}
                        onClick={() => choose(ids)}
                        className={count === replicas.length ? 'green' : count === 4 ? 'blue' : 'orange'}
                      >
                        {count ?? '–'}
                      </button>
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <div className="sd-trial" role="status">
          {trial ? (
            <>
              <strong>
                {trial.down.map((node) => 'N' + node).join(' + ')} offline · {trial.writable.length} writable
              </strong>
              <p>
                {trial.unavailable.length
                  ? trial.unavailable.map(shardName).join(', ') + ' blocked.'
                  : 'All shards accepted writes.'}{' '}
                {trial.recovered ? 'Recovery verified.' : 'Recovery unverified.'}
              </p>
            </>
          ) : down.length ? (
            <>
              <strong>Model only</strong>
              <p>This failure combination has no recorded test.</p>
            </>
          ) : (
            <>
              <strong>{outages.length} recorded outage tests</strong>
              <p>Each test stopped real processes with SIGKILL.</p>
            </>
          )}
        </div>
      </div>
    </section>
  )
}

function Evidence() {
  const { workload: w, failover: f, checks: c } = report
  return (
    <section className="panel sd-evidence">
      <div className="panel-head">
        <h2>
          <Activity /> Native benchmark
        </h2>
        <button className="link" onClick={() => save(report, 'quorum-evidence')}>
          <Download /> Export JSON
        </button>
      </div>
      <div className="sd-metrics">
        <div>
          <h3>Write throughput</h3>
          <strong>
            {Number(w.ops_per_second.toFixed(1)).toLocaleString('en-US')} <small>ops/s</small>
          </strong>
          <p>
            {w.operations} writes · {w.clients} clients · 128 B values
          </p>
        </div>
        <div>
          <h3>Write latency · p95</h3>
          <strong>
            {w.p95_ms.toFixed(2)} <small>ms</small>
          </strong>
          <p>
            p50 {w.p50_ms.toFixed(2)} ms · p99 {w.p99_ms.toFixed(2)} ms
          </p>
        </div>
        <div>
          <h3>Retry after leader loss</h3>
          <strong>
            {Math.round(f.first_success_ms)} <small>ms</small>
          </strong>
          <p>
            S{f.shard} leader changed from N{f.old_leader} to N{f.new_leader}
          </p>
        </div>
        <div>
          <h3>Keys read back after failover</h3>
          <strong>
            {f.recovered} <small>/ {f.acknowledged}</small>
          </strong>
          <p>Full restart {c.full_restart_verified ? 'verified' : 'unverified'}</p>
        </div>
      </div>
      <p>
        Recorded on one host. Latency includes routing and retries. The failover timer runs from leader
        termination to the first successful retry.
      </p>
    </section>
  )
}

// Navigation unmounts this view. Retain a single draft for this tab without
// putting a user's sample key in the URL or browser storage.
let draft: { key: string; down: number[] } = { key: example(2), down: [] }

export function SystemDesign() {
  const [key, setKey] = useState(draft.key)
  const [down, setDown] = useState(draft.down)
  useEffect(() => {
    draft = { key, down }
  }, [key, down])
  const selected = route(key)
  const active = selected === null ? [] : replicas[selected].filter((node) => !down.includes(node))
  return (
    <main className="wrap sd">
      <div className="heading">
        <div>
          <h1>Sharded key-value store</h1>
          <p>Route a write to one of five Raft groups. Stop servers to test which shards can still commit.</p>
        </div>
        <div className="sd-actions">
          <button
            className="btn"
            onClick={() => {
              setDown([])
              setKey(example(2))
            }}
          >
            <RotateCcw /> Reset
          </button>
          <button
            className="btn primary"
            disabled={active.length < 2}
            onClick={() => setDown([...down, ...active.slice(0, -1)])}
          >
            <Unplug /> Break quorum
          </button>
        </div>
      </div>
      <div className="sd-layout">
        <section className="panel sd-placement">
          <div className="panel-head">
            <h2>
              <Layers /> Replica placement
            </h2>
            <span className="sd-kind">Model</span>
          </div>
          <div className="sd-request">
            <label>
              PUT
              <input
                aria-label="Write key"
                aria-invalid={selected === null}
                value={key}
                onChange={(e) => setKey(e.target.value)}
                spellCheck="false"
                placeholder="Enter a key"
              />
            </label>
            {selected === null ? (
              <span className="red" role="alert">
                Use 1–128 UTF-8 bytes without NUL.
              </span>
            ) : (
              <>
                <ArrowRight />
                <code>FNV-1a % 5</code>
                <ArrowRight />
                <b>S{selected}</b>
              </>
            )}
          </div>
          <Placement
            selected={selected}
            down={down}
            onSelect={(id) => setKey(example(id))}
            onToggle={(node) =>
              setDown((prev) => (prev.includes(node) ? prev.filter((id) => id !== node) : [...prev, node]))
            }
          />
        </section>
        <Matrix down={down} choose={setDown} />
      </div>
      <p className="sd-note">
        Select a shard to load a sample key or a server to toggle its power. The model assumes the remaining
        nodes can communicate and elections have settled.
      </p>
      <Evidence />
      <section className="sd-stack">
        <h2>How a write commits</h2>
        <ol>
          <li>
            <h3>Route the key</h3>
            <p>
              Any Rust node accepts JSON over TCP. It hashes the UTF-8 key and forwards the request to the
              shard leader.
            </p>
          </li>
          <li>
            <h3>Replicate the log</h3>
            <p>
              Each group runs raft-rs independently. The leader sends Protobuf messages over UDP and needs a
              majority of two.
            </p>
          </li>
          <li>
            <h3>Persist the change</h3>
            <p>
              Each replica uses C++17 and SQLite in WAL mode with full synchronization. Committed entries
              update the local store.
            </p>
          </li>
          <li>
            <h3>Retry safely</h3>
            <p>
              Retry a timed-out write with the same key and ID. In the version check test,{' '}
              {report.checks.cas_winners} of {report.checks.cas_contenders} concurrent clients won.
            </p>
          </li>
        </ol>
      </section>
    </main>
  )
}
