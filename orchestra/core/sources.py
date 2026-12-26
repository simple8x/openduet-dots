"""Event sources and the reply sink.

A source is where triggers arrive (chat, email, CI, webhook).  The system
does not care which one it is, as long as an event carries: author, whether
that author is listed, whether the agent was mentioned, and the body.

The reply sink is the only way the system talks back to a human.  Only the
router is allowed to call it.
"""

from __future__ import annotations

import json
import os
from typing import Any, Dict, List, Optional

from .store import Engine, dumps, loads, now, uid


class ReplySink:
    """Writes outbound human facing messages to a JSONL file and the audit log."""

    def __init__(self, engine: Engine, log_path: str):
        self.engine = engine
        self.log_path = log_path
        parent = os.path.dirname(os.path.abspath(log_path))
        if parent:
            os.makedirs(parent, exist_ok=True)

    def send(self, source_id: str, thread_id: str, text: str, kind: str = "reply") -> Dict[str, Any]:
        record = {
            "id": uid("msg"),
            "source_id": source_id,
            "thread_id": thread_id,
            "kind": kind,
            "text": text,
            "at": now(),
        }
        with open(self.log_path, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")

        def _w(conn):
            self.engine.log(conn, "router", "message.sent", record)

        self.engine.write(_w)
        return record


class SourceRegistry:
    def __init__(self, engine: Engine):
        self.engine = engine

    def register(self, name: str, kind: str = "chat", config: Optional[Dict[str, Any]] = None) -> str:
        sid = uid("src")

        def _w(conn):
            conn.execute(
                "INSERT INTO sources(id, name, kind, config) VALUES (?,?,?,?)",
                (sid, name, kind, dumps(config or {})),
            )

        self.engine.write(_w)
        return sid

    def get(self, source_id: str) -> Optional[Dict[str, Any]]:
        return self.engine.row("SELECT * FROM sources WHERE id=?", (source_id,))

    def by_name(self, name: str) -> Optional[Dict[str, Any]]:
        return self.engine.row("SELECT * FROM sources WHERE name=?", (name,))

    def list(self) -> List[Dict[str, Any]]:
        return self.engine.rows("SELECT * FROM sources ORDER BY name")
