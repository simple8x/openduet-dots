"""Persistent store: SQLite schema, single-writer Engine, transactional outbox.

Invariants borrowed from the DeepSeek Super-agent prototype and from the
Dots/Duet family of always-on agents:

* The core does no input and no output.  The Engine is the only writer of
  tickets, tasks and threads.
* Every command runs in one SQLite transaction.  Side effects (spawning a
  worker, pushing a branch, replying to a human) are written to a durable
  outbox *inside* the transaction and executed only *after* the commit.  A
  rolled back decision can therefore never reach a person or a remote.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
import uuid
from contextlib import contextmanager
from typing import Any, Callable, Dict, Iterable, List, Optional

SCHEMA_VERSION = 3

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
    id     TEXT PRIMARY KEY,
    name   TEXT NOT NULL,
    kind   TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS threads (
    id           TEXT PRIMARY KEY,
    source_id    TEXT NOT NULL,
    external_id  TEXT,
    title        TEXT NOT NULL DEFAULT '',
    state        TEXT NOT NULL DEFAULT 'open',
    ticket_id    TEXT,
    owner_worker TEXT,
    created_at   REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    id            TEXT PRIMARY KEY,
    thread_id     TEXT NOT NULL,
    source_id     TEXT NOT NULL,
    external_id   TEXT,
    author        TEXT NOT NULL,
    author_listed INTEGER NOT NULL DEFAULT 0,
    mentions_agent INTEGER NOT NULL DEFAULT 0,
    body          TEXT NOT NULL DEFAULT '',
    body_len      INTEGER NOT NULL DEFAULT 0,
    created_at    REAL NOT NULL,
    decision      TEXT,
    decision_json TEXT,
    delivered_to  TEXT
);

CREATE TABLE IF NOT EXISTS repos (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL UNIQUE,
    url            TEXT NOT NULL,
    provider       TEXT NOT NULL DEFAULT 'git',
    default_branch TEXT NOT NULL DEFAULT 'main',
    base_ref       TEXT NOT NULL DEFAULT '',
    token_env      TEXT NOT NULL DEFAULT '',
    ssh_key_path   TEXT NOT NULL DEFAULT '',
    workspace      TEXT NOT NULL DEFAULT '',
    enabled        INTEGER NOT NULL DEFAULT 1,
    created_at     REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
    id          TEXT PRIMARY KEY,
    thread_id   TEXT NOT NULL DEFAULT '',
    goal        TEXT NOT NULL,
    mandate     TEXT NOT NULL,
    status      TEXT NOT NULL,
    worker_id   TEXT,
    kind        TEXT NOT NULL DEFAULT 'code',
    repo_id     TEXT NOT NULL DEFAULT '',
    schedule_id TEXT NOT NULL DEFAULT '',
    priority    INTEGER NOT NULL DEFAULT 5,
    result      TEXT NOT NULL DEFAULT '',
    error       TEXT NOT NULL DEFAULT '',
    tokens_in   INTEGER NOT NULL DEFAULT 0,
    tokens_out  INTEGER NOT NULL DEFAULT 0,
    cost_usd    REAL NOT NULL DEFAULT 0,
    lease_expires REAL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    created_at  REAL NOT NULL,
    updated_at  REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS workers (
    id             TEXT PRIMARY KEY,
    ticket_id      TEXT NOT NULL,
    status         TEXT NOT NULL,
    attempts       INTEGER NOT NULL DEFAULT 0,
    progress_count INTEGER NOT NULL DEFAULT 0,
    last_progress  REAL,
    heartbeat_at   REAL,
    next_retry     REAL,
    context        TEXT NOT NULL DEFAULT '{}',
    created_at     REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS artifacts (
    id         TEXT PRIMARY KEY,
    ticket_id  TEXT NOT NULL,
    kind       TEXT NOT NULL,
    path       TEXT NOT NULL,
    meta       TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    cron       TEXT NOT NULL,
    kind       TEXT NOT NULL DEFAULT 'code',
    payload    TEXT NOT NULL DEFAULT '{}',
    enabled    INTEGER NOT NULL DEFAULT 1,
    last_run   REAL,
    next_run   REAL,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox (
    id         TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    payload    TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'pending',
    created_at REAL NOT NULL,
    sent_at    REAL
);

CREATE TABLE IF NOT EXISTS space (
    id         TEXT PRIMARY KEY,
    section    TEXT NOT NULL,
    title      TEXT NOT NULL,
    content    TEXT NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
    id         TEXT PRIMARY KEY,
    ticket_id  TEXT NOT NULL,
    action     TEXT NOT NULL,
    risk       TEXT NOT NULL,
    reason     TEXT NOT NULL,
    status     TEXT NOT NULL,
    created_at REAL NOT NULL,
    decided_at REAL
);

CREATE TABLE IF NOT EXISTS audit (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    ts     REAL NOT NULL,
    actor  TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS metrics (
    name     TEXT PRIMARY KEY,
    value    REAL NOT NULL DEFAULT 0,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS evidence (
    id             TEXT PRIMARY KEY,
    ticket_id      TEXT NOT NULL,
    verdict        TEXT NOT NULL,
    candidate_sha  TEXT NOT NULL DEFAULT '',
    tree_sha       TEXT NOT NULL DEFAULT '',
    base_sha       TEXT NOT NULL DEFAULT '',
    branch         TEXT NOT NULL DEFAULT '',
    repo           TEXT NOT NULL DEFAULT '',
    test_commands  TEXT NOT NULL DEFAULT '[]',
    exit_codes     TEXT NOT NULL DEFAULT '[]',
    logs_path      TEXT NOT NULL DEFAULT '',
    policy_revision INTEGER NOT NULL DEFAULT 0,
    epoch          INTEGER NOT NULL DEFAULT 0,
    reviewer_verdict TEXT NOT NULL DEFAULT 'pending',
    detail         TEXT NOT NULL DEFAULT '',
    snapshot_digest TEXT NOT NULL DEFAULT '',
    source_unchanged INTEGER NOT NULL DEFAULT 1,
    source_read_only INTEGER NOT NULL DEFAULT 0,
    report         TEXT NOT NULL DEFAULT '{}',
    created_at     REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS runs (
    id         TEXT PRIMARY KEY,
    ticket_id  TEXT NOT NULL,
    phase      TEXT NOT NULL,
    sandboxed  INTEGER NOT NULL DEFAULT 0,
    exit_code  INTEGER,
    timed_out  INTEGER NOT NULL DEFAULT 0,
    started_at REAL NOT NULL,
    ended_at   REAL
);

CREATE TABLE IF NOT EXISTS effects (
    id           TEXT PRIMARY KEY,
    ticket_id    TEXT NOT NULL,
    kind         TEXT NOT NULL,
    status       TEXT NOT NULL,
    intent       TEXT NOT NULL DEFAULT '{}',
    receipt      TEXT NOT NULL DEFAULT '{}',
    error        TEXT NOT NULL DEFAULT '',
    owner        TEXT NOT NULL DEFAULT '',
    lease_expires REAL,
    fencing      INTEGER NOT NULL DEFAULT 0,
    attempt      INTEGER NOT NULL DEFAULT 1,
    approval_id  TEXT NOT NULL DEFAULT '',
    required     INTEGER NOT NULL DEFAULT 1,
    created_at   REAL NOT NULL,
    updated_at   REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_effects_ticket ON effects(ticket_id);
CREATE INDEX IF NOT EXISTS idx_effects_status ON effects(status);

CREATE INDEX IF NOT EXISTS idx_events_thread ON events(thread_id);
CREATE INDEX IF NOT EXISTS idx_events_decision ON events(decision);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_tickets_kind ON tickets(kind);
CREATE INDEX IF NOT EXISTS idx_artifacts_ticket ON artifacts(ticket_id);
"""


# Columns added after the first release.  They are added with ALTER TABLE
# so an existing database keeps working.
TICKET_COLUMNS = {
    "claimed_by": "TEXT NOT NULL DEFAULT ''",
    "lease_expires": "REAL",
    "candidate_sha": "TEXT NOT NULL DEFAULT ''",
    "base_sha": "TEXT NOT NULL DEFAULT ''",
    "tree_sha": "TEXT NOT NULL DEFAULT ''",
    "branch_name": "TEXT NOT NULL DEFAULT ''",
    "evidence_id": "TEXT NOT NULL DEFAULT ''",
    "policy_revision": "INTEGER NOT NULL DEFAULT 0",
    "epoch": "INTEGER NOT NULL DEFAULT 0",
    "effect_receipt": "TEXT NOT NULL DEFAULT ''",
    "cancel_requested": "INTEGER NOT NULL DEFAULT 0",
    "verdict": "TEXT NOT NULL DEFAULT ''",
}

EVIDENCE_COLUMNS = {
    "detail": "TEXT NOT NULL DEFAULT ''",
    "snapshot_digest": "TEXT NOT NULL DEFAULT ''",
    "source_unchanged": "INTEGER NOT NULL DEFAULT 1",
    "source_read_only": "INTEGER NOT NULL DEFAULT 0",
    "report": "TEXT NOT NULL DEFAULT '{}'",
}

APPROVAL_COLUMNS = {
    "repo": "TEXT NOT NULL DEFAULT ''",
    "branch": "TEXT NOT NULL DEFAULT ''",
    "base_sha": "TEXT NOT NULL DEFAULT ''",
    "candidate_sha": "TEXT NOT NULL DEFAULT ''",
    "evidence_id": "TEXT NOT NULL DEFAULT ''",
    "action": "TEXT NOT NULL DEFAULT ''",
    "policy_revision": "INTEGER NOT NULL DEFAULT 0",
    "epoch": "INTEGER NOT NULL DEFAULT 0",
    "expires_at": "REAL",
    "approver": "TEXT NOT NULL DEFAULT ''",
    "consumed_at": "REAL",
    "scope": "TEXT NOT NULL DEFAULT ''",
}


def _add_missing_columns(conn: sqlite3.Connection, table: str, columns: Dict[str, str]) -> None:
    existing = {row["name"] for row in conn.execute("PRAGMA table_info(" + table + ")")}
    for name, spec in columns.items():
        if name not in existing:
            conn.execute("ALTER TABLE " + table + " ADD COLUMN " + name + " " + spec)


def now() -> float:
    return time.time()


def uid(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:12]}"


def dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False, indent=2, sort_keys=True, default=str)


def loads(text: Optional[str], default: Any = None) -> Any:
    if not text:
        return default
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return default


class Engine:
    """Single writer for the orchestration core."""

    def __init__(self, db_path: str):
        self.db_path = db_path
        parent = os.path.dirname(os.path.abspath(db_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        self._lock = threading.RLock()
        self.conn = sqlite3.connect(
            db_path, isolation_level=None, timeout=30, check_same_thread=False
        )
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript(SCHEMA)
        _add_missing_columns(self.conn, "repos", {"project": "TEXT NOT NULL DEFAULT ''", "api_url": "TEXT NOT NULL DEFAULT ''"})
        _add_missing_columns(self.conn, "tickets", TICKET_COLUMNS)
        _add_missing_columns(self.conn, "approvals", APPROVAL_COLUMNS)
        _add_missing_columns(self.conn, "evidence", EVIDENCE_COLUMNS)
        self._handlers: Dict[str, Callable[[Dict[str, Any]], None]] = {}
        self.set_setting("schema_version", SCHEMA_VERSION)

    def close(self) -> None:
        self.conn.close()

    @contextmanager
    def txn(self):
        with self._lock:
            if self.conn.in_transaction:
                raise RuntimeError("nested transaction: the engine is a single writer")
            self.conn.execute("BEGIN IMMEDIATE")
            try:
                yield self.conn
            except Exception:
                self.conn.execute("ROLLBACK")
                raise
            else:
                self.conn.execute("COMMIT")

    def write(self, fn: Callable[[sqlite3.Connection], Any]) -> Any:
        with self.txn() as conn:
            result = fn(conn)
        self.flush_outbox()
        return result

    def read(self, fn: Callable[[sqlite3.Connection], Any]) -> Any:
        with self._lock:
            return fn(self.conn)

    # --------------------------------------------------------------- outbox
    def register_handler(self, kind: str, handler: Callable[[Dict[str, Any]], None]) -> None:
        self._handlers[kind] = handler

    def enqueue(self, conn: sqlite3.Connection, kind: str, payload: Dict[str, Any]) -> str:
        oid = uid("ob")
        conn.execute(
            "INSERT INTO outbox(id, kind, payload, status, created_at) VALUES (?,?,?,?,?)",
            (oid, kind, dumps(payload), "pending", now()),
        )
        return oid

    def flush_outbox(self) -> List[str]:
      with self._lock:
        sent: List[str] = []
        rows = self.conn.execute(
            "SELECT id, kind, payload FROM outbox WHERE status='pending' ORDER BY created_at"
        ).fetchall()
        for row in rows:
            handler = self._handlers.get(row["kind"])
            payload = loads(row["payload"], {})
            try:
                # Mark first: a handler may write, and writing flushes the
                # outbox again.  Without this the same row would run twice.
                self.conn.execute("UPDATE outbox SET status='sending' WHERE id=?", (row["id"],))
                if handler:
                    handler(payload)
                self.conn.execute(
                    "UPDATE outbox SET status='sent', sent_at=? WHERE id=?", (now(), row["id"])
                )
                sent.append(row["id"])
            except Exception as exc:
                import traceback

                self.conn.execute(
                    "UPDATE outbox SET status='failed' WHERE id=?", (row["id"],)
                )
                self.conn.execute(
                    "INSERT INTO audit(ts, actor, action, detail) VALUES (?,?,?,?)",
                    (
                        now(),
                        "engine",
                        "outbox.failed",
                        dumps(
                            {
                                "id": row["id"],
                                "error": str(exc),
                                "traceback": traceback.format_exc()[-1500:],
                            }
                        ),
                    ),
                )
        return sent

    # ----------------------------------------------------------------- audit
    def log(self, conn: sqlite3.Connection, actor: str, action: str, detail: Any = None) -> None:
        conn.execute(
            "INSERT INTO audit(ts, actor, action, detail) VALUES (?,?,?,?)",
            (now(), actor, action, dumps(detail or {})),
        )

    def audit_rows(self, limit: int = 200, action: str = "") -> List[Dict[str, Any]]:
        if action:
            rows = self.conn.execute(
                "SELECT * FROM audit WHERE action LIKE ? ORDER BY id DESC LIMIT ?",
                (action, limit),
            ).fetchall()
        else:
            rows = self.conn.execute(
                "SELECT * FROM audit ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
        return [dict(r) for r in rows]

    # -------------------------------------------------------------- settings
    def setting(self, key: str, default: Any = None) -> Any:
        row = self.conn.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return loads(row["value"], default) if row else default

    def set_setting(self, key: str, value: Any) -> None:
        self.write(
            lambda conn: conn.execute(
                "INSERT INTO settings(key,value) VALUES (?,?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (key, dumps(value)),
            )
        )

    def bump_metric(self, name: str, delta: float = 1.0) -> None:
        def _b(conn):
            conn.execute(
                "INSERT INTO metrics(name, value, updated_at) VALUES (?,?,?) "
                "ON CONFLICT(name) DO UPDATE SET value = value + excluded.value, "
                "updated_at = excluded.updated_at",
                (name, delta, now()),
            )

        self.write(_b)

    def metrics(self) -> Dict[str, float]:
        return {r["name"]: r["value"] for r in self.conn.execute("SELECT * FROM metrics")}

    # ----------------------------------------------------------------- rows
    def rows(self, sql: str, args: Iterable[Any] = ()) -> List[Dict[str, Any]]:
        return [dict(r) for r in self.conn.execute(sql, tuple(args)).fetchall()]

    def row(self, sql: str, args: Iterable[Any] = ()) -> Optional[Dict[str, Any]]:
        r = self.conn.execute(sql, tuple(args)).fetchone()
        return dict(r) if r else None
