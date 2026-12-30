import { ChevronDown, Pause, Play, RotateCcw, StepBack, StepForward } from 'lucide-react'
import type { Scenario } from '../model.ts'
import { actionName, seconds } from './format.ts'

export interface Controls {
  scenario: Scenario
  time: number
  speed: number
  setSpeed: (speed: number) => void
  seek: (time: number) => void
  playing: boolean
  toggle: () => void
  step: (direction: number) => void
}

export function Playback({ scenario, time, speed, setSpeed, seek, playing, toggle, step }: Controls) {
  const { duration, actions } = scenario
  const state = playing ? 'Pause' : time === duration ? 'Replay' : 'Play'
  const Icon = playing ? Pause : time === duration ? RotateCcw : Play
  return (
    <section className="playback" aria-label="Playback">
      <div className="transport">
        <button className="play" onClick={toggle} aria-label={state} title={state + ' (Space)'}>
          <Icon size={17} fill={state === 'Replay' ? 'none' : 'currentColor'} />
        </button>
        <button
          className="icon"
          onClick={() => step(-1)}
          disabled={!time}
          aria-label="Previous event"
          title="Previous event (←)"
        >
          <StepBack size={17} />
        </button>
        <button
          className="icon"
          onClick={() => step(1)}
          disabled={time === duration}
          aria-label="Next event"
          title="Next event (→)"
        >
          <StepForward size={17} />
        </button>
        <label className="speed">
          <select
            aria-label="Playback speed"
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
          >
            {[0.1, 0.25, 0.5, 1, 2, 4].map((s) => (
              <option key={s} value={s}>
                {s}×
              </option>
            ))}
          </select>
          <ChevronDown size={12} />
        </label>
      </div>
      <div className="clock">
        <strong>{seconds(time)}</strong> / {duration / 1000}s
      </div>
      <div className="track">
        <div className="rail">
          <div style={{ width: (100 * time) / duration + '%' }} />
        </div>
        <input
          type="range"
          aria-label="Virtual time in milliseconds"
          min="0"
          max={duration}
          value={time}
          onChange={(e) => seek(Number(e.target.value))}
          aria-valuetext={seconds(time)}
        />
        <div className="markers">
          {actions.map((a, i) => (
            <button
              key={i}
              className={'marker ' + a.type}
              title={seconds(a.at) + ' · ' + actionName(a)}
              aria-label={'Jump to ' + actionName(a) + ' at ' + seconds(a.at)}
              onClick={() => seek(a.at)}
              style={{ left: (100 * a.at) / duration + '%' }}
            />
          ))}
        </div>
      </div>
    </section>
  )
}
