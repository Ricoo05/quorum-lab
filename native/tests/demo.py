"""Walk through one order, a leader crash, an ambiguous retry and a stale client."""
import argparse
import json
from pathlib import Path
import tempfile
from time import perf_counter

from cluster import Cluster, NODES, VOTERS, require, shard_for, value_of


def demo(cluster, interactive):
    leaders = cluster.start(NODES)
    key = "order/1842"
    shard = shard_for(key)
    old = leaders[shard]
    survivor = next(n for n in VOTERS[shard] if n != old)
    print("Five processes are running. Each owns three Raft replicas.")
    for s, voters in enumerate(VOTERS):
        print(f"S{s}  voters {voters}  leader N{leaders[s]}")
    print(f"\n{key} routes to S{shard}. Submit a create through N{survivor}.")
    initial = dict(op="put", key=key, id="reserve", value="reserved", expected=0)
    first, _ = cluster.call(survivor, initial)
    print(first)
    print(f"Kill N{old} and retry the same request through a survivor.")
    start = perf_counter()
    cluster.kill([old])
    retry, attempts = cluster.call(survivor, initial)
    require(first == retry, "Lost or duplicated write")
    print(f"Same result after {(perf_counter()-start)*1000:.1f} ms and {attempts} transient replies.")
    print("Confirm the order using the version returned by the create.")
    update = dict(op="put", key=key, id="confirm", value="confirmed", expected=first["version"])
    current, _ = cluster.call(survivor, update)
    print(current)
    stale, _ = cluster.call(survivor, dict(update, id="cancel", value="cancelled"), "conflict")
    print("A stale cancellation sees", stale)
    new = cluster.start([old])[shard]
    cluster.verify({key: value_of(current)})
    print(f"N{old} rejoined. Current leader N{new}. All three local copies match.")
    if interactive:
        print(f"TCP ports {cluster.base+1} to {cluster.base+5} on 127.0.0.1")
        print('Enter NODE followed by JSON. Example  1 {"op":"get","key":"order/1842"}')
        print("Use quit or EOF to stop and remove this temporary cluster.")
        while True:
            try:
                line = input("> ").strip()
                if line == "quit":
                    return
                node, command = line.split(maxsplit=1)
                if int(node) not in NODES:
                    raise ValueError("Expected node 1 to 5")
                print(json.dumps(cluster.rpc(int(node), json.loads(command)), indent=2))
            except EOFError:
                return
            except (ValueError, OSError) as e:
                print(e)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--binary", type=Path, default=Path("target/release/quorum-node"))
    parser.add_argument("--shell", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as data:
        cluster = Cluster(args.binary.resolve(strict=True), data)
        try:
            demo(cluster, args.shell)
        finally:
            cluster.kill(list(cluster.live))
