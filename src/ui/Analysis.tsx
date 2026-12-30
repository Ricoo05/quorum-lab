import { useState } from 'react'
import { ArrowRight, Download, Search, ShieldAlert, ShieldCheck } from 'lucide-react'
import type { Scenario, Trace } from '../model.ts'
import { simulate } from '../engine/index.ts'
import { analyze, conflict, frameAt } from '../lab/report.ts'
import { explore, type Witness } from '../lab/explore.ts'
import { actionName, letter, save, seconds } from './format.ts'
import { NodeName } from './Logs.tsx'
import { Topology } from './Topology.tsx'

export function run(scenario: Scenario) {
  const trace = simulate(scenario)
  return { scenario, trace, report: analyze(scenario, trace) }
}

export type Run = ReturnType<typeof run>

export function ComparePanel({ data, time, open }: { data: Run; time: number; open: (id: number) => void }) {
  const { trace, report, scenario } = data
  const frame = frameAt(trace, time)
  const fault = report.findings.find((f) => f.at <= time) ?? report.violations.find((e) => e.at <= time)
  const c = report.conflict
  return (
    <section className="panel compare">
      <div className="panel-head">
        <h2>
          {scenario.mode === 'raft' ? <ShieldCheck /> : <ShieldAlert />}
          {scenario.mode === 'raft' ? 'Raft majority' : 'Unsafe minority'}
        </h2>
        <span className="badge">
          Quorum {trace.quorum}/{scenario.size}
        </span>
      </div>
      <Topology frame={frame} trace={trace} time={time} onNode={open} />
      <div className={'banner ' + (fault ? 'red' : 'green')}>
        {c && c.right.at <= time
          ? 'Index ' +
            c.left.index +
            ' · ' +
            letter(c.left.node) +
            ' committed ' +
            c.left.value +
            ' and ' +
            letter(c.right.node) +
            ' committed ' +
            c.right.value
          : (fault?.detail ?? 'No safety failures observed through ' + seconds(time))}
      </div>
      <div className="compare-rows">
        {frame.peers.map((p) => (
          <button key={p.id} className="list-row" onClick={() => open(p.id)}>
            <NodeName peer={p} />
            <span>#{p.commit}</span>
            <code>
              {Object.entries(p.kv)
                .map(([k, v]) => k + '=' + v)
                .join(' · ') || '—'}
            </code>
          </button>
        ))}
      </div>
    </section>
  )
}

export function Summary({ data, seek }: { data: Run; seek: (at: number) => void }) {
  const { report, trace, scenario } = data
  return (
    <>
      <p>
        Full run · {seconds(scenario.duration)} · {trace.frames.length} frames · seed {scenario.seed}
      </p>
      <div className="list">
        {[
          ['Quorum', trace.quorum + ' of ' + scenario.size],
          ['Writes committed', report.committed + ' of ' + report.writes.length],
          ['Leader elections won', report.leadersElected],
          ['Packets dropped', report.packetsDropped + ' of ' + report.packetsSent],
          ...(scenario.compactAfter
            ? [['Snapshots taken / installed', report.snapshotsTaken + ' / ' + report.snapshotsInstalled]]
            : []),
          ['Median commit time', report.latencyMs.p50 === null ? '—' : report.latencyMs.p50 + ' ms'],
          ['95th percentile', report.latencyMs.p95 === null ? '—' : report.latencyMs.p95 + ' ms'],
        ].map(([k, v]) => (
          <div className="list-row" key={k}>
            <span>{k}</span>
            <strong>{v}</strong>
          </div>
        ))}
      </div>
      <h3>Safety audit</h3>
      {report.passed ? (
        <p className="green">No violations detected in the recorded run.</p>
      ) : (
        [...report.findings, ...report.violations].map((f, i) => (
          <button className="list-row issue" key={i} onClick={() => seek(f.at)}>
            <time>{seconds(f.at)}</time>
            <span>
              {'rule' in f ? f.rule + ' · ' : ''}
              {f.detail}
            </span>
          </button>
        ))
      )}
      <h3>Client writes</h3>
      {!report.writes.length && <p>No requests in this schedule.</p>}
      {report.writes.map((w) => (
        <button className="list-row" key={w.request} onClick={() => seek(w.at + (w.latency ?? 0))}>
          <code>
            {w.key}={w.value}
          </code>
          <span>
            {w.status} {w.latency !== null && '· ' + w.latency + ' ms'}
          </span>
        </button>
      ))}
      <div className="actions">
        <button className="btn" onClick={() => save(report, 'quorum-report')}>
          <Download />
          Report
        </button>
        <button className="btn dark" onClick={() => save({ scenario, trace }, 'quorum-trace')}>
          <Download />
          Full trace
        </button>
      </div>
    </>
  )
}

function Proof({ trace }: { trace: Trace }) {
  const pair = conflict(trace)!
  return (
    <div className="proof">
      {[pair.left, pair.right].map((r) => (
        <div key={r.node}>
          <div>
            Node {letter(r.node)} · Index {r.index}
          </div>
          <strong>
            {r.key}={r.value}
          </strong>
          <time>Committed at {seconds(r.at)}</time>
        </div>
      ))}
    </div>
  )
}

export function Finder({ start, load }: { start: number; load: (s: Scenario, t: number) => void }) {
  const [seed, setSeed] = useState(start)
  const [result, setResult] = useState<Witness | null | undefined>()
  const trace = result && simulate(result.scenario)
  return (
    <>
      <p>
        Find a network split where two groups commit different values at the same log index. Each candidate
        must fail with a smaller quorum and pass with a Raft majority.
      </p>
      <form
        className="search-form"
        onSubmit={(e) => {
          e.preventDefault()
          setResult(explore(seed, 50))
        }}
      >
        <label>
          Search seed
          <input
            type="number"
            min={1}
            max={2147483647}
            required
            value={seed}
            onChange={(e) => {
              setSeed(Number(e.target.value))
              setResult(undefined)
            }}
          />
        </label>
        <button className="btn primary">
          <Search />
          Find conflict
        </button>
      </form>
      {result === null && <p>No conflict found in 50 attempts. Try another seed.</p>}
      {result && trace && (
        <>
          <h3>Conflicting commits</h3>
          <Proof trace={trace} />
          <p>
            Found in {result.attempts} {result.attempts === 1 ? 'attempt' : 'attempts'} ·{' '}
            {result.scenario.size} nodes · replay seed {result.scenario.seed}. Removing any remaining action
            loses the witness.
          </p>
          <div className="list">
            {result.scenario.actions.map((a, i) => (
              <div className="list-row" key={i}>
                <time>{seconds(a.at)}</time>
                <span>{actionName(a)}</span>
              </div>
            ))}
          </div>
          <div className="actions">
            <button className="btn" onClick={() => save(result.scenario, 'conflict')}>
              <Download />
              Save case
            </button>
            <button className="btn dark" onClick={() => load(result.scenario, conflict(trace)!.right.at)}>
              Compare runs
              <ArrowRight />
            </button>
          </div>
        </>
      )}
    </>
  )
}
