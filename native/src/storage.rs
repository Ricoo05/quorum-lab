//! The replica thread owns the database. No C++ allocation is freed by Rust.
//! Inputs are borrowed until a call returns. Replies are copied before the next
//! call can invalidate the store's scratch buffer.

use crate::Command;
use prost::Message;
use raft::prelude::{Entry, HardState};
use serde_json::{json, Value};
use std::ffi::{c_char, c_void, CStr, CString};
use std::ptr;

#[repr(C)]
#[derive(Default)]
struct Bytes {
    data: *const u8,
    size: usize,
}

fn bytes(slice: &[u8]) -> Bytes {
    Bytes {
        data: slice.as_ptr(),
        size: slice.len(),
    }
}

impl Bytes {
    // SAFETY: the caller must keep the producing store unchanged for the
    // duration of the read. Zero-length outputs may have a null pointer.
    unsafe fn read(&self) -> &[u8] {
        if self.size == 0 {
            &[]
        } else {
            unsafe { std::slice::from_raw_parts(self.data, self.size) }
        }
    }
}

#[repr(C)]
#[derive(Default)]
struct Progress {
    term: u64,
    vote: u64,
    committed: u64,
    applied: u64,
}

#[repr(C)]
struct Record {
    index: u64,
    term: u64,
    encoded: Bytes,
}

#[repr(C)]
struct Operation {
    key: Bytes,
    value: Bytes,
    id: Bytes,
    payload: Bytes,
    expected: u64,
    conditional: bool,
    put: bool,
}

#[repr(C)]
#[derive(Default)]
struct Reply {
    status: *const c_char,
    version: u64,
    value: Bytes,
}

impl Reply {
    // SAFETY: called immediately after a successful q_apply or q_peek.
    unsafe fn json(self) -> Value {
        let status = unsafe { CStr::from_ptr(self.status) }.to_str().unwrap();
        let value = std::str::from_utf8(unsafe { self.value.read() }).expect("corrupt KV value");
        json!({"status":status, "version":self.version, "value":value})
    }
}

type Handle = *mut c_void;
type Error = *const c_char;

unsafe extern "C" {
    fn q_open(path: *const c_char, identity: Bytes, out: *mut Handle) -> Error;
    fn q_close(db: Handle);
    fn q_restore(db: Handle, progress: *mut Progress, log: *mut Bytes) -> Error;
    fn q_persist(db: Handle, records: *const Record, count: usize, state: *const Progress)
        -> Error;
    fn q_apply(db: Handle, index: u64, cmd: *const Operation, reply: *mut Reply) -> Error;
    fn q_peek(db: Handle, key: Bytes, reply: *mut Reply) -> Error;
}

fn check(error: Error) {
    if !error.is_null() {
        // SAFETY: a failed call returns a nul-terminated thread-local diagnostic.
        let msg = unsafe { CStr::from_ptr(error) };
        panic!("storage: {}", msg.to_string_lossy());
    }
}

pub struct Store(Handle);

impl Drop for Store {
    fn drop(&mut self) {
        // SAFETY: open returned this handle and Store cannot be cloned.
        unsafe { q_close(self.0) };
    }
}

impl Store {
    pub fn open(path: &str, identity: &str) -> Self {
        let path = CString::new(path).expect("invalid database path");
        assert!(!identity.is_empty(), "empty store identity");
        let mut db = ptr::null_mut();
        // SAFETY: both borrowed inputs are live; q_open initializes db on success.
        check(unsafe { q_open(path.as_ptr(), bytes(identity.as_bytes()), &mut db) });
        Self(db)
    }

    pub fn restore(&mut self) -> (HardState, Vec<Entry>, u64) {
        let mut state = Progress::default();
        let mut log = Bytes::default();
        // SAFETY: exclusive access to the store until decoding is complete.
        check(unsafe { q_restore(self.0, &mut state, &mut log) });
        let mut stream = unsafe { log.read() };
        let mut entries = Vec::new();
        let mut term = 0;
        while !stream.is_empty() {
            let entry = Entry::decode_length_delimited(&mut stream).expect("corrupt log entry");
            assert_eq!(entry.index, entries.len() as u64 + 1, "invalid log index");
            assert!(
                entry.term > 0 && entry.term >= term && entry.term <= state.term,
                "invalid log term"
            );
            term = entry.term;
            entries.push(entry);
        }
        assert!(state.committed <= entries.len() as u64);
        let hs = HardState {
            term: state.term,
            vote: state.vote,
            commit: state.committed,
        };
        (hs, entries, state.applied)
    }

    pub fn persist(&mut self, entries: &[Entry], hs: Option<&HardState>) {
        if entries.is_empty() && hs.is_none() {
            return;
        }
        let encoded: Vec<_> = entries
            .iter()
            .map(Message::encode_length_delimited_to_vec)
            .collect();
        let rows: Vec<_> = entries
            .iter()
            .zip(&encoded)
            .map(|(entry, data)| Record {
                index: entry.index,
                term: entry.term,
                encoded: bytes(data),
            })
            .collect();
        let state = hs.map(|h| Progress {
            term: h.term,
            vote: h.vote,
            committed: h.commit,
            applied: 0,
        });
        // SAFETY: rows borrow encoded until q_persist has copied all blobs.
        check(unsafe {
            q_persist(
                self.0,
                rows.as_ptr(),
                rows.len(),
                state.as_ref().map_or(ptr::null(), ptr::from_ref),
            )
        });
    }

    pub fn apply(&mut self, index: u64, cmd: Option<&Command>) -> Value {
        let payload = cmd
            .map(|c| serde_json::to_vec(c).expect("serialize command"))
            .unwrap_or_default();
        let op = cmd.map(|c| {
            assert!(
                matches!(c.op.as_str(), "get" | "put"),
                "unknown log command"
            );
            Operation {
                key: bytes(c.key.as_bytes()),
                value: bytes(c.value.as_bytes()),
                id: bytes(c.id.as_bytes()),
                payload: bytes(&payload),
                expected: c.expected.unwrap_or_default(),
                conditional: c.expected.is_some(),
                put: c.op == "put",
            }
        });
        let mut reply = Reply::default();
        // SAFETY: operation fields borrow cmd and payload. No store call
        // intervenes between completion and copying the reply.
        check(unsafe {
            q_apply(
                self.0,
                index,
                op.as_ref().map_or(ptr::null(), ptr::from_ref),
                &mut reply,
            )
        });
        unsafe { reply.json() }
    }

    pub fn peek(&mut self, key: &str) -> Value {
        let mut reply = Reply::default();
        // SAFETY: the key stays live; copy the result before releasing the store.
        check(unsafe { q_peek(self.0, bytes(key.as_bytes()), &mut reply) });
        unsafe { reply.json() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TempDir(std::path::PathBuf);

    impl TempDir {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "quorum-db-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir(&dir).unwrap();
            Self(dir)
        }

        fn path(&self) -> String {
            self.0
                .join("replica.db")
                .into_os_string()
                .into_string()
                .unwrap()
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn rejects(f: impl FnOnce()) {
        assert!(catch_unwind(AssertUnwindSafe(f)).is_err());
    }

    fn state(term: u64, commit: u64) -> HardState {
        HardState {
            term,
            vote: 1,
            commit,
        }
    }

    fn entry(index: u64, term: u64, cmd: Option<&Command>) -> Entry {
        Entry {
            term,
            index,
            data: cmd
                .map(|c| serde_json::to_vec(c).unwrap())
                .unwrap_or_default(),
            ..Default::default()
        }
    }

    fn write(id: &str, value: &str, expected: Option<u64>) -> Command {
        Command {
            op: "put".into(),
            key: "🚀\0α".into(),
            value: value.into(),
            id: id.into(),
            expected,
        }
    }

    fn append(store: &mut Store, index: u64, cmd: &Command) -> Value {
        store.persist(&[entry(index, 1, Some(cmd))], Some(&state(1, index)));
        store.apply(index, Some(cmd))
    }

    #[test]
    fn rejects_concurrent_or_wrong_owner() {
        let dir = TempDir::new();
        let path = dir.path();
        let first = Store::open(&path, "east/1");
        rejects(|| {
            Store::open(&path, "east/1");
        });
        drop(first);
        rejects(|| {
            Store::open(&path, "east/2");
        });
        assert_eq!(Store::open(&path, "east/1").restore(), Default::default());
    }

    #[test]
    fn suffix_replacement_rolls_back_on_failed_batch() {
        let mut store = Store::open(":memory:", "a");
        let original = vec![entry(1, 1, None), entry(2, 1, None), entry(3, 1, None)];
        store.persist(&original, Some(&state(1, 1)));
        // Both old suffix entries were deleted and one new row inserted before the gap.
        rejects(|| store.persist(&[entry(2, 2, None), entry(4, 2, None)], Some(&state(2, 2))));
        rejects(|| store.persist(&[entry(1, 2, None)], Some(&state(2, 1))));
        rejects(|| {
            store.persist(
                &[],
                Some(&HardState {
                    vote: 2,
                    ..state(1, 1)
                }),
            )
        });
        rejects(|| store.persist(&[], Some(&state(2, 0))));
        rejects(|| store.persist(&[], Some(&state(2, 4))));
        assert_eq!(store.restore(), (state(1, 1), original, 0));
        store.persist(&[entry(2, 2, None)], Some(&state(2, 1)));
        store.persist(&[], Some(&state(2, 2)));
        rejects(|| store.persist(&[], Some(&state(1, 2))));
        assert_eq!(
            store.restore(),
            (state(2, 2), vec![entry(1, 1, None), entry(2, 2, None)], 0)
        );
    }

    #[test]
    fn failed_apply_preserves_watermark() {
        let mut store = Store::open(":memory:", "a");
        let invalid = write("", "x", None);
        let read = Command {
            op: "get".into(),
            ..invalid.clone()
        };
        store.persist(
            &[
                entry(1, 1, None),
                entry(2, 1, Some(&read)),
                entry(3, 1, Some(&invalid)),
            ],
            Some(&state(1, 1)),
        );
        rejects(|| {
            store.apply(2, Some(&read));
        });
        store.apply(1, None);
        rejects(|| {
            store.apply(1, None);
        });
        rejects(|| {
            store.apply(2, Some(&read));
        });
        store.persist(&[], Some(&state(1, 3)));
        assert_eq!(
            store.apply(2, Some(&read)),
            json!({"status":"missing","version":0,"value":""})
        );
        // The progress row was updated when the state machine rejected this invalid write.
        rejects(|| {
            store.apply(3, Some(&invalid));
        });
        assert_eq!(store.restore().2, 2);
        assert_eq!(store.peek(&invalid.key)["status"], "missing");
    }

    #[test]
    fn retries_keep_original_results_after_changes_and_restart() {
        let dir = TempDir::new();
        let mut store = Store::open(&dir.path(), "a");
        let create = write("a\0", "v\0β", Some(0));
        let stale = write("b", "loser", Some(0));
        let update = write("c", "", Some(1));
        let ok = append(&mut store, 1, &create);
        assert_eq!(ok, json!({"status":"ok","version":1,"value":create.value}));
        let conflict = append(&mut store, 2, &stale);
        assert_eq!(
            conflict,
            json!({"status":"conflict","version":1,"value":create.value})
        );
        let latest = append(&mut store, 3, &update);
        assert_eq!(latest, json!({"status":"ok","version":3,"value":""}));
        drop(store);
        let mut store = Store::open(&dir.path(), "a");
        assert_eq!(append(&mut store, 4, &create), ok);
        assert_eq!(append(&mut store, 5, &stale), conflict);
        let reuse = json!({"status":"id_reuse","version":0,"value":""});
        assert_eq!(append(&mut store, 6, &write("a\0", "v\0β", None)), reuse);
        assert_eq!(
            append(&mut store, 7, &write("a\0", "other", Some(0))),
            reuse
        );
        assert_eq!(store.peek(&create.key), latest);
        let mut other = create.clone();
        other.key = "🚀".into();
        assert_eq!(append(&mut store, 8, &other)["version"], 8);
        let missing = Command {
            key: "other".into(),
            expected: Some(u64::MAX),
            ..create
        };
        assert_eq!(
            append(&mut store, 9, &missing),
            json!({"status":"conflict","version":0,"value":""})
        );
        assert_eq!(store.restore().2, 9);
    }

    #[test]
    fn all_four_step_histories_match_reference_model() {
        // Every order of create, unconditional update, CAS, conflicting ID
        // reuse and get. Repetition includes both failed and successful retries.
        let mut store = Store::open(":memory:", "a");
        let mut index = 0;
        for history in 0..5_usize.pow(4) {
            let key = format!("key-{history}");
            let mut options = [
                write("a", "initial", Some(0)),
                write("b", "update", None),
                write("c", "conditional", Some(index + 1)),
                write("a", "different", Some(0)),
                Command {
                    op: "get".into(),
                    ..Default::default()
                },
            ];
            for cmd in &mut options {
                cmd.key.clone_from(&key);
            }
            let mut seen = std::collections::HashMap::<&str, (usize, Value)>::new();
            let mut current = json!({"status":"missing","version":0,"value":""});
            for step in 0..4 {
                index += 1;
                let choice = history / 5_usize.pow(step) % 5;
                let cmd = &options[choice];
                let expected = if cmd.op == "get" {
                    current.clone()
                } else if let Some((first, reply)) = seen.get(cmd.id.as_str()) {
                    if *first == choice {
                        reply.clone()
                    } else {
                        json!({"status":"id_reuse","version":0,"value":""})
                    }
                } else {
                    let result = if cmd.expected.is_some_and(|v| v != current["version"]) {
                        let mut conflict = current.clone();
                        conflict["status"] = "conflict".into();
                        conflict
                    } else {
                        current = json!({"status":"ok","version":index,"value":cmd.value});
                        current.clone()
                    };
                    seen.insert(&cmd.id, (choice, result.clone()));
                    result
                };
                assert_eq!(
                    append(&mut store, index, cmd),
                    expected,
                    "{history} step {step}"
                );
                assert_eq!(store.peek(&key), current, "{history} step {step}");
            }
        }
        assert_eq!(store.restore().2, 2500);
    }

    #[test]
    fn crash_recovery_replays_only_committed_unapplied_entries() {
        let create = write("1", "v1", None);
        let update = write("2", "v2", Some(1));
        let log = vec![
            entry(1, 1, Some(&create)),
            entry(2, 1, Some(&update)),
            entry(3, 1, None),
        ];
        const DB: &str = "QUORUM_STORAGE_TEST_CHILD_DB";
        if let Ok(path) = std::env::var(DB) {
            let mut store = Store::open(&path, "a");
            store.persist(&log, Some(&state(1, 2)));
            store.apply(1, Some(&create));
            std::process::exit(21); // Deliberately skip Drop, sqlite3_close and checkpoint.
        }
        let dir = TempDir::new();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("crash_recovery_replays_only_committed_unapplied_entries")
            .env(DB, dir.path())
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(21), "{output:?}");
        let mut store = Store::open(&dir.path(), "a");
        let (hs, entries, applied) = store.restore();
        assert_eq!(hs, state(1, 2));
        assert_eq!(entries, log);
        assert_eq!(applied, 1);
        assert_eq!(store.peek(&create.key)["value"], "v1");
        let pending = &entries[applied as usize];
        let cmd = serde_json::from_slice(&pending.data).unwrap();
        assert_eq!(store.apply(pending.index, Some(&cmd))["value"], "v2");
        rejects(|| {
            store.apply(3, None);
        });
        assert_eq!(store.restore().2, 2);
    }
}
