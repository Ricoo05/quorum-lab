# Auditing a run

In **Conflicting commits**, nodes A and C lead the same term on opposite sides of a partition. The first alarm concerns the election. The later **Committed prefix** finding is stronger. At index 2 one machine has applied `region=west` while another has applied `region=east`. These two conclusions come from separate checks.

## Evidence

[`audit(trace)`](../src/audit.ts) reads immutable frames in order. It ignores packet delivery flags and the engine's narrative events. Each result contains the virtual time in milliseconds, the rule, a description and the zero-based IDs of the peers involved. The auditor reports only the earliest witness for each rule. A second failure of that rule may also have occurred.

The first five checks follow the properties in [Ongaro and Ousterhout, Figure 3](https://raft.github.io/raft.pdf#page=5). The rest check this simulator's persistence and application model.

| Rule | Evidence that triggers a finding |
| --- | --- |
| Election safety | Two different nodes held leadership in the same term, even at different times. |
| Leader append-only | While leading continuously in a term, a peer lost or changed an earlier log entry. |
| Log matching | The same index and term identified different commands or different preceding histories. |
| Leader completeness | A higher-term leader lacked an entry known to have committed in a lower term. |
| Committed prefix | Two observations applied different entries at the same index, even if the final key values agree. |
| Persistent term | A node's term decreased. |
| Persistent vote | A node changed or cleared a recorded vote within one term. |
| Commit index | A commit count decreased, fell outside the log or was fractional. |
| Log order | An entry's term was nonpositive, preceded by a larger term or greater than the node's current term. |
| Applied state | Replaying the committed writes, starting from any snapshot, did not reproduce the peer's stored keys and values. |
| Snapshot contents | A snapshot moved backwards, covered an index nobody was seen to commit, ended in the wrong term, or differed from replaying the committed entries. |

**Term ordering matters.** A term-one entry can first commit in term three. A term-two leader might legitimately lack that entry. For each index, the checker retains the lowest term in which a peer was observed to have committed it. It compares that observation with higher-term leaders seen both before and after the commit became visible.

**Prefix identity matters.** The checker stores one snapshot per observed pair of index and entry term. It compares the entire entry and the preceding term. Equal predecessor terms refer to a pair already checked at the preceding index. That lets the auditor check the prefix inductively without comparing every pair of logs.

**Discarded entries.** Compaction removes evidence from a peer, so the checker keeps the committed entries it saw earlier. It replays them against every new snapshot. Finishing a snapshot takes at least one later millisecond, which means its entries always appear in a frame first.

**Limits.** Only the states captured at the end of a virtual millisecond are visible. A transient transition between two such observations may be invisible. The auditor assumes complete, unmodified frames and checks consistency of the observed state. It cannot reconstruct the precise votes or acknowledgements that caused a transition. A clean sample leaves untested schedules open.

## Reproducing a fault

From the project root on Node 24 or later, run these commands without a build step.

```sh
node scripts/stress.ts               # 100 schedules, starting at seed 1
node scripts/stress.ts 10000         # 10,000 schedules
node scripts/stress.ts 1 41          # only seed 41
node scripts/stress.ts --scenario 41 > seed-41.json
node scripts/stress.ts --scenario 41 --compact > seed-41-compact.json
node scripts/cli.ts replay seed-41.json
node --test tests/audit.test.ts
```

Import the exported JSON in the browser to inspect the same schedule. The generator uses a separate random stream from the simulated network. Every three consecutive seeds cover clusters of 3, 5 and 7. The runner accepts 1–100,000 schedules in one call with seeds from 1 through 2,147,483,647.

Each schedule mixes writes, crashes, restarts, partitions, packet loss and variable delay. Every schedule runs twice, first with whole logs and then compacting after 1 to 6 entries and keeping 0 to 3. Actions may share a timestamp. Once faults stop, the runner restarts unavailable nodes, heals links, restores default timing and submits a probe four virtual seconds later. It reports how often every peer applied that probe within another two seconds. That recovery statistic is descriptive. Only safety findings or execution errors fail a valid run, since an election can take longer than the probe deadline.

The [tests](../tests/audit.test.ts) include hand-built broken histories with empty packet and event streams, benign histories that resemble violations and a replay of the unsafe experiment with all engine reports removed.
