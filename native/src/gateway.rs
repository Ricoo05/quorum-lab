// Public and forwarded connections have independent admission budgets. A
// forwarded request never forwards again, even when its leader hint is stale.
use super::*;
use replica::{Handle, Job};
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{
    atomic::{AtomicU64, Ordering::Relaxed},
    mpsc, Arc, Mutex,
};
use std::thread;
use std::time::Instant;

// Require explicit values, including for an intentional write of "".
// Peers send the canonical Command already produced at public ingress.
#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Get {
        key: String,
    },
    Peek {
        key: String,
    },
    Put {
        key: String,
        value: String,
        id: String,
        expected: Option<u64>,
    },
    Status {},
    Metrics {},
}

fn decode(bytes: &[u8], direct: bool) -> Option<Command> {
    use Request::*;
    let mut c = Command::default();
    if direct {
        c = serde_json::from_slice(bytes).ok()?;
    } else {
        c.op = match serde_json::from_slice::<Request>(bytes).ok()? {
            Get { key } => {
                c.key = key;
                "get"
            }
            Peek { key } => {
                c.key = key;
                "peek"
            }
            Put {
                key,
                value,
                id,
                expected,
            } => {
                c.key = key;
                c.value = value;
                c.id = id;
                c.expected = expected;
                "put"
            }
            Status {} => "status",
            Metrics {} => "metrics",
        }
        .into();
    }
    if !c.valid() || serde_json::to_vec(&c).ok()?.len() > REQUEST_LIMIT + 128 {
        return None;
    }
    Some(c)
}

#[derive(Default)]
struct Counters {
    accepted: AtomicU64,
    rejected: AtomicU64,
    forwarded: AtomicU64,
    unavailable: AtomicU64,
    invalid: AtomicU64,
}
struct Router {
    node: u64,
    base: u16,
    groups: Vec<Option<Handle>>,
    leaders: [AtomicU64; SHARDS],
    counts: Counters,
}

fn read_line(socket: &mut TcpStream, until: Instant, limit: usize) -> io::Result<Vec<u8>> {
    let mut data = Vec::new();
    let mut buf = [0; 2048];
    while data.len() < limit {
        socket.set_read_timeout(Some(until.saturating_duration_since(Instant::now())))?;
        let n = socket.read(&mut buf)?;
        if n == 0 {
            break;
        }
        if let Some(i) = buf[..n].iter().position(|&c| c == b'\n') {
            if data.len() + i >= limit {
                break;
            }
            data.extend_from_slice(&buf[..i]);
            return Ok(data);
        }
        data.extend_from_slice(&buf[..n]);
    }
    Err(io::ErrorKind::InvalidData.into())
}

fn send(socket: &mut TcpStream, value: &impl Serialize) -> io::Result<()> {
    socket.set_write_timeout(Some(Duration::from_millis(100)))?;
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    socket.write_all(&bytes)
}

impl Router {
    fn local(&self, shard: usize, cmd: &Command, until: Instant) -> Value {
        let Some(h) = &self.groups[shard] else {
            return status("not_hosted");
        };
        let (reply, rx) = mpsc::sync_channel(1);
        if h.tx
            .try_send(Job {
                command: cmd.clone(),
                until,
                reply,
            })
            .is_err()
        {
            return status("busy");
        }
        rx.recv_timeout(until.saturating_duration_since(Instant::now()))
            .unwrap_or_else(|_| status("unavailable"))
    }
    fn remote(&self, node: u64, cmd: &Command, until: Instant) -> io::Result<Value> {
        self.counts.forwarded.fetch_add(1, Relaxed);
        let mut sock = TcpStream::connect_timeout(
            &client_addr(self.base, node, true).into(),
            Duration::from_millis(50),
        )?;
        send(&mut sock, cmd)?;
        Ok(serde_json::from_slice(&read_line(
            &mut sock, until, 16384,
        )?)?)
    }
    fn route(&self, cmd: Command, direct: bool, until: Instant) -> Value {
        if matches!(cmd.op.as_str(), "status" | "metrics") {
            let shards: Vec<_> = self
                .groups
                .iter()
                .flatten()
                .map(|h| h.stats.lock().unwrap().clone())
                .collect();
            let c = &self.counts;
            return json!({"status":"ok","node":self.node,"shards":shards,"metrics":{
                "accepted":c.accepted.load(Relaxed),"rejected":c.rejected.load(Relaxed),
                "forwarded":c.forwarded.load(Relaxed),"unavailable":c.unavailable.load(Relaxed),
                "invalid":c.invalid.load(Relaxed)}});
        }
        let shard = shard_for(&cmd.key);
        if direct || cmd.op == "peek" {
            return self.local(shard, &cmd, until);
        }
        let cache = &self.leaders[shard];
        let mut hint = cache.load(Relaxed);
        let mut targets = members(shard);
        let mut busy = false;
        while !targets.is_empty() && Instant::now() < until {
            let i = targets
                .iter()
                .position(|&n| n == hint)
                .or_else(|| targets.iter().position(|&n| n == self.node))
                .unwrap_or(0);
            let node = targets.remove(i);
            let answer = if node == self.node {
                self.local(shard, &cmd, until)
            } else {
                let Ok(v) = self.remote(node, &cmd, until) else {
                    continue;
                };
                v
            };
            match answer["status"].as_str() {
                Some("redirect") => hint = answer["leader"].as_u64().unwrap_or_default(),
                Some("busy") => busy = true,
                Some("ok" | "missing" | "conflict" | "id_reuse") => {
                    cache.store(node, Relaxed);
                    return answer;
                }
                _ => {}
            }
        }
        cache.store(0, Relaxed);
        if busy {
            status("busy")
        } else {
            status("unavailable")
        }
    }

    fn process(&self, mut stream: TcpStream, direct: bool, until: Instant) {
        // Forwarded frames can grow during JSON re-encoding. The public
        // limit still applies at ingress and field limits apply on both ports.
        let limit = if direct { 16384 } else { REQUEST_LIMIT };
        let cmd = read_line(&mut stream, until, limit)
            .ok()
            .and_then(|b| decode(&b, direct));
        let reply = if let Some(cmd) = cmd {
            self.route(cmd, direct, until)
        } else {
            self.counts.invalid.fetch_add(1, Relaxed);
            status("invalid")
        };
        if reply["status"] == "unavailable" {
            self.counts.unavailable.fetch_add(1, Relaxed);
        }
        let _ = send(&mut stream, &reply);
    }
}

fn listen(router: Arc<Router>, listener: TcpListener, direct: bool) {
    let (tx, rx) = mpsc::sync_channel(32);
    let shared = Arc::new(Mutex::new(rx));
    for _ in 0..12 {
        let workers = shared.clone();
        let r = router.clone();
        thread::spawn(move || loop {
            let work = workers.lock().unwrap().recv();
            let Ok((stream, until)) = work else { break };
            r.process(stream, direct, until);
        });
    }
    for incoming in listener.incoming() {
        let Ok(stream) = incoming else {
            thread::sleep(Duration::from_millis(20));
            continue;
        };
        router.counts.accepted.fetch_add(1, Relaxed);
        if let Err(e) = tx.try_send((stream, Instant::now() + DEADLINE)) {
            router.counts.rejected.fetch_add(1, Relaxed);
            if let mpsc::TrySendError::Full((mut stream, _)) = e {
                let _ = send(&mut stream, &status("busy"));
            }
        }
    }
}

pub fn serve(node: u64, base: u16, dir: &str) {
    let clients = TcpListener::bind(client_addr(base, node, false)).expect("bind client port");
    let peers = TcpListener::bind(client_addr(base, node, true)).expect("bind forwarding port");
    let groups = (0..SHARDS)
        .map(|s| {
            members(s)
                .contains(&node)
                .then(|| replica::start(node, base, s, dir))
        })
        .collect();
    let router = Arc::new(Router {
        node,
        base,
        groups,
        leaders: Default::default(),
        counts: Default::default(),
    });
    let peer_router = router.clone();
    thread::spawn(move || listen(peer_router, peers, true));
    listen(router, clients, false);
}
