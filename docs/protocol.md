# How a write survives a partition

Run [Leader isolation](../examples/leader-isolation.json) with `node scripts/cli.ts replay leader-isolation`. At 4,100 ms, two nodes believe they lead the cluster. A leads term 1 and D leads term 2. Raft permits this overlap. Its election safety rule limits leadership to one node **per term**, as described in [Ongaro and Ousterhout, Figure 3](https://raft.github.io/raft.pdf#page=5).

| Virtual time | What happens |
| --- | --- |
| 3,000 ms | A and B lose contact with C, D and E. |
| 3,307 ms | D wins term 2 and appends a no-op at index 4. |
| 3,900 ms | A accepts `region=south` at index 4. Only A and B can store it, and commitment requires three replicas. Their commit index stays at 3 and their stored region remains `west`. |
| 4,867 ms | D commits `region=north` at index 5 with a majority. |
| 7,600 ms | The network heals. A steps down at 7,635 ms. A and B replace their uncommitted suffixes with D's history, starting at index 4. |

## Virtual time

[`simulate`](../src/engine/index.ts) starts at zero and jumps to the next action, delivery or timer through the inclusive end of the run. At each millisecond with work to do, it runs these steps in order.

1. Execute scheduled actions in file order.
2. Deliver due packets in send order. A heartbeat arriving at the election deadline can prevent the election.
3. Fire remaining expired timers in ascending node ID order.
4. Record the initial frame or a changed peer or network state. Each frame shows the end of that millisecond.

[`random.ts`](../src/engine/random.ts) gives each server a seeded timer stream. Separate streams drive packet delay and loss. [The network](../src/engine/network.ts) starts with 35 ms one-way delay and zero random loss. Each send samples ±25% jitter, rounded to a whole millisecond with a minimum of one. Changing delay or loss affects future sends.

A partition cancels in-flight packets across the new cut. A crash cancels packets addressed to that node. Its earlier outbound messages can still arrive. Healing removes the cut and leaves dropped packets lost. A packet's `end` is its scheduled arrival time, even for a drop or an arrival beyond the run.

## Reading a packet

The [packet trace](../src/model.ts) summarizes each message when it leaves the sender. A vote request shows the candidate's last index and term. A ballot records the decision. An append shows the entry count or heartbeat, the preceding index and term, and the leader's commit index. A reply identifies the matched prefix or rejected probe.

For rewind, `dropped` describes the final outcome. Show the reason only once the playhead reaches `dropAt`. A packet sent at 100 ms and cut off at 120 ms is still in flight at 110 ms. The first cancellation fixes the time and cause. When several conditions apply at send time, the trace reports an offline receiver first, then a partition, then random loss.

## Elections and replication

[`Replica`](../src/engine/replica.ts) implements the server rules in [Figure 2](https://raft.github.io/raft.pdf#page=4). Followers and candidates draw election timeouts of 300–600 ms. On expiry a server advances its term, votes for itself and requests votes. A voter compares the last log term first, then length, and can support only one candidate in a term. Any higher-term message causes a server to adopt that term and follow.

A leader sends append requests on election, on each accepted write and every 100 ms. Each request identifies the preceding log index and term. On a mismatch the leader backs up its probe and retries. The follower replaces entries from the first conflict and preserves matching entries beyond a short request. [Figure 7](https://raft.github.io/raft.pdf#page=7) illustrates divergent logs.

The leader counts its own log and each peer's confirmed prefix once. It advances commitment by counting replicas only for a current-term entry. Earlier entries commit along with it. [Figure 8](https://raft.github.io/raft.pdf#page=8) explains the danger of counting older entries directly. The [initial no-op](https://raft.github.io/raft.pdf#page=13) lets a new leader commit inherited work during idle periods. Followers apply the advertised commit only through the prefix confirmed by that request.

## Model boundaries

- Membership stays fixed at 3, 5 or 7. Raft requires `floor(n / 2) + 1` votes or replicas. The [unsafe experiment](experiments.md) lowers both thresholds by one. A replica refuses attempts to overwrite applied entries and records a violation.
- [Writes](../src/model.ts) arrive directly at their target. Without a target, the simulator chooses the live leader with the highest term, breaking ties by lowest ID. There is no client network, retry loop or read protocol.
- Recovery preserves term, vote, log, commit count and applied key-value state in memory. A restarted node begins as a follower. The model omits disk faults, log compaction and Byzantine behavior.
- [The monitor](../src/engine/monitor.ts) records violations as the protocol runs. [The independent auditor](audit.md) checks recorded frames. Neither can prove safety across untested schedules.
