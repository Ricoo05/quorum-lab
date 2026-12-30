"""Bounded linearizability check for a single-key register under leader loss."""
import argparse
import json
import random
import tempfile
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
from threading import Barrier
from time import monotonic_ns, sleep

from cluster import Cluster, NODES, TRANSIENT, key_for, require


def linearizable(history):
    """Look for a sequential execution respecting every real-time edge.

    Versions can skip because reads, no-ops and retries also consume log
    slots. Each logical put has a unique ID. Every retry stays inside the
    original call interval. The caller resolves all unknown outcomes.
    """
    earlier = [sum(1 << j for j, b in enumerate(history) if b["end"] < a["start"])
               for a in history]

    @lru_cache(maxsize=None)
    def search(done, version, value):
        if done == (1 << len(history)) - 1:
            return True
        for i, row in enumerate(history):
            if done & (1 << i) or earlier[i] & ~done:
                continue
            request, reply = row["request"], row["reply"]
            v, text = version, value
            if request["op"] == "get":
                status = "ok" if v else "missing"
            elif request.get("expected", v) != v:
                status = "conflict"
            else:
                if reply["version"] <= v:
                    continue
                status, v, text = "ok", reply["version"], request["value"]
            if (status, v, text) != (reply["status"], reply["version"], reply["value"]):
                continue
            if search(done | (1 << i), v, text):
                return True
        return False

    return search(0, 0, "")


def self_test():
    create = dict(start=1, end=3, request=dict(op="put", value="x", expected=0),
                  reply=dict(status="ok", version=3, value="x"))
    old = dict(start=2, end=4, request=dict(op="get"),
               reply=dict(status="missing", version=0, value=""))
    require(linearizable([create, old]), "Overlapping read can legally run first")
    require(not linearizable([create, dict(old, start=4, end=5)]), "Missed stale read")
    other = dict(create, reply=dict(status="ok", version=4, value="x"))
    require(not linearizable([create, other]), "Missed double CAS winner")
    require(not linearizable([dict(old, reply=create["reply"])]), "Missed invented value")


def trial(cluster, seed, crash):
    rng = random.Random(seed)
    shard = seed % 5
    key = key_for(shard, f"history-{seed}")
    leader = cluster.settle()[shard]
    clients = [n for n in NODES if n != leader]
    rng.shuffle(clients)
    gate = Barrier(5, timeout=10)
    delays = [rng.choices([0, 0.0005, 0.001, 0.003], k=3) for _ in clients]

    def client(i):
        calls, seen = [], 0
        gate.wait()
        for step in range(3):
            sleep(delays[i][step])
            token = f"{i}-{step}"
            if (step + i) % 3 == 0:
                cmd = dict(op="get", key=key)
            else:
                cmd = dict(op="put", key=key, id=token, value=token)
                if (step + i) % 3 == 1:
                    cmd["expected"] = seen
            start = monotonic_ns()
            while True:
                reply = cluster.rpc(clients[i], cmd)
                if reply["status"] not in TRANSIENT:
                    break
                require(monotonic_ns() - start < 10**10, "Unresolved operation")
                sleep(0.02)
            calls.append(dict(start=start, end=monotonic_ns(), request=cmd, reply=reply))
            seen = reply["version"]
        return calls

    with ThreadPoolExecutor(max_workers=4) as pool:
        threads = [pool.submit(client, i) for i in range(4)]
        gate.wait()
        if crash:
            sleep(0.002)
            cluster.kill([leader])
        history = [row for thread in threads for row in thread.result()]
    if crash:
        cluster.start([leader])
    read = dict(op="get", key=key)
    start = monotonic_ns()
    final, _ = cluster.call(leader, read)
    history.append(dict(start=start, end=monotonic_ns(), request=read, reply=final))
    require(linearizable(history), f"Impossible history for seed {seed}: {json.dumps(history)}")
    cluster.settle()
    cluster.verify({key: (final["version"], final["value"])})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--rounds", type=int, default=25)
    args = parser.parse_args()
    self_test()
    with tempfile.TemporaryDirectory() as data:
        cluster = Cluster(args.binary.resolve(strict=True), data)
        try:
            cluster.start(NODES)
            for seed in range(args.rounds):
                trial(cluster, seed, seed % 7 == 0)
        finally:
            cluster.kill(list(cluster.live))
    print(f"Checked {args.rounds} histories, {args.rounds*13} calls, "
          f"{len(range(0, args.rounds, 7))} leader kills.")
