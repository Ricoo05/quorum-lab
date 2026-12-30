"""Gray failures: frozen processes keep their ports open but stop answering.

SIGKILL closes every socket, so callers learn about it immediately. SIGSTOP
models a long pause, an overloaded host or a stuck disk. A frozen leader also
wakes up believing that it still leads.
"""
import argparse
import json
import os
import random
import signal
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event
from time import monotonic_ns, perf_counter as clock, sleep

from cluster import Cluster, NODES, SHARDS, TRANSIENT, VOTERS, key_for, parallel, require
from history import linearizable, self_test


class Frozen:
    """Freeze nodes for the length of a block, and always wake them again."""
    def __init__(self, cluster, nodes):
        self.pids = [cluster.live[n].pid for n in nodes]

    def __enter__(self):
        for pid in self.pids:
            os.kill(pid, signal.SIGSTOP)

    def __exit__(self, *_):
        for pid in self.pids:
            os.kill(pid, signal.SIGCONT)


def put(key, token):
    return dict(op="put", key=key, id=token, value=token)


def elected(cluster, shard, down):
    """Wait for a live leader without contacting the frozen nodes."""
    voters = [n for n in VOTERS[shard] if n not in down]
    deadline = clock() + 10
    while clock() < deadline:
        views = [next(s for s in cluster.rpc(n, {"op": "status"})["shards"] if s["shard"] == shard)
                 for n in voters]
        if len({(v["leader"], v["term"]) for v in views}) == 1 and views[0]["leader"] in voters:
            return
        sleep(0.03)
    raise AssertionError(f"Shard {shard} elected no leader without {down}")


def reachable(cluster):
    """One frozen node leaves every shard a majority. Any live gateway must use it."""
    slowest = 0
    for frozen in NODES:
        gateways = [n for n in NODES if n != frozen]
        with Frozen(cluster, [frozen]):
            for shard in SHARDS:
                elected(cluster, shard, [frozen])
            for shard in SHARDS:
                for gateway in gateways:
                    start = clock()
                    reply = cluster.rpc(gateway, put(key_for(shard, "gray"), f"{frozen}-{gateway}"))
                    slowest = max(slowest, clock() - start)
                    require(reply["status"] == "ok",
                            f"N{gateway} could not reach shard {shard} with N{frozen} frozen: {reply}")
        cluster.settle()
    return slowest


def isolated(cluster):
    """A flood for shards without a majority must not take down the others."""
    down = [1, 2]
    blocked = [s for s in SHARDS if len(set(VOTERS[s]) - set(down)) < 2]
    healthy = [s for s in SHARDS if s not in blocked]
    totals = Counter()
    with Frozen(cluster, down):
        for shard in healthy:
            elected(cluster, shard, down)
        for gateway in [n for n in NODES if n not in down]:
            flood = [cluster.connect(gateway) for _ in range(24)]
            try:
                for i, sock in enumerate(flood):
                    key = key_for(blocked[i % len(blocked)], f"flood-{i}")
                    sock.sendall((json.dumps(put(key, f"f{gateway}")) + "\n").encode())
                sleep(0.05)
                for shard in healthy:
                    status = cluster.rpc(gateway, put(key_for(shard, "calm"), f"c{gateway}"))["status"]
                    require(status == "ok", f"Flood blocked healthy shard {shard} on N{gateway}: {status}")
                for sock in flood:
                    with sock.makefile("rb") as stream:
                        totals[json.loads(stream.readline(32768))["status"]] += 1
            finally:
                for sock in flood:
                    sock.close()
    require(set(totals) <= TRANSIENT, f"Valid requests without a quorum were answered {dict(totals)}")
    cluster.settle()
    return dict(totals)


def deposed(cluster, rounds):
    """Wake an old leader and immediately read through it. Old data is a violation."""
    answered = 0
    for i in range(rounds):
        shard = i % len(SHARDS)
        key = key_for(shard, f"deposed-{i}")
        leader = cluster.settle()[shard]
        survivor = next(n for n in VOTERS[shard] if n != leader)
        cluster.call(leader, put(key, "old"))
        with Frozen(cluster, [leader]):
            new, _ = cluster.call(survivor, put(key, "new"))
        replies = parallel(4, lambda _: cluster.rpc(leader, dict(op="get", key=key)), range(4))
        for reply in replies:
            if reply["status"] in TRANSIENT:
                continue
            answered += 1
            require((reply["version"], reply["value"]) == (new["version"], "new"),
                    f"Old leader N{leader} served {reply} after {new}")
    return answered


def chaos(cluster, seed):
    """Random writes and reads on one key while leaders are killed or frozen."""
    rng = random.Random(seed)
    shard = seed % len(SHARDS)
    key = key_for(shard, f"chaos-{seed}")
    cluster.settle()
    done = Event()

    def client(i, choices):
        calls, seen = [], 0
        for step, (kind, pause, gateway) in enumerate(choices):
            sleep(pause)
            token = f"{i}-{step}"
            cmd = dict(op="get", key=key) if kind == "get" else put(key, token)
            if kind == "cas":
                cmd["expected"] = seen
            start = monotonic_ns()
            while True:
                try:
                    reply = cluster.rpc(gateway, cmd)
                    if reply["status"] not in TRANSIENT:
                        break
                except (OSError, json.JSONDecodeError):
                    pass  # The gateway died or froze. Its outcome is unknown.
                require(monotonic_ns() - start < 3 * 10**10, "Unresolved operation")
                gateway = gateway % len(NODES) + 1
                sleep(0.01)
            calls.append(dict(start=start, end=monotonic_ns(), request=cmd, reply=reply))
            seen = reply["version"]
        return calls

    faults = Counter()

    def nemesis():
        while not done.is_set():
            node = rng.choice(VOTERS[shard])
            if rng.random() < 0.5:
                faults["frozen"] += 1
                with Frozen(cluster, [node]):
                    done.wait(rng.choice([0.05, 0.4, 1.2]))
            else:
                faults["killed"] += 1
                cluster.kill([node])
                done.wait(rng.choice([0, 0.2, 0.9]))
                cluster.spawn(node)
            done.wait(rng.choice([0, 0.05, 0.4]))

    plans = [[(rng.choice(["get", "put", "cas"]), rng.choice([0, 0.002, 0.05, 0.2]), rng.choice(NODES))
              for _ in range(6)] for _ in range(5)]
    with ThreadPoolExecutor(max_workers=6) as pool:
        # Draw every plan first, so that the seed fixes the client schedule.
        trouble = pool.submit(nemesis)
        try:
            clients = [pool.submit(client, i, plan) for i, plan in enumerate(plans)]
            history = [row for c in clients for row in c.result()]
        finally:
            done.set()
        trouble.result()
    cluster.settle()
    start = monotonic_ns()
    final, _ = cluster.call(1, dict(op="get", key=key), "ok" if any(
        row["reply"]["status"] == "ok" for row in history) else "missing")
    history.append(dict(start=start, end=monotonic_ns(), request=dict(op="get", key=key), reply=final))
    require(linearizable(history), f"Impossible history for seed {seed}: {json.dumps(history)}")
    if final["status"] == "ok":
        cluster.verify({key: (final["version"], final["value"])})
    return len(history), faults


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("binary", type=Path)
    parser.add_argument("--rounds", type=int, default=20)
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args()
    self_test()
    with tempfile.TemporaryDirectory() as data:
        cluster = Cluster(args.binary.resolve(strict=True), data)
        try:
            cluster.start(NODES)
            slowest = reachable(cluster)
            print(f"All 100 gateway routes worked around one frozen node. Slowest first reply {slowest * 1000:.0f} ms.")
            print(f"Healthy shards kept writing during a flood. Flood replies: {isolated(cluster)}")
            print(f"Woken leaders gave {deposed(cluster, args.rounds)} answers, none stale.", flush=True)
            calls, faults = 0, Counter()
            for seed in range(args.seed, args.seed + args.rounds):
                count, seen = chaos(cluster, seed)
                calls += count
                faults += seen
            print(f"Checked {args.rounds} chaotic histories, {calls} calls, {dict(faults)}.")
        finally:
            for process in cluster.live.values():
                process.send_signal(signal.SIGCONT)
            cluster.kill(list(cluster.live))
