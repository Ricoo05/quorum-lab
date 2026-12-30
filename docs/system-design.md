# Designing for partial failure

[Try the model](https://ricoo05.github.io/quorum-lab/#system) · [Run five processes](../native/README.md) · [Download the recorded results](../native/evidence.json)

An order service needs to reserve one order exactly once across client retries. Two workers can receive the same event. A worker can also time out just as the leader commits a reservation. Quorum Lab gives a single key an ordered history and persists the result of each write ID. It provides no transaction across separate orders.

## From a key to a quorum

```mermaid
flowchart TD
    C[Client] -->|JSON over TCP| G[Any Rust gateway]
    G --> H[Hash the key and select a shard]
    H -->|Local queue or one TCP hop| L[Shard leader]
    L -->|Persist proposal| A[(SQLite A)]
    L <-->|Raft over UDP| F[Follower B]
    L <-->|Raft over UDP| R[Follower C]
    F --> B[(SQLite B)]
    R --> D[(SQLite C)]
    L -->|Committed and applied| G
    G -->|Version and value| C
```

The [router](../native/src/gateway.rs) hashes the UTF-8 key with unsigned 32-bit FNV-1a modulo five. For example, `order/1842` maps to S2. A cached leader is a routing hint. Only the group's elected leader can propose an operation. A forwarded call terminates on the receiving node, preventing a redirect loop. The original gateway tries the three replicas in turn, and returns at most once to a leader that was only slow.

| Shard | Voters | If N1 and N2 fail |
| --- | --- | --- |
| S0 | N1 N2 N3 | Unavailable |
| S1 | N2 N3 N4 | Writable |
| S2 | N3 N4 N5 | Writable |
| S3 | N4 N5 N1 | Writable |
| S4 | N5 N1 N2 | Unavailable |

Every process hosts three independent groups. A majority requires two voters. Any two majorities in a group overlap, and Raft checks the candidate's log before granting a vote. One process failure leaves every group a majority. Two adjacent failures on the ring remove two shard majorities. Two nonadjacent failures remove one. Elections and catch-up require time. These predictions assume connectivity among survivors.

The [live matrix](https://ricoo05.github.io/quorum-lab/#system) contains measurements for all five singles and ten pairs. The browser calculates the effects of other combinations. Its separate simulator models one consensus group with a configurable schedule, including network partitions, snapshot transfer and a deliberately unsafe voting rule.

## Ownership and durability

Each [replica thread](../native/src/replica.rs) owns a TiKV raft-rs RawNode, a UDP socket, a log cache and one SQLite handle. The Raft library implements elections and log consensus. The surrounding code implements scheduling, routing, persistence, transport, application and recovery. Each process uses three SQLite files. The [Rust bridge](../native/src/storage.rs) copies results from the [C++17 engine](../native/storage/engine.cpp) before its borrowed buffers expire.

1. The leader proposes a serialized command. The waiter is indexed by term and log position. A different leader can reuse an uncommitted position in a newer term.
2. Every replica persists a Ready batch before sending its messages. The SQLite transaction replaces only an uncommitted suffix and updates term, vote and commit progress. An additional commit watermark from LightReady is persisted before application.
3. Committed entries apply in order. A second transaction advances the applied index, changes the value when appropriate and saves the receipt. Reads also occupy log positions so an isolated former leader cannot answer a fresh `get` using only its old local state.
4. The leader replies after local application. A follower may still be applying the committed entry. Only the diagnostic `peek` bypasses consensus.

| Crash point | Recovery behavior |
| --- | --- |
| Before durable log append | The client can retry. There is no positive acknowledgement from that append. |
| Appended but uncommitted | A later leader can retain or replace this suffix. |
| Commit durable, application incomplete | Restore term, vote, membership, log and applied index. Replay the committed gap. |
| Applied, response lost | Retry the same key, ID, value and condition. The stored receipt returns the original outcome. |
| Same ID with a changed payload | Reject with `id_reuse`. This also prevents a different condition from overwriting the original receipt. |

SQLite uses WAL, synchronous FULL and exclusive ownership. The tests stop processes, not machines. Surviving a power cut also depends on the drive honoring fsync. On macOS SQLite needs `PRAGMA fullfsync` to flush the drive's own cache, and this project does not set it, so the recorded Mac benchmark excludes that cost. Storage errors stop the process. Each file records its voter and group identity. Reopening an existing file as another voter fails. Losing a disk or restoring an inconsistent mix of files is outside the fault model.

## Bounded work and backpressure

Each node has separate TCP listeners for public and forwarded work. Each has 24 workers and 32 queue slots, and one shard may occupy at most 8 workers. The separate pools allow a remote request to make progress while public workers wait for forwarding. A group mailbox accepts 64 pending jobs and its proposal table caps outstanding replies at 128. A turn handles at most 64 incoming datagrams and 16 client jobs before flushing. The uncommitted proposal budget is 1 MiB per group.

The local request budget is 1.25 seconds from acceptance. Forwarded workers have their own budgets. A request that expires in the queue returns `unavailable`. A client timeout cannot cancel a replicated command. Peers use 25 ms ticks, a three-tick heartbeat and a randomized election timeout based on 20 ticks. A delayed disk write or scheduler pause can delay both. The UDP batch target is 6 KiB. Single entries may exceed the target. The public frame limit and canonical command bound keep these below the tested host's 9 KiB datagram limit.

For a base port B, public TCP listens at B + node, forwarded TCP at B + 10 + node, and Raft UDP at B + 100 + 10 × node + shard. All bind only to 127.0.0.1. A source address check rejects unexpected UDP peers. This assumes trusted local processes.

## Gray failures

A killed process closes its ports, so callers fail over at once. A frozen one still accepts connections and never answers. An early version passed every kill test and still broke in two ways when a node was paused with SIGSTOP.

| What broke | Cause | Fix |
| --- | --- | --- |
| Two gateways failed every request to a shard that still had two healthy replicas. | The gateway spent its whole 1.25 s on the first voter. When that voter was frozen, it never reached the others, and each retry began the same way. | Divide the remaining time among the untried replicas. The first request took 425 ms in a local run and later ones about 3 ms, because the gateway remembers which replica answered. |
| Under load, valid requests came back as `invalid`, and healthy shards stalled. | Requests for the broken shard held every worker. Others expired in the queue, and the expired read was reported as a malformed frame. | Cap each shard at a third of the workers. Two failed nodes block at most two shards, so a third stays free. Report expiry as `unavailable`, which tells the client to retry. |

Dividing the time has a cost. A leader that is slow but alive can receive the same command twice. The write ID makes the second copy harmless, but it still takes a log entry.

A partition is the other quiet failure. The old leader keeps its clients and loses its followers. Because every `get` goes through the log, it cannot answer alone. [The partition test](../native/tests/partition.py) drops real Raft packets to check this, including cuts in only one direction. A build altered to serve reads from the leader's local state fails that test.

## Capacity and tradeoffs

In the [recorded release run](../native/evidence.json), eight clients completed 800 conditional creates of 128-byte values in 250.11 ms. That gives **3,198.55 writes/s** over this short interval. Client latency was 2.451 ms at p50, 3.536 ms at p95 and 5.662 ms at p99. The first successful retry after one leader kill took 668.5 ms. These measurements include TCP setup and routing on one Mac. They represent a short burst and one failover sample. The [harness](../native/tests/README.md) explains the workload and sampling.

- **Hot key.** All updates to one key share one consensus order. Extra gateways cannot split that order. A real workload would need per-shard latency and traffic distributions before changing placement.
- **Write amplification.** Each 128-byte value has three copies plus the replicated command, receipts, indexes and WAL. A million such values require at least 384 MB of payload copies alone. Measure disk growth separately from logical payload.
- **Strong reads.** Logging every read simplifies the quorum boundary but consumes write capacity. A quorum-confirmed read index with a local apply barrier could reduce disk traffic.
- **Retention.** The native process restores the entire log into memory. Restarts get slower and disk use grows. Safe compaction would need durable snapshots covering values, receipts and membership, transfer to lagging followers and a well-defined retry window.
- **Scaling out.** Changing the modulus would move existing keys. A larger deployment would need a versioned shard map, fenced ownership transfer, safe membership changes and replica placement across failure domains.

## Operating the lab

Query `{"op":"metrics"}` through more than one node. Samples are local, counters reset at process restart, and the response is not a simultaneous cluster snapshot.

| Symptom | Check | Response |
| --- | --- | --- |
| One key returns unavailable | Map the key to voters and inspect each leader and term. | Restore a second intact voter, let the group elect, retry with the original ID. |
| Increasing rejected counts | Compare accepted and rejected deltas on each gateway. Check group pending counts. | Reduce parallelism, back off with jitter, distribute ingress. |
| Follower last index stalls | Compare leader last, follower last, send_errors and process state. | Check local ports, message size and storage errors. Run the catch-up regression. |
| Commit advances faster than applied | Inspect commit minus applied and storage latency. | Stop new load. Investigate disk pressure before restarting with the same files. |
| Uncertain result after disconnect | Check the original operation ID and condition. | Resubmit the exact write. A fresh ID can perform a second update. |

The process tests exercise crash and restart with intact local files. All 886 tracked keys were checked against each of their three replicas after a complete restart. A separate bounded history run checked 150 single-key histories, 1,950 logical calls and 22 leader kills. A longer local run added 360 histories with 11,160 calls, 826 kills and 833 freezes. Sixty of them also ran with 5–40% packet loss and a link cut in one direction. Passing these tests gives finite evidence. Independent host failures, partitions of client and forwarding traffic, power loss, sustained load, secure remote access and operational failover across zones remain untested.
