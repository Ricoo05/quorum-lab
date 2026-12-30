// One actor owns each local Raft group, its SQLite handle and its proposal
// replies. Client I/O never runs on this thread.
use super::*;
use prost::Message as Codec;
use raft::{prelude::*, storage::MemStorage, StateRole};
use std::collections::HashMap;
use std::net::UdpSocket;
use std::sync::{
    mpsc::{self, Receiver, SyncSender},
    Arc, Mutex,
};
use std::time::Instant;
use storage::Store;

const TICK: Duration = Duration::from_millis(25);
const MAX_PENDING: usize = 128;

pub struct Job {
    pub command: Command,
    pub until: Instant,
    pub reply: SyncSender<Value>,
}

#[derive(Clone)]
pub struct Handle {
    pub tx: SyncSender<Job>,
    pub stats: Arc<Mutex<Value>>,
}

struct Pending {
    until: Instant,
    reply: SyncSender<Value>,
}
struct Replica {
    shard: usize,
    base: u16,
    voters: Vec<u64>,
    socket: UdpSocket,
    db: Store,
    raw: RawNode<MemStorage>,
    // A new leader can replace a proposal at the same index. Only the original
    // term and index together identify the request that may receive this result.
    pending: HashMap<(u64, u64), Pending>,
    sent: u64,
    dropped: u64,
    completed: u64,
    expired: u64,
}

pub fn start(node: u64, base: u16, shard: usize, dir: &str) -> Handle {
    let voters = members(shard);
    let socket = UdpSocket::bind(raft_addr(base, node, shard)).expect("bind Raft port");
    socket.set_nonblocking(true).unwrap();
    let (tx, rx) = mpsc::sync_channel(64);
    let stats = Arc::new(Mutex::new(json!({})));
    let handle = Handle {
        tx,
        stats: stats.clone(),
    };
    let path = format!("{dir}/node-{node}-shard-{shard}.db");
    let (ready, wait) = mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name(format!("group-{shard}"))
        .spawn(move || {
            let mut db = Store::open(&path, &format!("quorum-v1/{node}/{shard}/{voters:?}"));
            let (hs, entries, applied) = db.restore();
            let storage = MemStorage::new_with_conf_state((voters.clone(), Vec::<u64>::new()));
            {
                let mut disk = storage.wl();
                disk.append(&entries).unwrap();
                disk.set_hardstate(hs);
            }
            let cfg = Config {
                id: node,
                applied,
                check_quorum: true,
                pre_vote: true,
                election_tick: 20,
                heartbeat_tick: 3,
                // Fit below the 9 KiB UDP send ceiling on the test Mac.
                // Raft always sends at least one entry even if it exceeds
                // this batch target. Public frames are capped at 8 KiB.
                max_size_per_msg: 6144,
                max_inflight_msgs: 16,
                max_uncommitted_size: 1 << 20,
                ..Default::default()
            };
            let logger = slog::Logger::root(slog::Discard, slog::o!());
            let raw = RawNode::new(&cfg, storage, &logger).unwrap();
            let mut actor = Replica {
                shard,
                base,
                voters,
                socket,
                db,
                raw,
                pending: HashMap::new(),
                sent: 0,
                dropped: 0,
                completed: 0,
                expired: 0,
            };
            actor.flush();
            actor.publish(&stats);
            ready.send(()).unwrap();
            actor.run(rx, stats)
        })
        .unwrap();
    wait.recv().unwrap();
    handle
}

impl Replica {
    fn send(&mut self, messages: Vec<Message>) {
        for m in messages {
            let payload = m.encode_to_vec();
            let addr = raft_addr(self.base, m.to, self.shard);
            if payload.len() > 60000 || self.socket.send_to(&payload, addr).is_err() {
                self.dropped += 1;
                self.raw.report_unreachable(m.to)
            } else {
                self.sent += 1
            }
        }
    }
    fn apply(&mut self, entries: Vec<Entry>) {
        for e in entries {
            assert_eq!(e.get_entry_type(), EntryType::EntryNormal);
            let cmd: Option<Command> = if e.data.is_empty() {
                None
            } else {
                Some(serde_json::from_slice(&e.data).expect("invalid committed command"))
            };
            let answer = self.db.apply(e.index, cmd.as_ref());
            if let Some(p) = self.pending.remove(&(e.term, e.index)) {
                self.completed += 1;
                let _ = p.reply.try_send(answer);
            }
        }
    }
    fn flush(&mut self) {
        while self.raw.has_ready() {
            let mut r = self.raw.ready();
            assert!(r.snapshot().is_empty(), "native groups retain the full log");
            if !r.entries().is_empty() || r.hs().is_some() {
                self.db.persist(r.entries(), r.hs());
                let mut mem = self.raw.store().wl();
                mem.append(r.entries()).unwrap();
                if let Some(h) = r.hs() {
                    mem.set_hardstate(h.clone());
                }
            }
            self.send(r.take_messages());
            self.send(r.take_persisted_messages());
            self.apply(r.take_committed_entries());
            let mut light = self.raw.advance(r);
            if let Some(index) = light.commit_index() {
                let hs = self.raw.raft.hard_state();
                assert_eq!(hs.commit, index);
                self.db.persist(&[], Some(&hs));
                self.raw.store().wl().set_hardstate(hs);
            }
            self.send(light.take_messages());
            self.apply(light.take_committed_entries());
            self.raw.advance_apply();
        }
    }
    fn handle(&mut self, job: Job) {
        let Job {
            command,
            until,
            reply,
        } = job;
        let answer = if Instant::now() >= until {
            status("unavailable")
        } else if command.op == "peek" {
            self.db.peek(&command.key)
        } else if self.raw.raft.state != StateRole::Leader {
            json!({"status":"redirect","leader":self.raw.raft.leader_id})
        } else if self.pending.len() >= MAX_PENDING {
            status("busy")
        } else {
            let index = self.raw.raft.raft_log.last_index() + 1;
            let term = self.raw.raft.term;
            let bytes = serde_json::to_vec(&command).unwrap();
            if self.raw.propose(Vec::new(), bytes).is_ok()
                && self.raw.raft.raft_log.last_index() == index
            {
                self.pending.insert((term, index), Pending { until, reply });
                return;
            }
            status("busy")
        };
        let _ = reply.try_send(answer);
    }
    fn publish(&self, stats: &Mutex<Value>) {
        let r = &self.raw.raft;
        *stats.lock().unwrap() = json!({"shard":self.shard,"leader":r.leader_id,"term":r.term,
            "applied":r.raft_log.applied,"commit":r.raft_log.committed,"last":r.raft_log.last_index(),
            "pending":self.pending.len(),"sent":self.sent,"send_errors":self.dropped,
            "expired":self.expired,"completed":self.completed});
    }
    fn run(&mut self, rx: Receiver<Job>, stats: Arc<Mutex<Value>>) {
        let mut tick = Instant::now();
        let mut buf = [0; 65536];
        loop {
            let now = Instant::now();
            let ticking = now.duration_since(tick) >= TICK;
            if ticking {
                tick = now;
                self.raw.tick();
            }
            // Bound each turn so client floods cannot starve heartbeats or vice versa.
            for _ in 0..64 {
                let Ok((len, from)) = self.socket.recv_from(&mut buf) else {
                    break;
                };
                let Ok(m) = Message::decode(&buf[..len]) else {
                    continue;
                };
                if m.to == self.raw.raft.id
                    && self.voters.contains(&m.from)
                    && from == raft_addr(self.base, m.from, self.shard).into()
                {
                    let _ = self.raw.step(m);
                }
            }
            for job in rx.try_iter().take(16) {
                self.handle(job)
            }
            let active = self.raw.has_ready();
            self.flush();
            let leader = self.raw.raft.state == StateRole::Leader;
            let term = self.raw.raft.term;
            self.pending.retain(|&(t, _), p| {
                if p.until <= now || !leader || term != t {
                    self.expired += 1;
                    let _ = p.reply.try_send(status("unavailable"));
                    false
                } else {
                    true
                }
            });
            if active || ticking {
                self.publish(&stats)
            }
            if !active {
                std::thread::sleep(Duration::from_millis(1));
            }
        }
    }
}
