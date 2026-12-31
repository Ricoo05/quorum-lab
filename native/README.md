# Run the five-node store

[Explore placement in a browser](https://ricoo05.github.io/quorum-lab/#system) · [System design](../docs/system-design.md) · [Test methodology](tests/README.md) · [Recorded run](evidence.json)

The Rust binary starts one node. The included Python driver starts five copies, waits for every group to elect a leader, creates an order, kills its leader, retries the request, rejects a stale cancellation and verifies the three replicas after recovery. Everything runs on IPv4 loopback.

## Quick start

Use a recent stable Rust toolchain with Cargo, a C++17 compiler, SQLite development headers and library, Protobuf compiler (`protoc` on PATH), and Python 3.10 or newer. On Ubuntu with Rust installed, the remaining packages are `g++ libsqlite3-dev protobuf-compiler python3`. On macOS use the command line developer tools and install Protobuf. Cargo builds the C++ engine through [build.rs](build.rs).

From the repository root run

```sh
cd native
cargo build --release --locked
python3 tests/demo.py --shell
```

Try these commands at the prompt. The leading number selects a gateway.

```text
1 {"op":"get","key":"order/1842"}
5 {"op":"put","key":"cart/7","id":"request-1","value":"one","expected":0}
2 {"op":"put","key":"cart/7","id":"request-1","value":"one","expected":0}
3 {"op":"put","key":"cart/7","id":"request-2","value":"two","expected":0}
4 {"op":"metrics"}
quit
```

The second create with the same ID returns the original version. The new ID conflicts because the key now exists. The driver uses a temporary directory and cleans up on exit. Omit `--shell` for a noninteractive demonstration.

For persistent local experiments, start one process per terminal with `target/release/quorum-node 1 24000 data`, replacing 1 with a different node ID from 1 through 5 in each terminal. Keep the same base port and directory. Send JSON directly to a running node, for example

```sh
printf '%s\n' '{"op":"status"}' | nc 127.0.0.1 24001
```

Stop a process with Ctrl+C. Reuse its exact command and intact directory to rejoin. Keep different clusters in separate directories and disjoint port ranges. Never replace a failed voter's files with a blank database or reuse a voter ID after disk loss. The fixed membership protocol assumes stable storage.

## Wire contract

One UTF-8 JSON object per TCP connection, terminated by a newline. The response follows the same framing. A public frame is at most 8,192 bytes including the newline. Keys and write IDs each take 1–128 UTF-8 bytes. Values take 0–2,048 bytes. None may contain NUL. The router hashes the exact key bytes without normalization.

| Operation | Contract |
| --- | --- |
| `put` | Requires key, value and id. Omit `expected` for an unconditional write. Set it to 0 for create-only or to the last observed version for compare-and-swap. Explicit `null` returns `invalid` and leaves the key unchanged. |
| `get` | Requires key. Enters the Raft log and waits for application. A missing key returns missing, version 0 and an empty value. |
| `peek` | Requires key. Reads this process only. Can be stale or return not_hosted. Intended for diagnostics. |
| `status`, `metrics` | Return this node's counters and local shard samples. Leader 0 means unknown. |

Versions are positive log positions within a shard. They can skip and cannot order events across shards. A conflict returns the value and version at the time of the failed comparison. The same key and ID replay that result even if the record has changed. A changed value or condition with the same ID returns `id_reuse`. Use a fresh ID for a new operation.

A disconnect, timeout, `busy` or `unavailable` can leave the outcome unknown. Retry the identical request with bounded backoff through any live node. A failed attempt can still commit. The server rejects malformed commands with `invalid`.

## Verify locally

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
python3 tests/catchup.py target/release/quorum-node
python3 tests/history.py target/release/quorum-node --rounds 150
python3 tests/gray.py target/release/quorum-node
sudo python3 tests/partition.py target/release/quorum-node  # Linux with iptables
python3 tests/cluster.py --binary target/release/quorum-node --full --output target/report.json
```

The last command leaves the checked-in report untouched. For a deliberate refresh, review the new report before replacing `evidence.json`, updating the measured figures in the docs and rebuilding the offline app. CI uploads its own report for each successful native run.

Only run on a trusted development machine. Processes share a host and trust local peers. There is no client authentication, transport encryption, online membership change or native log and receipt retention policy. Stop the cluster before removing disposable state.
