import { readFileSync, statSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { simulate } from '../src/engine/index.ts'
import { explore } from '../src/lab/explore.ts'
import { analyze } from '../src/lab/report.ts'
import { scenarios } from '../src/lab/scenarios.ts'
import type { Scenario } from '../src/model.ts'
import { validateScenario } from '../src/validate.ts'

const help = `Quorum Lab · Node.js 24+

  node scripts/cli.ts list
  node scripts/cli.ts replay <scenario> [--mode raft|unsafe]
  node scripts/cli.ts compare <scenario>
  node scripts/cli.ts search [--seed 45] [--budget 50]
  node scripts/cli.ts verify [scenario ...]

A scenario can be a built-in ID or a path to a JSON file.
Add --json for machine-readable output. Search prints a replayable scenario.
Verify without arguments checks the built-in cases, including the unsafe control.`

const catalog = scenarios.map(scenario => ({
  id: scenario.name.toLowerCase().replaceAll(' ', '-'),
  scenario,
}))

function load(input: string): Scenario {
  const found = catalog.find(item => item.id === input)
  if (found) return validateScenario(found.scenario)
  const file = statSync(input, { throwIfNoEntry: false })
  if (!file?.isFile()) throw new Error(`Unknown scenario "${input}". Run list for the built-in IDs.`)
  if (file.size > 128 * 1024) throw new Error('Scenario file exceeds 128 KiB')
  return validateScenario(JSON.parse(readFileSync(input, 'utf8')))
}

function replay(scenario: Scenario) {
  return analyze(scenario, simulate(scenario))
}

function summary(report: ReturnType<typeof replay>): string {
  const {
    name, seed, mode, size, quorum, committed, writes, latencyMs,
    leadersElected, packetsDropped, packetsSent, conflict, findings, violations, passed,
  } = report
  const ms = (n: number | null) => n === null ? '—' : `${n} ms`
  const node = (n: number) => String.fromCharCode(n + 65)
  const lines = [
    `${name} · ${mode} · quorum ${quorum}/${size} · seed ${seed}`,
    `  ${leadersElected} elections won · ${packetsDropped}/${packetsSent} packets dropped`,
    `  ${committed}/${writes.length} writes committed · p50 ${ms(latencyMs.p50)} · p95 ${ms(latencyMs.p95)}`,
    ...writes.map(w =>
      `  ${String(w.at).padStart(5)} ms  ${w.key}=${w.value}  ${w.status}${w.latency === null ? '' : ' in ' + ms(w.latency)}`),
    passed ? '  No safety failures observed' : '  Safety failure',
    ...findings.map(f => `  ${ms(f.at)} · ${f.rule} · ${f.detail}`),
  ]
  if (!findings.length) lines.push(...violations.map(v => `  ${ms(v.at)} · ${v.detail}`))
  if (conflict) {
    const { left, right } = conflict
    lines.push(`  Index ${left.index} · ${left.key} · ${node(left.node)} committed ${left.value} at ${ms(left.at)} and ${node(right.node)} committed ${right.value} at ${ms(right.at)}`)
  }
  return lines.join('\n')
}

function main() {
  const { values, positionals: [command, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      mode: { type: 'string' },
      seed: { type: 'string' },
      budget: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help || !command || command === 'help') return console.log(help)
  if (values.mode !== undefined && (command !== 'replay' || !['raft', 'unsafe'].includes(values.mode))) {
    throw new Error('Only replay supports --mode raft or --mode unsafe')
  }
  if (command !== 'search' && (values.seed !== undefined || values.budget !== undefined)) {
    throw new Error('Only search supports --seed and --budget')
  }
  if (['list', 'search'].includes(command) && args.length) throw new Error(`${command} takes no scenario`)
  if (['compare', 'replay'].includes(command) && args.length !== 1) {
    throw new Error(`${command} requires exactly one scenario`)
  }
  const json = (data: unknown) => console.log(JSON.stringify(data, null, 2))
  switch (command) {
    case 'list':
      if (values.json) return json(catalog)
      for (const { id, scenario } of catalog) {
        console.log(`${id.padEnd(22)} ${scenario.mode.padEnd(8)} ${scenario.size} nodes · ${scenario.duration} ms`)
      }
      break
    case 'replay': {
      const scenario = load(args[0])
      if (values.mode === 'raft' || values.mode === 'unsafe') scenario.mode = values.mode
      const report = replay(scenario)
      if (values.json) return json(report)
      console.log(summary(report))
      break
    }
    case 'compare': {
      const s = load(args[0])
      const raft = replay({ ...s, mode: 'raft' })
      const unsafe = replay({ ...s, mode: 'unsafe' })
      if (values.json) return json({ raft, unsafe })
      console.log([summary(raft), summary(unsafe)].join('\n\n'))
      break
    }
    case 'search': {
      const seed = Number(values.seed ?? 45)
      const budget = Number(values.budget ?? 50)
      const result = explore(seed, budget)
      if (!result) {
        process.exitCode = 1
        if (values.json) return json(null)
        return console.log(`No conflicting writes found in ${budget} attempts with seed ${seed}.`)
      }
      if (values.json) return json(result.scenario)
      console.log(`Found a conflict after ${result.attempts} attempt(s) with search seed ${seed}.\n`)
      console.log(summary(replay(result.scenario)))
      console.log('\nReplayable scenario')
      json(result.scenario)
      break
    }
    case 'verify': {
      const ids = args.length ? args : catalog.map(item => item.id)
      const checks = ids.map(id => {
        const report = replay(load(id))
        const expectConflict = !args.length && report.mode === 'unsafe'
        const ok = expectConflict
          ? !!report.conflict && !!report.findings.length && !!report.violations.length
          : report.passed
        return { id, expectConflict, ok, report }
      })
      if (checks.some(check => !check.ok)) process.exitCode = 1
      if (values.json) return json(checks)
      for (const { id, ok, expectConflict, report } of checks) {
        console.log(`${ok ? 'PASS' : 'FAIL'}  ${id}${expectConflict ? ' (conflict expected)' : ''}`)
        if (!ok) console.log(summary(report))
      }
      break
    }
    default:
      throw new Error(`Unknown command "${command}". Run with --help to see the options.`)
  }
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 2
}
