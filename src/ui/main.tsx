import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight,
  BookOpen,
  Check,
  ChevronDown,
  Download,
  FilePenLine,
  FlaskConical,
  GitCompareArrows,
  Link2,
  Network,
  Redo2,
  RotateCcw,
  Settings2,
  Undo2,
  Upload,
  Waypoints,
  X,
  Zap,
} from 'lucide-react'
import type { Action, Mode, Scenario } from '../model.ts'
import { validateScenario } from '../validate.ts'
import { scenarios } from '../lab/scenarios.ts'
import { frameAt } from '../lab/report.ts'
import { ComparePanel, Finder, run, Summary } from './Analysis.tsx'
import { letter, save, seconds } from './format.ts'
import { readLink, shareLink, type View } from './link.ts'
import { Configure, Editor, Guide, Modal } from './Forms.tsx'
import { Events, Inspector, Replication } from './Logs.tsx'
import { Packets } from './Packets.tsx'
import { Playback } from './Playback.tsx'
import { Topology } from './Topology.tsx'
import './style.css'
import { SystemDesign } from './SystemDesign.tsx'

const descriptions = [
  'Split the cluster and watch a new leader emerge on the majority side.',
  'Take the leader offline and follow the next write through recovery.',
  'Lose the majority, then bring replicas back one at a time.',
  'Delay and drop packets to test how elections handle a noisy network.',
  'Lower the voting threshold and watch two groups commit different values.',
  'Restart a server whose missing entries were compacted, and send it a snapshot instead.',
]
const dialogNames = {
  guide: 'Quick guide',
  settings: 'Scenario settings',
  write: 'Write data',
  fault: 'Inject fault',
  summary: 'Run report',
  node: 'Node',
  finder: 'Fault finder',
  scenarios: 'Choose scenario',
  packets: 'Network packets',
}
type Dialog = keyof typeof dialogNames
type Checkpoint = { scenario: Scenario; time: number }
const conflicting = scenarios[4]
const defaultView: View = { scenario: scenarios[0], time: 1495, compare: false }
const initial = { ...defaultView, error: '' }
try {
  if (location.hash !== '#system') Object.assign(initial, readLink(location.hash))
} catch (e) {
  initial.error = (e as Error).message
}

// Each history entry owns a draft. Revisiting a URL via Back/Forward restores
// that visit, while opening the same link again starts from its shared inputs.
let nextSlot = 0
const newSlot = () => `${performance.timeOrigin}:${++nextSlot}`
function visitSlot(): string {
  if (history.state?.slot) return history.state.slot
  const slot = newSlot()
  history.replaceState({ ...history.state, slot }, '')
  return slot
}
const initialSlot = location.hash === '#system' || initial.error ? null : visitSlot()

function Brand() {
  return (
    <div className="brand">
      <svg width="32" height="32" viewBox="0 0 36 36" aria-hidden="true">
        <path d="m2 20 16 8 16-8v6L18 34 2 26Z" fill="#da3c0b" />
        <path d="m2 12 16 8 16-8v6L18 26 2 18Z" fill="#ff5923" />
        <path d="m2 10 16-8 16 8-16 8Z" fill="#ff7744" />
      </svg>
      Quorum Lab
    </div>
  )
}

function App() {
  const [system, setSystem] = useState(location.hash === '#system')
  const [scenario, setScenario] = useState(initial.scenario)
  const [time, setTime] = useState(initial.time)
  const [playing, setPlaying] = useState(false)
  const [speed, setSpeed] = useState(1)
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [selection, select] = useState<{ node: number; mode: Mode }>({ node: 0, mode: 'raft' })
  const [target, setTarget] = useState<number>()
  const [compare, setCompare] = useState(initial.compare)
  const [error, setError] = useState(initial.error)
  const [copied, setCopied] = useState(false)
  const [past, setPast] = useState<Checkpoint[]>([])
  const [future, setFuture] = useState<Checkpoint[]>([])
  const file = useRef<HTMLInputElement>(null)
  const drafts = useRef(new Map<string, View>())
  const slot = useRef(initialSlot)
  const runs = useMemo(
    () => ({
      raft: run({ ...scenario, mode: 'raft' }),
      unsafe: run({ ...scenario, mode: 'unsafe' }),
    }),
    [scenario],
  )
  const data = runs[scenario.mode]
  const { trace, report } = data
  const frame = frameAt(trace, time)
  const peer = frameAt(runs[selection.mode].trace, time).peers[selection.node]
  const failed = report.findings.some((f) => f.at <= time) || report.violations.some((v) => v.at <= time)
  const preset = scenarios.indexOf(scenario)
  const current = { scenario, time }
  const eventTimes = useMemo(
    () =>
      Array.from(
        new Set([
          0,
          ...trace.events.map((e) => e.at),
          ...scenario.actions.map((a) => a.at),
          scenario.duration,
          ...(compare ? [...runs.raft.trace.events, ...runs.unsafe.trace.events].map((e) => e.at) : []),
        ]),
      ).sort((a, b) => a - b),
    [trace, scenario, compare, runs],
  )

  function simulator(comparing: boolean) {
    if (system) {
      slot.current = newSlot()
      history.pushState({ slot: slot.current }, '', location.pathname + location.search)
      setSystem(false)
    }
    setCompare(comparing)
  }
  function close() {
    setDialog(null)
    setError('')
    setTarget(undefined)
  }
  function open(name: Dialog) {
    setPlaying(false)
    setError('')
    setDialog(name)
  }
  function inspect(node: number, mode: Mode = scenario.mode) {
    select({ node, mode })
    open('node')
  }
  function seek(at: number) {
    setPlaying(false)
    setTime(Math.min(scenario.duration, Math.max(0, at)))
  }
  function step(direction: number) {
    seek(
      direction < 0
        ? (eventTimes.findLast((t) => t < time) ?? 0)
        : (eventTimes.find((t) => t > time) ?? scenario.duration),
    )
  }
  function toggle() {
    if (time >= scenario.duration) setTime(0)
    setPlaying(!playing)
  }
  function display(checkpoint: Checkpoint) {
    setPlaying(false)
    close()
    setScenario(checkpoint.scenario)
    setTime(Math.min(checkpoint.time, checkpoint.scenario.duration))
  }
  function load(s: Scenario, t = 0) {
    try {
      const checked = validateScenario(s)
      setPast([...past.slice(-29), current])
      setFuture([])
      display({ scenario: scenarios.includes(s) ? s : checked, time: t })
    } catch (err) {
      setError((err as Error).message)
    }
  }
  function add(action: Action) {
    const actions = [...scenario.actions, action].sort((a, b) => a.at - b.at)
    load({ ...scenario, actions }, action.at)
  }
  function undo() {
    if (!past.length) return
    setFuture([...future, current])
    setPast(past.slice(0, -1))
    display(past.at(-1)!)
  }
  function redo() {
    if (!future.length) return
    setPast([...past, current])
    setFuture(future.slice(0, -1))
    display(future.at(-1)!)
  }
  function showConflict() {
    load(conflicting, 3000)
    setCompare(true)
  }
  async function share() {
    const link = shareLink({ scenario, time, compare }, location.href)
    setPlaying(false)
    try {
      await navigator.clipboard.writeText(link)
      setCopied(true)
    } catch {
      // Clipboard access can be denied. Leave the link somewhere it can be copied by hand.
      window.prompt('Copy this link', link)
    }
  }
  async function read(input: File) {
    try {
      if (input.size > 128 * 1024) throw Error('Scenario file exceeds 128 KiB.')
      load(validateScenario(JSON.parse(await input.text())))
    } catch (e) {
      setError(e instanceof SyntaxError ? 'Choose a valid JSON scenario file.' : (e as Error).message)
    }
  }

  useEffect(() => {
    if (!playing) return
    let cursor = time,
      last = performance.now(),
      id = 0
    function tick(now: number) {
      // Browsers stop animation frames in hidden tabs. Resume where the viewer left off.
      const elapsed = Math.min(Math.max(now - last, 0), 100)
      cursor = Math.min(scenario.duration, cursor + elapsed * speed)
      last = now
      setTime(Math.floor(cursor))
      if (cursor >= scenario.duration) setPlaying(false)
      else id = requestAnimationFrame(tick)
    }
    id = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(id)
    // Time advances inside the loop. Re-anchor only on play, speed or schedule changes.
  }, [playing, speed, scenario])

  useEffect(() => {
    if (!copied) return
    const id = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(id)
  }, [copied])

  useEffect(() => {
    function follow(event: HashChangeEvent) {
      if (slot.current) drafts.current.set(slot.current, { scenario, time, compare })
      slot.current = null
      try {
        const hash = new URL(event.newURL).hash
        const designing = hash === '#system'
        setSystem(designing)
        if (designing) {
          close()
          setPlaying(false)
          return
        }
        const destination = visitSlot()
        const view = drafts.current.get(destination) ?? (hash ? readLink(hash) : defaultView)
        if (!view) return
        slot.current = destination
        if (view.scenario !== scenario || view.time !== time) load(view.scenario, view.time)
        setCompare(view.compare)
      } catch (e) {
        setError((e as Error).message)
      }
    }
    window.addEventListener('hashchange', follow)
    return () => window.removeEventListener('hashchange', follow)
  })

  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        system ||
        dialog ||
        e.altKey ||
        e.metaKey ||
        e.ctrlKey ||
        (e.target as HTMLElement)?.closest('input,select,textarea,button')
      )
        return
      if (e.code === 'Space') {
        e.preventDefault()
        toggle()
      }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault()
        step(e.key === 'ArrowLeft' ? -1 : 1)
      }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  })

  const playback = <Playback {...{ scenario, time, speed, setSpeed, seek, playing, toggle, step }} />
  const warning = error && (
    <div role="alert" className="error">
      {error}
      <button aria-label="Dismiss error" onClick={() => setError('')}>
        <X size={14} />
      </button>
    </div>
  )
  const description = compare
    ? 'Replay one schedule with two different quorum rules. Both clusters share the clock.'
    : (descriptions[preset] ??
      scenario.size +
        ' nodes · Seed ' +
        scenario.seed +
        ' · ' +
        scenario.actions.length +
        ' scheduled actions')
  return (
    <>
      <header>
        <div className="wrap bar">
          <Brand />
          <nav>
            <button
              onClick={() => {
                location.hash = 'system'
              }}
              aria-pressed={system}
            >
              <Network />
              System design
            </button>
            <button onClick={() => simulator(false)} aria-pressed={!system && !compare}>
              <Waypoints />
              Simulator
            </button>
            <button onClick={() => simulator(true)} aria-pressed={!system && compare}>
              <GitCompareArrows />
              Compare
            </button>
            <button
              onClick={() => {
                simulator(compare)
                open('finder')
              }}
            >
              <FlaskConical />
              Fault finder
            </button>
          </nav>
          {system ? (
            <a
              className="native-source"
              href="https://github.com/Ricoo05/quorum-lab/tree/main/native"
              target="_blank"
              rel="noreferrer"
            >
              Source code <ArrowRight size={15} />
            </a>
          ) : (
            <div className="tools">
              <button className="link" onClick={() => open('guide')} aria-label="Guide">
                <BookOpen />
                <span>Guide</span>
              </button>
              <i className="divider" />
              <input
                hidden
                type="file"
                accept="application/json,.json"
                ref={file}
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  e.target.value = ''
                  if (file) void read(file)
                }}
              />
              <button
                className="link"
                aria-label="Import scenario"
                title="Import scenario"
                onClick={() => {
                  setPlaying(false)
                  file.current?.click()
                }}
              >
                <Upload />
                <span>Import</span>
              </button>
              <button
                className="link"
                aria-label={copied ? 'Link copied' : 'Copy link to this moment'}
                title="Copy link to this moment"
                onClick={() => void share()}
              >
                {copied ? <Check /> : <Link2 />}
                <span aria-live="polite">{copied ? 'Copied' : 'Share'}</span>
              </button>
              <button
                className="btn"
                aria-label="Export scenario"
                title="Export scenario"
                onClick={() => save(scenario, 'quorum-' + scenario.seed)}
              >
                <Download />
                <span>Export</span>
              </button>
            </div>
          )}
        </div>
      </header>
      {system ? (
        <SystemDesign />
      ) : (
        <main className="wrap">
          {!dialog && warning}
          <div className="heading">
            <div>
              <div className="title-row">
                <h1>
                  <button aria-label={'Choose scenario, ' + scenario.name} onClick={() => open('scenarios')}>
                    {scenario.name}
                    <ChevronDown size={22} />
                  </button>
                </h1>
                {scenario.mode === 'unsafe' && !compare && <span className="badge red">Unsafe minority</span>}
              </div>
              <p>{description}</p>
              {preset === 0 && !compare && (
                <button className="lead" onClick={showConflict}>
                  See two leaders commit different values
                  <ArrowRight size={14} />
                </button>
              )}
            </div>
            <div className="toolbar">
              <div className="history">
                <button
                  className="icon"
                  title="Undo edit"
                  aria-label="Undo edit"
                  disabled={!past.length}
                  onClick={undo}
                >
                  <Undo2 />
                </button>
                <button
                  className="icon"
                  title="Redo edit"
                  aria-label="Redo edit"
                  disabled={!future.length}
                  onClick={redo}
                >
                  <Redo2 />
                </button>
                <button
                  className="icon"
                  title="Restart playback"
                  aria-label="Restart playback"
                  onClick={() => seek(0)}
                >
                  <RotateCcw />
                </button>
                <button
                  className="icon"
                  title="Scenario settings"
                  aria-label="Scenario settings"
                  onClick={() => open('settings')}
                >
                  <Settings2 />
                </button>
              </div>
              <button className="btn" onClick={() => open('write')}>
                <FilePenLine />
                Write data
              </button>
              <button className="btn primary" onClick={() => open('fault')}>
                <Zap />
                Inject fault
              </button>
            </div>
          </div>
          {compare ? (
            <>
              <div className="panel compare-control">{playback}</div>
              <div className="twins">
                {(['raft', 'unsafe'] as const).map((mode) => (
                  <ComparePanel key={mode} data={runs[mode]} time={time} open={(n) => inspect(n, mode)} />
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="workspace">
                <div className="panel cluster">
                  <div className="panel-head">
                    <h2>
                      <Network />
                      Cluster topology
                    </h2>
                    <div className="stats">
                      <span>
                        Term <b>{Math.max(...frame.peers.map((p) => p.term))}</b>
                      </span>
                      <span>
                        Quorum{' '}
                        <b>
                          {trace.quorum}/{scenario.size}
                        </b>
                      </span>
                      <span className="mode">
                        <i className={'dot ' + (playing ? 'green' : 'gray')} />
                        {playing ? 'Running' : time === scenario.duration ? 'Ended' : 'Paused'}
                      </span>
                    </div>
                  </div>
                  <Topology
                    frame={frame}
                    trace={trace}
                    time={time}
                    onNode={(n) => inspect(n)}
                    onPackets={() => open('packets')}
                  />
                  {playback}
                </div>
                <Events events={trace.events} time={time} seek={seek} />
              </div>
              <Replication
                frame={frame}
                failed={failed}
                onNode={(n) => inspect(n)}
                onAudit={() => open('summary')}
              />
            </>
          )}
          <footer>
            <span>Quorum Lab &nbsp; / &nbsp; Seed {scenario.seed}</span>
            <button className="link" onClick={() => open('summary')}>
              Run report · {seconds(scenario.duration)}
            </button>
          </footer>
        </main>
      )}
      {dialog && (
        <Modal
          close={close}
          title={
            dialogNames[dialog] +
            (dialog === 'node' ? ' ' + letter(selection.node) + ' · ' + selection.mode : '')
          }
        >
          {warning}
          {dialog === 'packets' && (
            <Packets
              trace={trace}
              time={time}
              seek={(at) => {
                close()
                seek(at)
              }}
            />
          )}
          {dialog === 'guide' && <Guide />}
          {dialog === 'summary' && (
            <Summary
              data={data}
              seek={(at) => {
                close()
                seek(at)
              }}
            />
          )}
          {dialog === 'settings' && <Configure scenario={scenario} save={(s) => load(s, time)} />}
          {dialog === 'finder' && (
            <Finder
              start={scenario.seed}
              load={(s, t) => {
                load(s, t)
                setCompare(true)
              }}
            />
          )}
          {dialog === 'scenarios' && (
            <div className="choices">
              {scenarios.map((s, i) => (
                <button key={s.name} onClick={() => load(s)}>
                  <span>
                    <strong>{s.name}</strong>
                    <small>{descriptions[i]}</small>
                  </span>
                  {s === scenario ? <Check size={18} /> : <time>{s.size} nodes</time>}
                </button>
              ))}
            </div>
          )}
          {(dialog === 'fault' || dialog === 'write') && (
            <Editor
              trace={trace}
              scenario={scenario}
              frame={frame}
              time={time}
              target={target}
              write={dialog === 'write'}
              apply={add}
            />
          )}
          {dialog === 'node' && (
            <Inspector
              peer={peer}
              fault={() => add({ type: peer.up ? 'crash' : 'restart', node: peer.id, at: time })}
              target={() => {
                setTarget(peer.id)
                open('write')
              }}
            />
          )}
        </Modal>
      )}
    </>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
