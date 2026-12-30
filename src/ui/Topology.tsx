import { useId } from 'react'
import { Crown, Network, Radio, ServerOff } from 'lucide-react'
import type { Frame, Peer, Trace } from '../model.ts'
import { colors, letter, role, roles } from './format.ts'

const palette = {
  leader: ['#ffbc87', '#ff723e', '#ff6b2e', '#e3390b', '#b32a07', '#fff3d5', '#ff6436'],
  follower: ['#f4f8ff', '#c2d3fb', '#a4bbf5', '#7395e3', '#415eae', '#3d65bd', '#5986ec'],
  candidate: ['#eeeaff', '#c6aaff', '#ae92f8', '#8557dd', '#673dc2', '#522e9c', '#9860f2'],
  offline: ['#f5f6f8', '#d5d6db', '#c4c5ce', '#a6acb9', '#757988', '#626776', '#9498a3'],
}

/** Stacked, beveled server trays. The SVG shares the shape language of the brand mark. */
export function Server({ peer }: { peer: Peer }) {
  const uid = useId()
  const status = role(peer)
  const [light, dark, face, side, shade, ink, outline] = palette[status]
  return (
    <svg viewBox="0 0 114 106" className="machine" aria-hidden="true">
      <defs>
        {[
          [light, dark],
          [face, side],
          [side, shade],
        ].map(([a, b], i) => (
          <linearGradient key={i} id={uid + i} x2={i ? '100%' : '40%'} y2={i ? '10%' : '100%'}>
            <stop stopColor={a} />
            <stop offset="1" stopColor={b} />
          </linearGradient>
        ))}
        <radialGradient id={uid + 's'}>
          <stop stopColor={shade} stopOpacity=".42" />
          <stop offset="1" stopColor={shade} stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="57" cy="82" rx="57" ry="24" fill={'url(#' + uid + 's)'} />
      {[2, 1, 0].map((i) => (
        <g key={i} transform={'translate(0 ' + i * 17 + ')'}>
          <path
            d="M12 26V39Q12 42 16 44L51 61Q57 64 63 61L98 44Q102 42 102 39V26Z"
            fill={'url(#' + uid + '1)'}
            stroke={shade}
            strokeOpacity=".55"
            strokeWidth=".8"
          />
          <path d="M57 47V62.45Q60 62.45 63 61L98 44Q102 42 102 39V26Z" fill={'url(#' + uid + '2)'} />
          <path
            d="M16 21 51 4Q57 1 63 4L98 21Q106 25 98 29L63 46Q57 49 51 46L16 29Q8 25 16 21Z"
            fill={'url(#' + uid + '0)'}
            stroke={outline}
            strokeWidth="1"
          />
          <path
            d="M13 26Q13 28 17 30L51 46.5Q57 49.5 63 46.5L98 29.5Q101 28 101 26"
            stroke="white"
            strokeOpacity=".67"
            fill="none"
            strokeWidth="1.3"
          />
          <g transform="skewY(26)">
            <rect x="20" y="27" width="18" height="3" rx="1.5" fill={shade} opacity=".86" />
            <circle cx="48" cy="28.5" r="2.1" fill={peer.up ? '#fff' : shade} />
          </g>
          <g stroke={shade} strokeWidth="1.8" strokeLinecap="round" opacity=".85">
            {[76, 80, 84, 88, 92].map((x) => (
              <path key={x} d={'M' + x + ' ' + (49 - (x - 76) * 0.49) + 'v-3.5'} />
            ))}
          </g>
        </g>
      ))}
      <text x="57" y="33" fill={ink} textAnchor="middle" fontSize="24" fontWeight="780">
        {letter(peer.id)}
      </text>
    </svg>
  )
}

// Positions are fixed across elections so the viewer can track a particular peer.
const positions: Record<number, number[][]> = {
  3: [
    [50, 24],
    [24, 65],
    [76, 65],
  ],
  5: [
    [50, 44],
    [21, 21],
    [79, 21],
    [79, 68],
    [21, 68],
  ],
  7: [
    [50, 44],
    [27, 18],
    [73, 18],
    [88, 44],
    [73, 70],
    [27, 70],
    [12, 44],
  ],
}

interface TopologyProps {
  frame: Frame
  trace: Trace
  time: number
  onNode: (id: number) => void
  onPackets?: () => void
}

export function Topology({ frame, trace, time, onNode, onPackets }: TopologyProps) {
  const { peers, group } = frame
  const coords = positions[peers.length]
  const alive = peers.filter((p) => p.up)
  // Opposite rim nodes would otherwise draw a link directly through A.
  // Use the same quadratic for both the stroke and the moving packet.
  function control(i: number, j: number) {
    const [a, b] = i < j ? [i, j] : [j, i]
    if (peers.length === 3 || !a || b - a !== (peers.length - 1) / 2) return null
    return [
      [82, 15],
      [18, 72],
      [50, 7],
    ][a - 1]
  }

  const traffic = trace.packets.filter((p) => p.start <= time && p.end > time)
  const links = peers.flatMap((a, i) =>
    peers.slice(i + 1).map((b) => {
      const j = b.id
      const severed = group.includes(i) !== group.includes(j)
      const down = !a.up || !b.up
      const active = a.role === 'leader' || b.role === 'leader'
      const chord = peers.length > 3 && i > 0 && j - i > 1 && j - i < peers.length - 2
      if (
        chord &&
        !(active && !severed && !down) &&
        (severed ||
          down ||
          !traffic.some((p) => (p.from === i && p.to === j) || (p.from === j && p.to === i)))
      )
        return null
      const bend = control(i, j)
      const cls = down ? 'down' : severed ? 'severed' : active ? 'active' : 'idle'
      const d = 'M' + coords[i].join(' ') + (bend ? ' Q' + bend.join(' ') + ' ' : ' L') + coords[j].join(' ')
      return <path key={i + '-' + j} d={d} className={cls} vectorEffect="non-scaling-stroke" />
    }),
  )

  const connection = (
    <>
      <Network size={13} />
      {group.length
        ? 'Split ' +
          group.map(letter).join('') +
          ' / ' +
          peers
            .filter((p) => !group.includes(p.id))
            .map((p) => letter(p.id))
            .join('') +
          ' · '
        : ''}
      {frame.latency} ms · {frame.loss}% loss
    </>
  )
  const networkClass =
    'graph-info network-state ' + (group.length || frame.loss || frame.latency !== 35 ? 'warning' : '')
  return (
    <div className={'topology size' + peers.length}>
      <svg className="edges" aria-hidden="true">
        <svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
          {links}
        </svg>
        {traffic.map((p) => {
          const t = (time - p.start) / (p.end - p.start)
          const from = coords[p.from],
            to = coords[p.to]
          const bend = control(p.from, p.to)
          const coordinate = (i: number) =>
            bend
              ? (1 - t) ** 2 * from[i] + 2 * t * (1 - t) * bend[i] + t * t * to[i]
              : from[i] + (to[i] - from[i]) * t
          const x = coordinate(0),
            y = coordinate(1)
          const dropped = p.dropAt !== undefined && p.dropAt <= time
          if (dropped && t > 0.5) return null
          const color = dropped ? '#e34236' : p.kind === 'append' ? '#ff5b26' : p.kind === 'snapshot' ? '#8557dd' : '#5079e8'
          return (
            <g key={p.id} fill={color}>
              <circle cx={x + '%'} cy={y + '%'} r="8" opacity=".16" />
              <circle cx={x + '%'} cy={y + '%'} r={p.kind === 'snapshot' ? '6.5' : '4.5'} stroke="white" strokeWidth="1.5" />
            </g>
          )
        })}
      </svg>
      {peers.map((p, i) => {
        const r = role(p)
        return (
          <button
            key={p.id}
            type="button"
            className={'node ' + r}
            aria-label={'Inspect node ' + letter(i) + ', ' + r}
            title={'Node ' + letter(i) + ' · Term ' + p.term + ' · ' + p.commit + ' committed'}
            onClick={() => onNode(i)}
            style={{ left: coords[i][0] + '%', top: coords[i][1] + '%' }}
          >
            <Server peer={p} />
            <span className={'node-label ' + colors[r]}>
              {r === 'leader' ? (
                <Crown size={13} strokeWidth={2.3} />
              ) : r === 'offline' ? (
                <ServerOff size={12} />
              ) : (
                <i className="dot" />
              )}
              {roles[r]}
            </span>
          </button>
        )
      })}
      <div className="graph-info">
        <Radio size={13} />
        {alive.length}/{peers.length} online
      </div>
      {onPackets ? (
        <button
          className={networkClass}
          onClick={onPackets}
          aria-label="Inspect packets"
          title="Inspect packets"
        >
          {connection}
        </button>
      ) : (
        <div className={networkClass}>{connection}</div>
      )}
    </div>
  )
}
