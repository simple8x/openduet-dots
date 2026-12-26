"""Approval boundaries.

Duet asks for approval before it sends a message, pays, signs or deletes.
Dots asks before risky actions too.  In this system an approval request is a
first class record: the ticket pauses, the human decides, and the worker
resumes only after the decision is written.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from .store import Engine, dumps, loads, now, uid

HIGH_RISK = ("merge", "delete", "payment", "send_email", "publish", "close_issue", "auto_merge")


class Approvals:
    def __init__(self, engine: Engine):
        self.engine = engine

    def request(
        self,
        ticket_id: str,
        action: str,
        reason: str,
        risk: str = "medium",
        actor: str = "worker",
    ) -> str:
        aid = uid("ap")

        def _w(conn):
            conn.execute(
                "INSERT INTO approvals(id, ticket_id, action, risk, reason, status, created_at) "
                "VALUES (?,?,?,?,?,?,?)",
                (aid, ticket_id, action, risk, reason, "pending", now()),
            )
            conn.execute(
                "UPDATE tickets SET status='awaiting_approval', updated_at=? WHERE id=?",
                (now(), ticket_id),
            )
            self.engine.log(conn, actor, "approval.requested", {"ticket": ticket_id, "action": action})
            self.engine.enqueue(
                conn,
                "approval.requested",
                {"approval_id": aid, "ticket_id": ticket_id, "action": action, "risk": risk, "reason": reason},
            )

        self.engine.write(_w)
        return aid

    def decide(self, approval_id: str, approved: bool, note: str = "", actor: str = "human") -> Optional[str]:
        row = self.engine.row("SELECT * FROM approvals WHERE id=?", (approval_id,))
        if not row or row["status"] != "pending":
            return None
        status = "approved" if approved else "denied"
        ticket_id = row["ticket_id"]

        def _w(conn):
            conn.execute(
                "UPDATE approvals SET status=?, decided_at=? WHERE id=?",
                (status, now(), approval_id),
            )
            new_status = "open" if approved else "failed"
            conn.execute(
                "UPDATE tickets SET status=?, updated_at=? WHERE id=?", (new_status, now(), ticket_id)
            )
            self.engine.log(
                conn,
                actor,
                "approval." + status,
                {"ticket": ticket_id, "note": note},
            )
            if approved:
                self.engine.enqueue(conn, "worker.resume", {"ticket_id": ticket_id, "note": note})
            else:
                self.engine.enqueue(conn, "worker.stop", {"ticket_id": ticket_id, "note": note})

        self.engine.write(_w)
        return ticket_id

    def pending(self) -> List[Dict[str, Any]]:
        return self.engine.rows("SELECT * FROM approvals WHERE status='pending' ORDER BY created_at")
