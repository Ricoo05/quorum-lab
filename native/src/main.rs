mod storage;
use serde::{Deserialize, Serialize};
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct Command {
    pub op: String,
    #[serde(default)]
    pub key: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub expected: Option<u64>,
}

mod gateway;
mod replica;

use serde_json::{json, Value};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::Duration;

const SHARDS: usize = 5;
const REPLICAS: u64 = 3;
const REQUEST_LIMIT: usize = 8192;
const DEADLINE: Duration = Duration::from_millis(1250);

fn members(shard: usize) -> Vec<u64> {
    (0..REPLICAS)
        .map(|offset| 1 + (shard as u64 + offset) % SHARDS as u64)
        .collect()
}

fn shard_for(key: &str) -> usize {
    let hash = key
        .bytes()
        .fold(2166136261_u32, |h, b| (h ^ b as u32).wrapping_mul(16777619));
    hash as usize % SHARDS
}

fn addr(port: u16) -> SocketAddrV4 {
    SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)
}
fn client_addr(base: u16, node: u64, forwarded: bool) -> SocketAddrV4 {
    addr(base + node as u16 + if forwarded { 10 } else { 0 })
}
fn raft_addr(base: u16, node: u64, shard: usize) -> SocketAddrV4 {
    addr(base + 100 + node as u16 * 10 + shard as u16)
}
fn status(s: &str) -> Value {
    json!({"status":s})
}

impl Command {
    fn valid(&self) -> bool {
        let identifier = |s: &str| !s.is_empty() && s.len() <= 128 && !s.contains('\0');
        let plain = self.expected.is_none() && self.id.is_empty() && self.value.is_empty();
        match self.op.as_str() {
            "status" | "metrics" => plain && self.key.is_empty(),
            "peek" | "get" => plain && identifier(&self.key),
            "put" => {
                identifier(&self.id)
                    && identifier(&self.key)
                    && self.value.len() <= 2048
                    && !self.value.contains('\0')
                    && self.expected.is_none_or(|v| v <= i64::MAX as u64)
            }
            _ => false,
        }
    }
}

fn main() {
    let args: Vec<_> = std::env::args().collect();
    let node = args
        .get(1)
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or_default();
    let base = args
        .get(2)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or_default();
    if args.len() != 4 || !(1..=5).contains(&node) || !(1024..=65000).contains(&base) {
        eprintln!("usage: quorum-node NODE_ID(1..5) BASE_PORT(1024..65000) DATA_DIRECTORY");
        std::process::exit(2)
    }
    // A failed durability assertion or storage exception must stop the whole
    // process. Do not leave the remaining threads serving a partial node.
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        previous(info);
        std::process::exit(1)
    }));
    std::fs::create_dir_all(&args[3]).expect("data directory");
    gateway::serve(node, base, &args[3]);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn placement_and_all_failure_masks() {
        for shard in 0..SHARDS {
            let voters = members(shard);
            assert_eq!(voters.len(), 3);
            for mask in 0..32_u32 {
                let live: Vec<_> = voters
                    .iter()
                    .filter(|i| mask & (1 << (**i - 1)) == 0)
                    .collect();
                if mask.count_ones() < 2 {
                    assert!(live.len() >= 2)
                }
                if live.len() >= 2 {
                    for other in 0..32_u32 {
                        let second: Vec<_> = voters
                            .iter()
                            .filter(|i| other & (1 << (**i - 1)) == 0)
                            .collect();
                        if second.len() >= 2 {
                            assert!(live.iter().any(|i| second.contains(i)))
                        }
                    }
                }
            }
        }
        for id in 1..=5 {
            assert_eq!((0..SHARDS).filter(|s| members(*s).contains(&id)).count(), 3)
        }
    }
    #[test]
    fn input_limits_count_bytes() {
        let mut p = Command {
            op: "put".into(),
            key: "é".repeat(64),
            id: "unique".into(),
            value: "a".repeat(2048),
            expected: Some(0),
        };
        assert!(p.valid());
        p.key.push('a');
        assert!(!p.valid());
        p.key = "ok".into();
        p.value.push('b');
        assert!(!p.valid());
        p.value.clear();
        p.id.clear();
        assert!(!p.valid());
    }
}
