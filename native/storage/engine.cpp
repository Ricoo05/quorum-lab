// One owner per shard replica. All C ABI arguments are borrowed for the
// duration of the call. Output slices live until the next call on that store.
#include <sqlite3.h>

#include <cstdint>
#include <cstdio>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>

using U64 = std::uint64_t;

struct Bytes {
    const char* data;
    std::size_t size;
    std::string_view view() const { return {size ? data : "", size}; }
};

struct Progress {
    U64 term, vote, committed, applied;
};

struct Record {
    U64 index, term;
    Bytes encoded;
};

struct Operation {
    Bytes key, value, id, payload;
    U64 expected;
    bool conditional, put;
};

struct Reply {
    const char* status;
    U64 version;
    Bytes value;
};

namespace {

void require(bool condition, const char* error) {
    if (!condition) throw std::runtime_error(error);
}

void check(sqlite3* db, int code) {
    if (code != SQLITE_OK) throw std::runtime_error(sqlite3_errmsg(db));
}

void exec(sqlite3* db, const char* sql) {
    check(db, sqlite3_exec(db, sql, nullptr, nullptr, nullptr));
}

struct Transaction {
    sqlite3* db;
    explicit Transaction(sqlite3* d) : db(d) { exec(db, "BEGIN IMMEDIATE"); }
    void commit() {
        exec(db, "COMMIT");
        db = nullptr;
    }
    ~Transaction() {
        if (db) sqlite3_exec(db, "ROLLBACK", nullptr, nullptr, nullptr);
    }
    Transaction(const Transaction&) = delete;
};

class Statement {
    sqlite3* db;
    sqlite3_stmt* stmt = nullptr;

public:
    Statement(sqlite3* d, const char* sql) : db(d) {
        check(db, sqlite3_prepare_v2(db, sql, -1, &stmt, nullptr));
    }
    ~Statement() { sqlite3_finalize(stmt); }
    Statement(const Statement&) = delete;

    Statement& bind(int i, U64 number) {
        require(number <= std::numeric_limits<sqlite3_int64>::max(), "counter out of range");
        check(db, sqlite3_bind_int64(stmt, i, static_cast<sqlite3_int64>(number)));
        return *this;
    }
    Statement& bind(int i, std::string_view data) {
        check(db, sqlite3_bind_blob64(stmt, i, data.empty() ? "" : data.data(), data.size(),
                                      SQLITE_TRANSIENT));
        return *this;
    }
    bool row() {
        int rc = sqlite3_step(stmt);
        if (rc == SQLITE_ROW) return true;
        if (rc != SQLITE_DONE) throw std::runtime_error(sqlite3_errmsg(db));
        return false;
    }
    void run() {
        require(!row(), "unexpected query result");
        check(db, sqlite3_reset(stmt));
    }
    U64 number(int i) {
        require(sqlite3_column_type(stmt, i) == SQLITE_INTEGER, "invalid numeric column");
        const auto n = sqlite3_column_int64(stmt, i);
        require(n >= 0, "negative counter on disk");
        return static_cast<U64>(n);
    }
    std::string bytes(int i) {
        require(sqlite3_column_type(stmt, i) == SQLITE_BLOB, "invalid data column");
        const auto* p = static_cast<const char*>(sqlite3_column_blob(stmt, i));
        if (!p) {
            require(sqlite3_errcode(db) != SQLITE_NOMEM, "reading blob failed");
            return {};
        }
        return {p, static_cast<std::size_t>(sqlite3_column_bytes(stmt, i))};
    }
};

// Rust copies the error immediately on the calling thread. Never let a C++
// exception cross the boundary, including failures during database creation.
template<class F>
const char* guarded(F f) noexcept {
    static thread_local char message[512];
    try {
        f();
        return nullptr;
    } catch (const std::exception& e) {
        std::snprintf(message, sizeof(message), "%s", e.what());
        return message;
    } catch (...) {
        return "unexpected storage exception";
    }
}

struct Store {
    sqlite3* db = nullptr;
    std::string buffer;

    ~Store() { if (db) sqlite3_close_v2(db); }
    Bytes output() const { return {buffer.data(), buffer.size()}; }

    void initialize(std::string_view identity) {
        exec(db, R"sql(
          CREATE TABLE progress (
              rowid INTEGER PRIMARY KEY CHECK(rowid = 1), identity BLOB NOT NULL,
              term INTEGER NOT NULL, vote INTEGER NOT NULL, committed INTEGER NOT NULL,
              applied INTEGER NOT NULL CHECK(applied <= committed)
          );
          CREATE TABLE raft_log (
              idx INTEGER PRIMARY KEY, term INTEGER NOT NULL, encoded BLOB NOT NULL
          );
          CREATE TABLE kv (
              key BLOB PRIMARY KEY, version INTEGER NOT NULL, value BLOB NOT NULL
          ) WITHOUT ROWID;
          CREATE TABLE receipts (
              key BLOB NOT NULL, request BLOB NOT NULL, payload BLOB NOT NULL,
              conflict INTEGER NOT NULL, version INTEGER NOT NULL, value BLOB NOT NULL,
              PRIMARY KEY(key, request)
          ) WITHOUT ROWID;
        )sql");
        Statement(db, "INSERT INTO progress VALUES (1, ?, 0, 0, 0, 0)")
            .bind(1, identity).run();
    }

    void open(const char* path, std::string_view identity) {
        require(*path != '\0', "empty database path");
        const int rc = sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nullptr);
        require(db != nullptr, "sqlite open failed");
        check(db, rc);
        // A second Raft instance must not run with stale in-memory state.
        exec(db, "PRAGMA locking_mode=EXCLUSIVE; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
        Transaction tx(db);
        // Only bootstrap an empty database. Recreating a missing progress row
        // on restart could let a replica vote twice in the same term.
        if (!Statement(db, "SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").row()) {
            initialize(identity);
        }
        Statement schema(db, "SELECT count(*) FROM sqlite_master WHERE type='table' "
                             "AND name IN ('progress','raft_log','kv','receipts')");
        require(schema.row() && schema.number(0) == 4, "invalid replica schema");
        Statement owner(db, "SELECT identity FROM progress");
        require(owner.row() && owner.bytes(0) == identity, "wrong replica identity");
        tx.commit();
    }

    Progress progress() {
        Statement s(db, "SELECT term, vote, committed, applied FROM progress");
        require(s.row(), "missing progress row");
        return {s.number(0), s.number(1), s.number(2), s.number(3)};
    }

    // A Ready batch may replace an uncommitted suffix. The term, vote,
    // commit watermark and replacement bytes become visible together.
    void persist(const Record* entries, std::size_t count, const Progress* update) {
        Transaction tx(db);
        const auto old = progress();
        const auto next = update ? *update : old;
        require(next.term >= old.term && next.committed >= old.committed, "Raft progress regressed");
        require(next.term != old.term || !old.vote || next.vote == old.vote, "vote changed in same term");
        if (count) {
            require(entries[0].index > old.committed, "attempt to truncate a committed prefix");
            Statement(db, "DELETE FROM raft_log WHERE idx >= ?").bind(1, entries[0].index).run();
        }
        U64 last = 0, term = 0;
        {
            Statement tail(db, "SELECT idx, term FROM raft_log ORDER BY idx DESC LIMIT 1");
            if (tail.row()) {
                last = tail.number(0);
                term = tail.number(1);
            }
        }
        if (count) {
            Statement append(db, "INSERT INTO raft_log VALUES (?, ?, ?)");
            for (std::size_t i = 0; i < count; ++i) {
                const auto& e = entries[i];
                require(e.index == last + 1 && e.term && e.term >= term, "invalid log sequence");
                append.bind(1, e.index).bind(2, e.term).bind(3, e.encoded.view()).run();
                last = e.index;
                term = e.term;
            }
        }
        require(next.committed <= last && term <= next.term, "Raft progress inconsistent with log");
        if (update) {
            Statement(db, "UPDATE progress SET term=?, vote=?, committed=?")
                .bind(1, next.term).bind(2, next.vote).bind(3, next.committed).run();
        }
        tx.commit();
    }

    Reply get(std::string_view key) {
        Statement s(db, "SELECT version, value FROM kv WHERE key=?");
        if (!s.bind(1, key).row()) return {"missing", 0, {}};
        buffer = s.bytes(1);
        return {"ok", s.number(0), output()};
    }

    Reply put(U64 index, const Operation& op) {
        const auto key = op.key.view(), id = op.id.view(), payload = op.payload.view();
        require(!id.empty(), "missing write id");
        // Check the receipt before testing the condition. A successful retry
        // may arrive after another client's update changed the version again.
        Statement cached(db, "SELECT payload, conflict, version, value FROM receipts "
                             "WHERE key=? AND request=?");
        if (cached.bind(1, key).bind(2, id).row()) {
            if (cached.bytes(0) != payload) return {"id_reuse", 0, {}};
            buffer = cached.bytes(3);
            return {cached.number(1) ? "conflict" : "ok", cached.number(2), output()};
        }
        Reply previous = get(key);
        const bool conflict = op.conditional && op.expected != previous.version;
        if (!conflict) {
            buffer = op.value.view();
            Statement(db, "INSERT OR REPLACE INTO kv VALUES (?, ?, ?)")
                .bind(1, key).bind(2, index).bind(3, buffer).run();
        } else if (!previous.version) {
            buffer.clear();
        }
        const U64 version = conflict ? previous.version : index;
        Statement(db, "INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?)")
            .bind(1, key).bind(2, id).bind(3, payload).bind(4, conflict)
            .bind(5, version).bind(6, buffer).run();
        return {conflict ? "conflict" : "ok", version, output()};
    }
};
} // namespace

extern "C" {
const char* q_open(const char* path, Bytes identity, Store** out) noexcept {
    return guarded([&] {
        auto store = std::make_unique<Store>();
        store->open(path, identity.view());
        *out = store.release();
    });
}

void q_close(Store* store) noexcept { delete store; }

const char* q_restore(Store* s, Progress* progress, Bytes* log) noexcept {
    return guarded([&] {
        *progress = s->progress();
        Statement rows(s->db, "SELECT idx, encoded FROM raft_log ORDER BY idx");
        s->buffer.clear();
        U64 last = 0;
        while (rows.row()) {
            require(rows.number(0) == ++last, "gap in persisted log");
            s->buffer += rows.bytes(1);
        }
        require(last >= progress->committed && progress->committed >= progress->applied,
                "invalid Raft watermarks");
        *log = s->output();
    });
}

const char* q_persist(Store* s, const Record* data, std::size_t count, const Progress* hs) noexcept {
    return guarded([&] { s->persist(data, count, hs); });
}

const char* q_peek(Store* s, Bytes key, Reply* reply) noexcept {
    return guarded([&] { *reply = s->get(key.view()); });
}

const char* q_apply(Store* s, U64 index, const Operation* op, Reply* reply) noexcept {
    return guarded([&] {
        Transaction tx(s->db);
        Statement(s->db, "UPDATE progress SET applied=? WHERE applied=?-1 AND committed>=?")
            .bind(1, index).bind(2, index).bind(3, index).run();
        require(sqlite3_changes(s->db) == 1, "out-of-order or uncommitted application");
        if (op) *reply = op->put ? s->put(index, *op) : s->get(op->key.view());
        else *reply = {"ok", 0, {}};
        tx.commit();
    });
}
}
