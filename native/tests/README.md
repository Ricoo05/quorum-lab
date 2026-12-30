# Five-process cluster checks

Run from `native/` with the node build dependencies installed. The harness
itself uses only the Python 3 standard library.

```sh
cargo build --locked
python3 tests/cluster.py --binary target/debug/quorum-node

cargo build --locked --release
python3 tests/cluster.py --binary target/release/quorum-node --full --output target/report.json
```

Each run probes loopback for a free port range and starts five child processes
in one temporary data directory. Restarts reuse those files. The harness kills
and reaps its children and removes the directory on exit, including assertion
failures. It writes the optional report only after all checks pass. If a run
fails, an existing report at that path still describes the previous run.

| Check | Quick run | Full run |
| --- | ---: | ---: |
| Clients competing for one conditional write | 4 | 8 |
| Reads racing an overwrite | 12 | 72 |
| Concurrent benchmark clients | 4 | 8 |
| Timed creates | 80 | 800 |
| Leader crash and retry | 1 | 1 |
| Outage sets | Nodes 1, then 1 and 2 | All 5 singles and 10 pairs |
| Simultaneous five-node restart | 1 | 1 |

## What a passing run establishes

- **Protocol boundaries.** Thirteen malformed frames or invalid commands must
  be rejected and counted. All gateways then receive the same 8,192-byte
  frame concurrently, with maximum-length UTF-8 fields. All five responses
  must identify the same successful write. A local read on a node outside
  the replica set must return `not_hosted`.
- **Compare and swap.** Clients start together with the same expected version.
  Exactly one wins. After an overwrite, retrying the original requests must
  return their original results, including conflicts. Reusing a winning ID
  with a different payload must fail. The same checks run after a full restart.
- **Concurrent reads.** Each round races three routed reads against one
  conditional overwrite. The observed version and complete 2,048-byte UTF-8
  value must match either the old or the new record. Once a new version has
  been acknowledged or observed, any subsequent read must see that version.
- **Leader crash.** The harness sends 12 creates to the leader of shard zero,
  sends another request, and kills the leader before reading the reply. It
  retries the same request through a survivor and sends 12 more creates.
  `first_success_ms` measures time from issuing the kill to receiving the
  successful retry. The server may or may not have processed the interrupted
  write. After rejoining, every replica must hold all 25 records and the
  retried request must still return the same version.
- **Loss of quorum.** For each set of killed processes, the harness probes
  all five shards concurrently. An independent placement calculation predicts
  which shards retain two of their three voters. These shards must accept a
  write and return the exact version and value on a routed read. A lone voter
  must return `unavailable` for both operations. A timed-out proposal may still
  commit after recovery. Once the nodes rejoin, the harness retries each
  unacknowledged write using its original ID and confirms the result with a
  routed read.
- **Recovery.** After each outage all replicas must agree on the leader, term
  and applied log tip, and each local copy of the acknowledged outage writes
  must match. After killing and restarting all five processes, the harness
  compares every benchmark, failover and successful outage record and the
  final concurrent overwrite against each of its three local replicas.
  `keys_verified` counts these distinct keys once each.

## Reading the benchmark

The timed phase uses fresh keys, 128-byte values and conditional creates with
expected version zero. It rotates both shard and ingress node. Each request
opens a new TCP connection. Client latency includes serialization, connection,
server time and any retry delays. Percentiles use nearest rank over completed
operations. Throughput divides acknowledged creates by total wall time,
including worker startup. A transient `busy` or `unavailable` response is
retried with the same ID and counted in `workload.retries`. Fault tests and
replica verification run outside the timed phase.

These measurements describe a single run on one machine. Disk, compiler
profile, scheduler and background load all affect the numbers. The full
matrix covers process loss with local disks intact. It does not simulate
independent host failures, power loss, disk corruption or arbitrary network
partitions, and it cannot prove correctness for every possible interleaving.

## Additional regression tests

`python3 tests/catchup.py target/release/quorum-node` stops a follower, writes 48 records including heavily escaped JSON and 2,048-byte values, and verifies every copy after rejoin. This catches a replication batch that exceeds the local UDP datagram ceiling. The original 24,000-byte target prevented catch-up on a host with a 9,216-byte limit.

`python3 tests/history.py target/release/quorum-node --rounds 150` runs four clients per key. Each makes three calls mixing reads, unconditional puts and conditional puts. A final read follows recovery. Every seventh round kills the shard leader. Clients contact surviving gateways and resolve transient replies within the same logical invocation. Seeds select keys, client routing and delays. Thread scheduling and elections vary.

For each key, the checker searches all legal next operations with memoization until it finds a sequential explanation or exhausts the choices. A response that precedes another invocation forces their order. The checker compares the status, complete value and version, allowing gaps in log positions. Self-tests require rejection of stale reads, invented values and two winners of a create-only race. This covers completed single-key calls with unique write IDs. The main harness tests duplicate receipts separately. Neither test proves linearizability for unbounded histories.

## Gray failures and partitions

```sh
python3 tests/gray.py target/release/quorum-node --rounds 20
sudo python3 tests/partition.py target/release/quorum-node --rounds 15
```

`gray.py` pauses processes with SIGSTOP. With each node frozen in turn, every
live gateway must write to every shard on its first request. A flood for two
shards without a majority must leave the other three writable, and must never be
answered `invalid`. Woken leaders are read through immediately. The final check
runs five clients against one key while nodes are randomly killed and frozen,
then looks for a valid sequential order.

`partition.py` needs Linux, root and iptables. It adds a `QUORUM_LAB` chain that
drops UDP packets between chosen replicas, in both directions or only one, and
removes the chain at the end. It fails if a cut matched no packets. Clients and
gateways use TCP and stay connected, so an old leader remains reachable. The
same random histories then run with 5–40% loss and one broken link direction.

The seed fixes each client's schedule. Process scheduling and random packet loss
still vary between runs, so a failure may need several attempts to reproduce.
