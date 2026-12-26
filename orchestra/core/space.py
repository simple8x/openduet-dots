"""Shared context (the "Space" of Dots style agents).

Four sections, kept deliberately separate:

* goal      - what the team is trying to finish.
* decisions - accepted decisions, dated when they change.
* wip       - work in progress, with an owner.
* review    - outputs waiting for a human to look at them.

Proposals never go into decisions.  A proposal is a record of what the agent
would have done, kept until a human accepts it.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from .store import Engine, dumps, loads, now, uid

SECTIONS = ("goal", "decisions", "wip", "review")


class Space:
    def __init__(self, engine: Engine):
        self.engine = engine

    def write(self, section: str, title: str, content: str, actor: str = "space") -> str:
        if section not in SECTIONS:
            raise ValueError("unknown space section: " + section)
        pid = uid("sp")

        def _w(conn):
            conn.execute(
                "INSERT INTO space(id, section, title, content, updated_at) VALUES (?,?,?,?,?)",
                (pid, section, title, content, now()),
            )
            self.engine.log(conn, actor, "space.write", {"section": section, "title": title})

        self.engine.write(_w)
        return pid

    def read(self, section: Optional[str] = None, limit: int = 50) -> List[Dict[str, Any]]:
        if section:
            rows = self.engine.rows(
                "SELECT * FROM space WHERE section=? ORDER BY updated_at DESC LIMIT ?",
                (section, limit),
            )
        else:
            rows = self.engine.rows("SELECT * FROM space ORDER BY updated_at DESC LIMIT ?", (limit,))
        return rows

    def update(self, space_id: str, content: str, actor: str = "space") -> None:
        def _u(conn):
            conn.execute("UPDATE space SET content=?, updated_at=? WHERE id=?", (content, now(), space_id))
            self.engine.log(conn, actor, "space.update", {"id": space_id})

        self.engine.write(_u)
