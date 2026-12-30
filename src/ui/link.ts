import type { Scenario } from '../model.ts'
import { scenarios } from '../lab/scenarios.ts'
import { validateScenario } from '../validate.ts'

export interface View {
  scenario: Scenario
  time: number
  compare: boolean
}

const site = 'https://ricoo05.github.io/quorum-lab/'
const slug = (s: Scenario) => s.name.toLowerCase().replaceAll(' ', '-')

// Base64url over UTF-8, so names and values survive chat apps that rewrite punctuation.
function encode(text: string) {
  const bytes = Array.from(new TextEncoder().encode(text), (b) => String.fromCharCode(b)).join('')
  return btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function decode(text: string) {
  const bytes = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)))
}

/** The whole view lives in the fragment, which browsers never send to the server.
 * Built-in cases use a readable name. A copy opened from disk links to the live site. */
export function shareLink({ scenario, time, compare }: View, page: string) {
  const query = new URLSearchParams()
  if (scenarios.includes(scenario)) query.set('case', slug(scenario))
  else query.set('run', encode(JSON.stringify(scenario)))
  query.set('t', String(time))
  if (compare) query.set('view', 'compare')
  return (/^https?:/.test(page) ? page.split('#')[0] : site) + '#' + query
}

/** Null without a case in the link. Throws a readable error for a damaged one. */
export function readLink(hash: string): View | null {
  const query = new URLSearchParams(hash.replace(/^#/, ''))
  const name = query.get('case')
  const run = query.get('run')
  if (name === null && run === null) return null
  let scenario = scenarios.find((s) => slug(s) === name)
  if (run !== null) {
    try {
      scenario = validateScenario(JSON.parse(decode(run)))
    } catch {
      throw Error('This link is incomplete or damaged. Ask for a new one.')
    }
  }
  if (!scenario) throw Error('This link names a case that does not exist.')
  const time = Number(query.get('t') ?? 0)
  return {
    scenario,
    time: Number.isFinite(time) ? Math.min(scenario.duration, Math.max(0, Math.floor(time))) : 0,
    compare: query.get('view') === 'compare',
  }
}
