# Quorum Lab

[![Verify Quorum Lab](https://github.com/Ricoo05/quorum-lab/actions/workflows/verify.yml/badge.svg)](https://github.com/Ricoo05/quorum-lab/actions/workflows/verify.yml)

**Which orders can still commit when two servers fail?** Quorum Lab is a sharded key-value store in Rust and C++17 with a browser lab for exploring Raft. Run five processes, stop their leaders, retry conditional writes and check the recovered data against each replica.

**[Try System design](https://ricoo05.github.io/quorum-lab/#system)** · [Run the cluster](native/README.md) · [Architecture and tradeoffs](docs/system-design.md) · [Test results](native/evidence.json) · [Offline app](https://github.com/Ricoo05/quorum-lab/raw/refs/heads/main/offline/Quorum-Lab.html)

![Replica placement for order/1842 with one voter down, the measured failure matrix and native benchmark](docs/system.png)

## Break a quorum

In **System design**, enter `order/1842`. Its three voters are N3, N4 and N5. Stop N4. All five shards still have a majority. Stop N3 as well. S1 and S2 now refuse writes while the other three shards can progress. Click a matrix cell to explore another pair.

The online app runs a placement model and includes a recorded five-process test report. **Export JSON** downloads the measured data. No backend or account is needed to explore the lab. To exercise the database, run the native binary locally.

## Run the native store

With Rust, a C++17 compiler, SQLite development files, protoc and Python installed, run

```sh
git clone https://github.com/Ricoo05/quorum-lab.git
cd quorum-lab/native
cargo build --release --locked
python3 tests/demo.py --shell
```

The driver creates a temporary cluster, kills an elected leader, retries a reservation and checks every copy. Enter `1 {"op":"get","key":"order/1842"}` to read the order through node 1. Enter `quit` to clean up. The [native guide](native/README.md) covers persistent runs and the JSON protocol.

| Layer | Implementation |
| --- | --- |
| [Gateway](native/src/gateway.rs) | UTF-8 key routing, leader hints, one-hop forwarding, bounded admission and timeouts |
| [Replication](native/src/replica.rs) | Five independent raft-rs groups, three voters each, Protobuf over loopback UDP |
| [Storage](native/storage/engine.cpp) | C++17 and SQLite WAL, transactional log replacement, version checks and persistent request receipts |
| [Failure tests](native/tests/README.md) | Process kills, replica recovery, concurrent register histories and oversized batch regression |

### What passed

- All **15 single and paired process outages** matched the expected quorum on all five shards. The test verified 886 tracked keys on all three replicas after a full restart.
- One of eight competing conditional writes succeeded. Retrying earlier requests preserved both successes and conflicts.
- A separate history checker found valid sequential explanations for 150 concurrent histories covering 1,950 logical operations and 22 leader kills.
- Freezing nodes instead of killing them exposed two gateway bugs that every kill test had missed. [Both are fixed](docs/system-design.md#gray-failures) and have regression tests.
- Cutting and degrading real Raft links produced no stale read or lost write in 60 further histories with up to 40% packet loss.
- In [one short run](native/evidence.json) on one host, eight clients issued 800 writes at 3,199 writes/s with 3.54 ms p95 latency. [See the measurement limits](docs/system-design.md#capacity-and-tradeoffs).

The native cluster trusts local processes, uses fixed membership and retains its log and receipts. The simulator below supports additional experiments, including snapshot transfer and deliberately incorrect voting rules.

## Rewind a Raft election

**[Open the simulator](https://ricoo05.github.io/quorum-lab/)** · [Jump to the conflict](https://ricoo05.github.io/quorum-lab/#case=conflicting-commits&t=3000&view=compare) · [Protocol](docs/protocol.md) · [Experiments and CLI](docs/experiments.md) · [Safety checks](docs/audit.md)

The simulator, system model, report, icons and fonts are embedded in `offline/Quorum-Lab.html`. Open it in a browser even without a network connection.

![Quorum Lab showing server A replicating two writes across five nodes, a timeline and the event log](docs/simulator.png)

## Try a split in one minute

1. In **Leader isolation**, press Play. At 3 seconds A and B lose contact with C, D and E.
2. Pause near 5 seconds. Inspect A and D. A still leads term 1, while D has won term 2. The old leader takes a write for `region=south` but cannot reach a third replica.
3. Advance past 7.6 seconds. A steps down. Its uncommitted write disappears when the logs reconcile. All five replicas eventually apply `region=north`.
4. Open **Fault finder**, select **Find conflict**, then **Compare runs**. The same schedule now runs under two voting rules with a synchronized clock.

Use Space to play or pause and the arrow keys to step between events when the page has focus. Select a timeline marker to seek to a scheduled action. Click the network statistics under the diagram to inspect individual packets, including when and why each drop occurred.

## Why the threshold matters

In the [five-node counterexample](examples/conflicting-commits.json), the unsafe variant accepts two votes for leadership and two replicas for commitment. Two disjoint groups can now make decisions at the same log index.

| Request | Raft majority, 3 of 5 | Unsafe threshold, 2 of 5 |
| --- | --- | --- |
| A receives `region=west` at 1,900 ms | Rejected | Committed at index 2 at 1,975 ms |
| C receives `region=east` at 2,700 ms | Committed at index 2 at 2,775 ms | Committed at index 2 at 2,766 ms |

The conflict is the shared index. A later write at a different index could legitimately change the value. The search keeps cases where distinct values commit to the same key and index and the majority replay passes. It then removes unnecessary actions one at a time.

![A seven-node case generated from search seed 45, with a safe run at left and contradictory commits at right](docs/comparison.png)

## What happens when the log is thrown away

Real servers cannot keep every entry forever. In [Snapshot catch-up](https://ricoo05.github.io/quorum-lab/#case=snapshot-catch-up&t=5300), four servers replace old entries with a snapshot while E is offline. When E returns, the entry it needs no longer exists, so the leader sends the snapshot instead. Keeping even one recent entry spares servers that are only slightly behind. In a [measured workload](docs/protocol.md#keeping-recent-entries) with 5% packet loss, it cut snapshots sent from 4.26 to 0.01 per run. The [protocol guide](docs/protocol.md#log-compaction) explains each design choice and its cost.

## Build your own case

Use **Scenario settings** to set a seed, pick 3, 5 or 7 nodes, turn on log compaction, and edit or clear the schedule. **Inject fault** can isolate a group, crash or restart servers, change latency and packet loss, or heal a partition. **Write data** can target an individual node. Editing at the playhead preserves later scheduled actions. Undo and redo retain up to 30 edits in the open tab.

**Export** saves the input program as JSON. **Import** replays it in the same build. **Run report** exports the measured results or the full trace, including node snapshots and packets. **Share** copies a link that reopens the current run, including your edits, at the same millisecond. The run travels in the part of the link after `#`, which browsers do not send to the server. Share or export before reloading the app to keep your changes.

### Run from a terminal

The headless tools use Node.js 24 or later and need no package installation.

```sh
git clone https://github.com/Ricoo05/quorum-lab.git
cd quorum-lab
node scripts/cli.ts compare conflicting-commits
node scripts/cli.ts search --seed 45 --json > witness.json
node scripts/cli.ts compare witness.json
node scripts/cli.ts verify
```

Open `witness.json` with **Import** to inspect the generated case visually. The [experiment guide](docs/experiments.md) documents the JSON format, seed behavior and exit codes.

### Develop and test

```sh
npm ci
npm run check
npx playwright install chromium --only-shell
npm run test:browser
npm start
```

Open [127.0.0.1:4173](http://127.0.0.1:4173). The development server rebuilds on refresh. `npm run build` writes a self-contained `dist/index.html`. To test other engines, install them with `npx playwright install webkit firefox` and set `TEST_ENGINE` to `webkit` or `firefox` when running the browser suite.

Each push to `main` runs the full suite. If it passes, the [workflow](.github/workflows/verify.yml) publishes the verified offline build to the `gh-pages` branch, which serves the live demo. After changing the app, run `npm run build` and copy `dist/index.html` to `offline/Quorum-Lab.html`, since CI requires the two to match.

## How the simulator works

| Component | Responsibility |
| --- | --- |
| [Event loop](src/engine/index.ts) | Jumps between client actions, packet deliveries and election deadlines. Equal-time events have a fixed order. |
| [Replica](src/engine/replica.ts) | Handles votes, log matching, replication cursors, commitment, snapshots and recovery. |
| [Trace audit](src/audit.ts) | Checks eleven properties using recorded states independently of the engine’s event messages. |
| [Search](src/lab/explore.ts) | Generates partitions, discovers leaders, routes paired writes and reduces reproducible conflicts. |
| [Browser](src/ui/main.tsx) | Renders the same deterministic traces used by the CLI. Scrubbing looks up a snapshot without rerunning the protocol. |

The implementation follows the elections and replication rules in [Ongaro and Ousterhout’s Raft paper](https://raft.github.io/raft.pdf). This is a fixed-membership, in-memory simulation for experiments. It omits real storage, live RPCs, membership changes and the read protocol. The unsafe variant intentionally breaks quorum intersection.

## Simulator verification

The automated suite exercises all 81 distinct two-way partitions across the three supported cluster sizes, stale replies, voting, persistence, rollback protection, log compaction and independent checks on deliberately malformed histories. Browser tests run the distributable offline and compare its exported trace against the CLI engine.

A local run of `node scripts/stress.ts 100000` audited **14,236,222 frames** across **91,954,807 simulated packets** for seeds 1 through 100,000. It then replayed the same faults with log compaction, auditing 15,200,114 more frames and 126,887 snapshot installs. No safety violations were observed. Every replica applied the final recovery probe in each of these runs. The [audit guide](docs/audit.md) covers the limits of this evidence and how to reproduce a particular seed. Passing a finite set of schedules cannot prove protocol correctness.

The offline HTML embeds third-party license notices for React, Lucide, Geist and JetBrains Mono.
