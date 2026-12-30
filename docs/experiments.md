# Experiments

The CLI runs on Node.js 24 or newer using the same TypeScript simulator and [JSON examples](../examples) as the browser. Run these commands from the repository root. There are no npm dependencies for headless runs.

## Reproduce conflicting commits

```sh
node scripts/cli.ts compare conflicting-commits
```

The [schedule](../examples/conflicting-commits.json) separates A and B from C, D and E at startup. The two clients write different values to the same key. Each request explicitly targets a node so changing the quorum keeps both client destinations fixed.

| Virtual time | Event in this run | Raft, 3 votes | Unsafe, 2 votes |
| --- | --- | --- | --- |
| 1,900 ms | Client asks A for `region=west` | Rejected | Committed at 1,975 ms |
| 2,700 ms | Client asks C for `region=east` | Committed at 2,775 ms | Committed at 2,766 ms |

Each elected leader begins with a no-op at index 1. With the smaller threshold, A and C both lead in term 1 and apply different commands at **index 2**. Two writes to a key at different indexes would be ordinary updates. Here the replicas disagree on what a single position means.

`compare` runs both modes with the same inputs and initial random seed. Message counts and timing can change as the two executions diverge. The unsafe variant deliberately reduces both the election and replication thresholds by one vote. It is a teaching control.

## Find a case from a seed

```sh
node scripts/cli.ts search --seed 45 --budget 50 --json > witness.json
node scripts/cli.ts compare witness.json
node scripts/cli.ts replay witness.json --mode raft
```

You can also import the generated JSON into the browser. The **search seed** selects a sequence of candidate schedules. The **simulation seed** stored in the exported file controls the election timers, packet delays and loss during one replay. Keep the file and the source revision together for reproducibility.

1. Sample a five- or seven-node cluster, network delay and loss, a partition, and an optional crash. Probe the two groups for leaders with equal log lengths.
2. Address different writes to those leaders and replay the entire schedule. Keep a case only if separate nodes commit different client values at the same key and log index, and the Raft replay passes the safety checks.
3. Remove one action at a time, restarting the scan whenever the witness still holds. The final schedule has no removable single action under this criterion. Times, node IDs and the seed are held fixed. Another schedule could be shorter.

The budget counts proposed schedules. Probes, control runs and reduction replays are additional work. A search with no result says only that this bounded search found none. The search targets the deliberately weakened quorum rule.

## Replay and verify

```sh
node scripts/cli.ts list
node scripts/cli.ts replay leader-isolation
node scripts/cli.ts replay examples/quorum-loss.json --json
node scripts/cli.ts verify
node scripts/cli.ts verify leader-crash examples/packet-storm.json
```

| Example | What to inspect |
| --- | --- |
| [Leader isolation](../examples/leader-isolation.json) | At 3,900 ms, A appends `region=south`. A cannot commit it, and the entry disappears on repair. |
| [Leader crash](../examples/leader-crash.json) | One request targets the stopped leader. A later request for the same value succeeds with a distinct request ID. |
| [Quorum loss](../examples/quorum-loss.json) | Three of seven peers stay online. The pending write commits only after a fourth peer returns. |
| [Packet storm](../examples/packet-storm.json) | Delay and loss disrupt elections. Restoring the network allows fresh writes to commit. |
| [Snapshot catch-up](../examples/snapshot-catch-up.json) | E returns after the entries it needs were compacted, and installs a snapshot. |
| [Conflicting commits](../examples/conflicting-commits.json) | The reduced threshold lets two isolated groups independently commit different values. |

Each request ID is its one-based position in the action list, including faults. A write is **committed** when any replica first applies it, **rejected** if routing or the recipient explicitly declines it, and **uncommitted** otherwise at the end of the run. A discarded write can stay uncommitted forever. Latencies measure virtual milliseconds from issue to first observed commit. The p50 and p95 use nearest ranks on committed writes only and are null with no samples.

Safety is evaluated separately from availability. A run that never elects a leader can pass [safety checks](audit.md). The report includes simulator violations, independently audited findings and the first detected same-key value conflict.

| Command | Exit 0 | Exit 1 |
| --- | --- | --- |
| `list`, `replay`, `compare` | Report generated | — |
| `search` | Witness found | Budget exhausted, JSON output is `null` |
| `verify` without arguments | Safe examples pass and the unsafe example exposes its expected conflict | Any check missed its expectation |
| `verify` with IDs or paths | All supplied cases pass the safety checks | Any supplied case fails, including a deliberate failure |

Invalid input exits with status 2. Add `--json` to any command for structured output. To use npm, run `npm run lab -- list` or `npm run --silent lab -- search --json` when redirecting output.

## Write a scenario

Start from a file in [examples](../examples). The parser accepts version 1 and requires a name of 1–80 characters, an integer seed of 1–2,147,483,647, size 3, 5 or 7, mode `raft` or `unsafe`, duration of 1,000–30,000 ms and up to 100 actions. The optional `compactAfter` (1–100) turns on [log compaction](protocol.md#log-compaction) once that many committed entries accumulate. With it, `keepEntries` (0–100, default 0) leaves that many recent entries out of each snapshot. The CLI accepts files up to 128 KiB.

Each action has an integer `at` in milliseconds between zero and the duration, inclusive. List them in chronological order. At equal times, actions run in file order before packet deliveries and timers. Node IDs start at zero, so A is 0 and B is 1.

| Type | Additional fields | Effect |
| --- | --- | --- |
| `write` | `key`, `value`, optional `target` | Request a key update. Omitting the target routes to a live leader in the highest term. |
| `crash`, `restart` | `node` | Stop or recover one replica with its persistent state. |
| `partition` | `group` | Split the listed nodes from the remaining peers, replacing any previous partition. Both groups must be nonempty. |
| `heal` | None | Remove the partition. Delay, loss and stopped nodes are unchanged. |
| `network` | `latency`, `loss` | Set the nominal one-way delay in ms (1–500) and drop percentage (0–100) for future packets. Both are integers. |

Keys begin with an ASCII letter and may contain letters, digits, dots, underscores and hyphens, up to 24 characters. Values are nonblank strings up to 40 characters. See the [validator](../src/validate.ts) for the exact accepted fields.
