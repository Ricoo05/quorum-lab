"""Catch up a follower whose missing entries cannot fit into one datagram."""
from pathlib import Path
import sys
import tempfile

from cluster import Cluster, NODES, VOTERS, key_for, require, value_of


def run(cluster):
    leader = cluster.start(NODES)[0]
    lagging = next(n for n in VOTERS[0] if n != leader)
    cluster.kill([lagging])
    records = {}
    for i in range(48):
        key = key_for(0, f"catchup-{i}")
        text = "z" * 2048 if i % 2 else "\x01" * 1320
        result, _ = cluster.call(leader, dict(op="put", id="create", key=key, value=text, expected=0))
        require(result["value"] == text, "Write result truncated")
        records[key] = value_of(result)
    cluster.start([lagging])
    cluster.verify(records)
    errors = sum(shard["send_errors"] for n in NODES
                 for shard in cluster.rpc(n, {"op": "metrics"})["shards"])
    print(f"Restored {len(records)} large records on node {lagging}. Local send errors: {errors}")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as data:
        cluster = Cluster(Path(sys.argv[1]).resolve(strict=True), data)
        try:
            run(cluster)
        finally:
            cluster.kill(list(cluster.live))
