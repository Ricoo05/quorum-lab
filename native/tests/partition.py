"""Cut and degrade Raft links between live processes. Needs Linux, root and iptables.

Each replica sends from a fixed UDP port, so a firewall rule can drop one
direction of one link. Clients and gateways keep using TCP. A leader that has
lost its followers therefore stays reachable, which is the dangerous case.
"""
import argparse
import random
import subprocess
import tempfile
from collections import Counter
from itertools import permutations
from pathlib import Path

import gray
from cluster import Cluster, NODES, SHARDS, TRANSIENT, VOTERS, key_for, parallel, require
from history import self_test

CHAIN = "QUORUM_LAB"


def rules(*args, check=True):
    return subprocess.run(["iptables", "-w", *map(str, args)], check=check, capture_output=True).returncode


class Links:
    """Drop rules live in their own chain, which is always removed at the end."""
    def __init__(self, cluster):
        self.base = cluster.base
        self.dropped = 0

    def __enter__(self):
        self.__exit__()
        rules("-N", CHAIN)
        rules("-I", "INPUT", "-i", "lo", "-p", "udp", "-j", CHAIN)
        return self

    def __exit__(self, *_):
        rules("-D", "INPUT", "-i", "lo", "-p", "udp", "-j", CHAIN, check=False)
        rules("-F", CHAIN, check=False)
        rules("-X", CHAIN, check=False)

    def port(self, node, shard):
        return self.base + 100 + 10 * node + shard

    def cut(self, shard, pairs):
        for a, b in pairs:
            rules("-A", CHAIN, "-p", "udp", "--sport", self.port(a, shard),
                  "--dport", self.port(b, shard), "-j", "DROP")

    def lose(self, fraction):
        rules("-A", CHAIN, "-p", "udp", "--dport", f"{self.base + 100}:{self.base + 160}",
              "-m", "statistic", "--mode", "random", "--probability", fraction, "-j", "DROP")

    def heal(self):
        """Remove every rule. A rule that never matched would make the test meaningless."""
        listing = subprocess.run(["iptables", "-w", "-nvxL", CHAIN], check=True, capture_output=True, text=True)
        self.dropped += sum(int(row.split()[0]) for row in listing.stdout.splitlines()[2:])
        rules("-F", CHAIN)


def isolated_leader(cluster, links, rounds):
    """The majority moves on. The reachable old leader must not confirm anything alone."""
    replaced = 0
    for i in range(rounds):
        shard = i % len(SHARDS)
        key = key_for(shard, f"cut-{i}")
        leader = cluster.settle()[shard]
        others = [n for n in VOTERS[shard] if n != leader]
        cluster.call(leader, gray.put(key, "old"))
        outbound = [(leader, n) for n in others]
        inbound = [(n, leader) for n in others]
        # Both directions, then each one alone. Hearing only half of the
        # conversation must not let either side keep a stale leader.
        links.cut(shard, [outbound + inbound, outbound, inbound][i % 3])
        new, _ = cluster.call(others[0], gray.put(key, "new"))
        for reply in parallel(4, lambda _: cluster.rpc(leader, dict(op="get", key=key)), range(4)):
            if reply["status"] not in TRANSIENT:
                require((reply["version"], reply["value"]) == (new["version"], "new"),
                        f"Cut-off leader N{leader} served {reply} after {new}")
        before = links.dropped
        links.heal()
        require(links.dropped > before, "The firewall rules matched no packets")
        replaced += cluster.settle()[shard] != leader
        cluster.verify({key: (new["version"], "new")})
    return replaced


def lossy_histories(cluster, links, rounds, seed):
    """Random concurrent histories while links fail and packets disappear."""
    calls, faults = 0, Counter()
    for i in range(seed, seed + rounds):
        rng = random.Random(i)
        shard = i % len(SHARDS)
        links.lose(rng.choice([0.05, 0.2, 0.4]))
        # One direction of one link stays down. A majority can still talk.
        links.cut(shard, [rng.choice(list(permutations(VOTERS[shard], 2)))])
        # Cluster.settle needs every replica to agree, so repair before the final check.
        settle, first = cluster.settle, [True]

        def healing():
            if first:
                first.clear()
                return None
            links.heal()
            return settle()

        cluster.settle = healing
        try:
            count, seen = gray.chaos(cluster, i)
        finally:
            cluster.settle = settle
            links.heal()
        calls += count
        faults += seen
        cluster.settle()
    return calls, faults


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("binary", type=Path)
    parser.add_argument("--rounds", type=int, default=15)
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args()
    self_test()
    with tempfile.TemporaryDirectory() as data:
        cluster = Cluster(args.binary.resolve(strict=True), data)
        with Links(cluster) as links:
            try:
                cluster.start(NODES)
                replaced = isolated_leader(cluster, links, args.rounds)
                print(f"Cut off {args.rounds} leaders and replaced {replaced}. None served old data.", flush=True)
                calls, faults = lossy_histories(cluster, links, args.rounds, args.seed)
                print(f"Checked {args.rounds} histories, {calls} calls, with 5-40% loss, "
                      f"a broken link and {dict(faults)}. Dropped {links.dropped} packets.")
            finally:
                cluster.kill(list(cluster.live))
