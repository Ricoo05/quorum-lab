#!/usr/bin/env python3
"""Black-box checks for a real five-process cluster, using only Python's stdlib."""
import argparse
import itertools
import json
import math
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from threading import Barrier
from time import perf_counter as clock, sleep


NODES = tuple(range(1, 6))
SHARDS = range(5)
VOTERS = [[1 + (shard + offset) % 5 for offset in range(3)] for shard in SHARDS]
TRANSIENT = {"busy", "unavailable"}


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def shard_for(key):
    h = 2166136261
    for byte in key.encode():
        h = ((h ^ byte) * 16777619) & 0xFFFFFFFF
    return h % 5


def key_for(shard, prefix):
    # Independent routing oracle. Only use the node's responses to check the result.
    for i in itertools.count():
        key = f"{prefix}-{i}"
        if shard_for(key) == shard:
            return key


def free_base():
    tcp = [node + offset for node in NODES for offset in (0, 10)]
    udp = [100 + 10 * node + shard for node in NODES for shard in SHARDS]
    for _ in range(100):
        base = 10000 + secrets.randbelow(21000)
        try:
            with ExitStack() as stack:
                for kind, offsets in [(socket.SOCK_STREAM, tcp), (socket.SOCK_DGRAM, udp)]:
                    for offset in offsets:
                        sock = stack.enter_context(socket.socket(socket.AF_INET, kind))
                        sock.bind(("127.0.0.1", base + offset))
                return base
        except OSError:
            continue
    raise RuntimeError("No free cluster port range")


def parallel(workers, fn, items):
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return list(pool.map(fn, items))


def wire(command):
    return (json.dumps(command, ensure_ascii=False) + "\n").encode()


def value_of(reply):
    return reply["version"], reply["value"]


class Cluster:
    def __init__(self, binary, data):
        self.base = free_base()
        self.binary = binary
        self.data = data
        self.live = {}

    def start(self, nodes):
        for node in nodes:
            self.spawn(node)
        return self.settle()

    def spawn(self, node):
        require(node not in self.live, "Node is already running")
        args = [self.binary, str(node), str(self.base), self.data]
        self.live[node] = subprocess.Popen(args, stdout=subprocess.DEVNULL)

    def kill(self, nodes):
        # Signal the whole subset before reaping any child.
        for node in nodes:
            self.live[node].kill()
        for node in nodes:
            self.live[node].wait(timeout=5)
            del self.live[node]

    def check_children(self):
        for node, proc in self.live.items():
            require(proc.poll() is None, f"Node {node} exited unexpectedly ({proc.returncode})")

    def connect(self, node):
        return socket.create_connection(("127.0.0.1", self.base + node), timeout=5)

    def rpc(self, node, command):
        return self.exchange(node, wire(command))

    def exchange(self, node, frame):
        with self.connect(node) as sock:
            sock.sendall(frame)
            with sock.makefile("rb") as stream:
                reply = json.loads(stream.readline(32768))
                require("status" in reply, f"No status in {reply}")
                return reply

    def settle(self):
        """After a restart, wait for all replicas to agree on the applied tip."""
        deadline = clock() + 15
        states = {}
        while clock() < deadline:
            self.check_children()
            try:
                states = {n: self.rpc(n, {"op": "status"}) for n in NODES}
            except (ConnectionRefusedError, ConnectionResetError):
                sleep(0.03)
                continue
            if all(s["status"] == "ok" for s in states.values()):
                by_group = [[] for _ in SHARDS]
                for n, status in states.items():
                    require(status["node"] == n, "Reached an unexpected node")
                    actual = sorted(item["shard"] for item in status["shards"])
                    expected = [s for s in SHARDS if n in VOTERS[s]]
                    require(actual == expected, f"Node {n} hosts {actual}, expected {expected}")
                    for item in status["shards"]:
                        by_group[item["shard"]].append(item)
                if all(self.agree(s, group) for s, group in enumerate(by_group)):
                    return [group[0]["leader"] for group in by_group]
            sleep(0.04)
        raise AssertionError(f"Nodes failed to converge: {states}")

    @staticmethod
    def agree(shard, group):
        first = group[0]
        return (first["leader"] in VOTERS[shard] and first["applied"] > 0 and
                all(row["leader"] == first["leader"] and row["term"] == first["term"] and
                    row["last"] == row["commit"] == row["applied"] == first["applied"]
                    for row in group))

    def call(self, node, command, status="ok"):
        """Retry transient replies with the exact same command and request ID."""
        deadline = clock() + 10
        for attempt in itertools.count():
            reply = self.rpc(node, command)
            if reply["status"] == status:
                return reply, attempt
            if reply["status"] not in TRANSIENT or clock() > deadline:
                raise AssertionError(f"{node} {command} expected {status}, received {reply}")
            sleep(min(0.02 * (attempt + 1), 0.1))

    def verify(self, records):
        """Compare acknowledged versions and values on all three local state machines."""
        def check(pair):
            key, expected = pair
            for node in VOTERS[shard_for(key)]:
                row = self.rpc(node, {"op": "peek", "key": key})
                require(row["status"] == "ok" and value_of(row) == expected,
                        f"{key} on {node} diverged: {row}, expected {expected}")

        parallel(6, check, records.items())


def protocol_test(cluster):
    key = "é" * 64
    create = dict(op="put", key=key, id="λ" * 64, value="Δ" * 1024, expected=0)
    invalid = [b"{\n", b"\xff\n", wire(create).rstrip().ljust(8192)]
    bad_fields = [
        {"key": ""}, {"key": key + "x"}, {"key": "x\0"},
        {"id": ""}, {"id": create["id"] + "x"}, {"id": "x\0"},
        {"value": create["value"] + "x"}, {"value": "x\0"},
        {"expected": -1}, {"unexpected": True},
    ]
    invalid.append(wire(dict(op="put", key=key, id="no-value")))
    invalid.append(wire(dict(op="status", key="unexpected")))
    invalid.extend(wire({**create, **fields}) for fields in bad_fields)
    before = cluster.rpc(1, {"op": "metrics"})["metrics"]["invalid"]
    for frame in invalid:
        require(cluster.exchange(1, frame)["status"] == "invalid", "Accepted invalid frame")
    after = cluster.rpc(1, {"op": "metrics"})["metrics"]["invalid"]
    require(after - before == len(invalid), "Incorrect invalid-request counter")
    cluster.call(2, {"op": "get", "key": key}, "missing")

    # Send the same maximum-size frame through all gateways. It must represent
    # one logical write even if several copies enter the log together.
    frame = wire(create).rstrip().ljust(8191) + b"\n"
    gate = Barrier(len(NODES), timeout=8)

    def issue(node):
        gate.wait()
        return cluster.exchange(node, frame)

    replies = parallel(len(NODES), issue, NODES)
    first = replies[0]
    require(first["status"] == "ok" and first["value"] == create["value"] and
            first["version"] > 0 and all(r == first for r in replies),
            "Concurrent retries did not produce one result")
    for node in set(NODES) - set(VOTERS[shard_for(key)]):
        cluster.call(node, {"op": "peek", "key": key}, "not_hosted")


def cas_test(cluster, contenders):
    key = "account-Δ"
    missing, _ = cluster.call(1, {"op": "get", "key": key}, "missing")
    require(value_of(missing) == (0, ""), "Wrong absence marker")
    create = dict(op="put", key=key, id="create", value="initial", expected=0)
    start, _ = cluster.call(2, create)
    # A missing client-side version must never turn a conditional update into a blind write.
    invalid = dict(op="put", key=key, id="null-version", value="unexpected", expected=None)
    cluster.call(1, invalid, "invalid")
    read, _ = cluster.call(3, dict(op="get", key=key))
    require(value_of(read) == value_of(start), "Explicit null overwrote an existing key")
    gate = Barrier(contenders, timeout=8)

    def attempt(i):
        command = dict(op="put", key=key, id=f"cas-{i}", value=f"writer-{i}", expected=start["version"])
        gate.wait()
        node = 1 + i % 5
        reply = cluster.rpc(node, command)
        require(reply["status"] in {"ok", "conflict"}, f"Unexpected CAS reply: {reply}")
        return command, reply

    attempts = parallel(contenders, attempt, range(contenders))
    winners = [pair for pair in attempts if pair[1]["status"] == "ok"]
    require(len(winners) == 1, f"Expected one CAS winner, got {winners}")
    winner, result = winners[0]
    require(result["version"] > start["version"] and result["value"] == winner["value"],
            "Bad CAS result")
    require(all(value_of(reply) == value_of(result) for _, reply in attempts),
            "CAS conflicts should return the winning record")
    read, _ = cluster.call(5, dict(op="get", key=key))
    require(value_of(read) == value_of(result), "Routed read missed the winning CAS")
    later, _ = cluster.call(4, dict(op="put", key=key, id="overwrite", value="final"))

    def check_retries():
        for command, old in attempts + [(create, start)]:
            retry, _ = cluster.call(3, command, old["status"])
            require(value_of(retry) == value_of(old), "Lost original result on duplicate request")
        cluster.call(2, {**winner, "value": "reused"}, "id_reuse")
        cluster.call(2, {**winner, "expected": 0}, "id_reuse")
        current, _ = cluster.call(1, dict(op="get", key=key))
        require(value_of(current) == value_of(later), "Retry mutated committed state")

    check_retries()
    return check_retries


def concurrent_reads(cluster, rounds):
    """Race one overwrite against three reads of a maximum-size UTF-8 value."""
    key = "concurrent"
    current = (0, "")
    for i in range(rounds + 1):
        payload = f"{i:04d}" + ("Δ\nX" * 511)
        write = dict(op="put", key=key, id=f"update-{i}", value=payload, expected=current[0])
        commands = [write] + ([dict(op="get", key=key)] * 3 if i else [])
        gate = Barrier(len(commands), timeout=8)

        def issue(j):
            gate.wait()
            start = clock()
            reply, _ = cluster.call(1 + (i + j) % 5, commands[j])
            return start, clock(), value_of(reply)

        events = parallel(len(commands), issue, range(len(commands)))
        start, _, updated = events[0]
        require(updated[0] > current[0] and updated[1] == payload, "Invalid overwrite")
        for begin, end, observed in events[1:]:
            require(observed in (current, updated), "Read a torn value or stale version")
            if observed == updated:
                require(end >= start, "Read observed a future update")
            else:
                require(all(finish >= begin for _, finish, value in events if value == updated),
                        "Read went backwards after observing the new version")
        current = updated
    return {key: current}


def benchmark(cluster, clients, operations):
    commands = [dict(op="put", key=key_for(i % 5, f"load-{i}"), value=f"{i:0128d}",
                     id=f"load-{i}", expected=0) for i in range(operations)]

    def write(i):
        command = commands[i]
        # Spread ingress independently of the target shard.
        start = clock()
        reply, retries = cluster.call(1 + (i // 5 + i) % 5, command)
        elapsed = 1000 * (clock() - start)
        require(reply["value"] == command["value"] and reply["version"] > 0, "Lost write")
        return elapsed, retries, value_of(reply)

    start = clock()
    results = parallel(clients, write, range(operations))
    seconds = clock() - start
    samples = sorted(ms for ms, _, _ in results)

    def nearest(p):
        return round(samples[math.ceil(operations * p) - 1], 3)

    records = {cmd["key"]: result[2] for cmd, result in zip(commands, results)}
    require(len(records) == operations, "Workload must use distinct keys")
    stats = dict(clients=clients, operations=operations, elapsed_ms=round(seconds * 1000, 2),
                 ops_per_second=round(operations / seconds, 2), p50_ms=nearest(.50),
                 p95_ms=nearest(.95), p99_ms=nearest(.99), retries=sum(r[1] for r in results))
    return stats, records


def failover(cluster):
    shard = 0
    records = {}

    def command(i):
        return dict(op="put", key=key_for(shard, f"failover-{i}"), id=f"fail-{i}",
                    value=f"payload-{i}", expected=0)

    def put(node, request):
        reply, _ = cluster.call(node, request)
        require(reply["value"] == request["value"], "Unexpected value")
        records[request["key"]] = value_of(reply)

    leader = cluster.settle()[shard]
    for i in range(12):
        put(leader, command(i))
    # Send the thirteenth create, deliberately leaving its reply unread. This
    # does not assume where in its lifecycle the process will actually die.
    pending = command(12)
    with cluster.connect(leader) as sock:
        sock.sendall(wire(pending))
        start = clock()
        cluster.kill([leader])
    survivor = next(n for n in VOTERS[shard] if n != leader)
    put(survivor, pending)
    elapsed = (clock() - start) * 1000
    # The status snapshot may lag the client response by an actor tick.
    deadline = clock() + 4
    while True:
        status, _ = cluster.call(survivor, dict(op="status"))
        new = next(s["leader"] for s in status["shards"] if s["shard"] == shard)
        if new in VOTERS[shard] and new != leader:
            break
        require(clock() < deadline, "No replacement leader")
        sleep(0.02)
    for i in range(13, 25):
        put(survivor, command(i))
    cluster.start([leader])
    cluster.verify(records)
    duplicate, _ = cluster.call(leader, pending)
    require(value_of(duplicate) == records[pending["key"]], "Duplicate create after restart")
    return dict(shard=shard, old_leader=leader, new_leader=new, first_success_ms=round(elapsed, 2),
                acknowledged=len(records), recovered=len(records)), records


def outage(cluster, down):
    cluster.check_children()
    cluster.kill(down)
    tag = "-".join(map(str, down))

    def create(shard):
        key = key_for(shard, f"cut-{tag}-{shard}")
        return dict(op="put", id="create", key=key, value="survived", expected=0)

    def probe(shard):
        voters = [n for n in VOTERS[shard] if n not in down]
        put = create(shard)
        key = put["key"]
        get = dict(op="get", key=key)
        if len(voters) < 2:
            # A timed-out write can commit later. Only assert that a minority
            # cannot confirm a write or serve a quorum read during this outage.
            for cmd in [put, get]:
                reply = cluster.rpc(voters[0], cmd)
                require(reply["status"] == "unavailable", f"Minority confirmed {cmd}: {reply}")
            return None
        write, _ = cluster.call(voters[0], put)
        read, _ = cluster.call(voters[-1], get)
        require(write["value"] == "survived" and value_of(write) == value_of(read),
                f"Read after write failed for shard {shard} during {down}")
        return key, value_of(write)

    results = parallel(5, probe, SHARDS)
    cluster.check_children()
    cluster.start(down)
    records = dict(item for item in results if item is not None)
    cluster.verify(records)
    for shard in SHARDS:
        if results[shard] is None:
            # The original proposal may or may not have committed at rejoin.
            # The exact retry must succeed in either case, even with expected=0.
            put = create(shard)
            write, _ = cluster.call(down[0], put)
            read, _ = cluster.call(down[-1], dict(op="get", key=put["key"]))
            require(write["value"] == put["value"] and value_of(write) == value_of(read),
                    f"Shard {shard} did not recover after {down}")
    return dict(down=list(down), writable=[s for s in SHARDS if results[s]],
                unavailable=[s for s in SHARDS if not results[s]], recovered=True), records


def run(cluster, full):
    cluster.start(NODES)
    protocol_test(cluster)
    clients = 8 if full else 4
    contenders = 8 if full else 4
    check_retries = cas_test(cluster, contenders)
    rounds = 24 if full else 4
    latest = concurrent_reads(cluster, rounds)
    workload, records = benchmark(cluster, clients, 800 if full else 80)
    records.update(latest)
    print("Workload", workload, flush=True)
    failure, writes = failover(cluster)
    print("Failover", failure, flush=True)
    records.update(writes)
    cases = [(1,), (1, 2)]
    if full:
        cases = [case for n in (1, 2) for case in itertools.combinations(NODES, n)]
    outages = []
    for case in cases:
        row, writes = outage(cluster, case)
        print("Outage", row, flush=True)
        records.update(writes)
        outages.append(row)

    cluster.kill(NODES)
    cluster.start(NODES)
    check_retries()
    cluster.verify(records)
    cluster.check_children()
    print(f"Verified {len(records)} acknowledged keys on every replica after full restart.")
    return dict(schema=1, full=full, topology=dict(nodes=NODES, replicas=VOTERS),
                workload=workload, failover=failure, outages=outages,
                checks=dict(cas_contenders=contenders, cas_winners=1, retry_verified=True,
                            full_restart_verified=True, keys_verified=len(records),
                            concurrent_reads=3 * rounds))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--full", action="store_true", help="run all 15 outage combinations and 800 writes")
    parser.add_argument("--output", type=Path, help="write JSON only after every check passes")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="quorum-lab-") as data:
        cluster = Cluster(args.binary.resolve(strict=True), data)
        try:
            report = run(cluster, args.full)
        finally:
            cluster.kill(list(cluster.live))
    if args.output:
        args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
