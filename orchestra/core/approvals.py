"""Approval boundary.

An approval is not a yes or no.  It binds:

    repo, branch, base sha, candidate sha, evidence id, action,
    policy revision, epoch

and it can be consumed exactly once, at the dispatch boundary.  A denial, an
expiry, a policy change, a new epoch, a changed head or base and a replay all
block the push.
"""

from __future__ import annotations

import os
import secrets
from typing import Any, Dict, List, Optional

from .store import Engine, dumps, loads, now, uid

BINDING_FIELDS = (
    "repo",
    "remote",
    "provider",
    "project",
    "api_url",
    "branch",
    "base_sha",
    "candidate_sha",
    "evidence_id",
    "action",
    "policy_revision",
    "epoch",
)


class Approvals:
    def __init__(self, engine: Engine):
        self.engine = engine

    # ------------------------------------------------------------- request
    def request(
        self,
        ticket_id: str,
        action: str,
        reason: str,
        risk: str = "medium",
        bindings: Optional[Dict[str, Any]] = None,
        actor: str = "core",
    ) -> str:
        aid = uid("ap")
        bindings = bindings or {}
        scope = dumps({key: bindings.get(key, "") for key in BINDING_FIELDS})
        settings = self.engine.setting("settings", {}) or {}
        ttl = int((settings.get("approval", {}) or {}).get("ttl_s", 3600))
        expires_at = now() + ttl

        def _w(conn):
            conn.execute(
                "INSERT INTO approvals(id, ticket_id, action, risk, reason, status, created_at, "
                "repo, branch, base_sha, candidate_sha, evidence_id, policy_revision, epoch, "
                "expires_at, scope) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    aid, ticket_id, action, risk, reason, "pending", now(),
                    bindings.get("repo", ""), bindings.get("branch", ""),
                    bindings.get("base_sha", ""), bindings.get("candidate_sha", ""),
                    bindings.get("evidence_id", ""), int(bindings.get("policy_revision", 0)),
                    int(bindings.get("epoch", 0)), expires_at, scope,
                ),
            )
            self.engine.log(conn, actor, "approval.requested", {"ticket": ticket_id, "action": action})
            self.engine.enqueue(
                conn,
                "approval.requested",
                {
                    "approval_id": aid,
                    "ticket_id": ticket_id,
                    "action": action,
                    "risk": risk,
                    "reason": reason,
                    "scope": scope,
                },
            )

        self.engine.write(_w)
        return aid

    # --------------------------------------------------------------- read
    def pending(self) -> List[Dict[str, Any]]:
        return self.engine.rows("SELECT * FROM approvals WHERE status='pending' ORDER BY created_at")

    def get(self, approval_id: str) -> Optional[Dict[str, Any]]:
        return self.engine.row("SELECT * FROM approvals WHERE id=?", (approval_id,))

    # -------------------------------------------------------------- decide
    def decide(
        self,
        approval_id: str,
        approved: bool,
        note: str = "",
        approver: str = "human",
    ) -> Optional[str]:
        row = self.get(approval_id)
        if not row or row["status"] != "pending":
            return None
        settings = self.engine.setting("settings", {}) or {}
        allowed = (settings.get("approval", {}) or {}).get("allowed_approvers") or []
        if allowed and approver not in allowed:
            self.engine.write(
                lambda conn: self.engine.log(
                    conn, approver, "approval.rejected_approver", {"approval": approval_id}
                )
            )
            return None
        if row.get("expires_at") and row["expires_at"] < now():
            self.engine.write(
                lambda conn: conn.execute(
                    "UPDATE approvals SET status='expired' WHERE id=?", (approval_id,)
                )
            )
            return None
        status = "approved" if approved else "denied"
        ticket_id = row["ticket_id"]

        def _w(conn):
            conn.execute(
                "UPDATE approvals SET status=?, decided_at=?, approver=? WHERE id=? AND status='pending'",
                (status, now(), approver, approval_id),
            )
            new_status = "dispatching" if approved else "failed"
            conn.execute(
                "UPDATE tickets SET status=?, updated_at=? WHERE id=? AND status='awaiting_approval'",
                (new_status, now(), ticket_id),
            )
            self.engine.log(
                conn, approver, "approval." + status,
                {"ticket": ticket_id, "note": note, "approval": approval_id},
            )
            if approved:
                self.engine.enqueue(conn, "worker.dispatch", {"ticket_id": ticket_id, "approval_id": approval_id})
            else:
                self.engine.enqueue(conn, "worker.stop", {"ticket_id": ticket_id, "note": note})

        self.engine.write(_w)
        return ticket_id

    # ------------------------------------------------------------- consume
    def consume(
        self,
        approval_id: str,
        epoch: int,
        candidate_sha: str,
        policy_revision: int,
        actor: str = "core",
    ) -> bool:
        """Consume the approval exactly once, at the dispatch boundary.

        The compare and set is the point: two racing dispatches cannot both
        win, and a replay of an old approval cannot win either.
        """
        row = self.get(approval_id)
        if not row:
            return False
        if row["status"] != "approved":
            self._log_refusal(actor, approval_id, "the approval is " + row["status"])
            return False
        if row.get("expires_at") and row["expires_at"] < now():
            self._log_refusal(actor, approval_id, "the approval expired")
            self.engine.write(
                lambda conn: conn.execute(
                    "UPDATE approvals SET status='expired' WHERE id=?", (approval_id,)
                )
            )
            return False
        if int(row.get("epoch", 0)) != int(epoch):
            self._log_refusal(actor, approval_id, "the epoch changed")
            return False
        if row.get("candidate_sha") and row["candidate_sha"] != candidate_sha:
            self._log_refusal(actor, approval_id, "the candidate sha changed")
            return False
        if int(row.get("policy_revision", 0)) != int(policy_revision):
            self._log_refusal(actor, approval_id, "the policy changed after the approval")
            return False

        def _w(conn):
            if not self.consume_in(conn, approval_id, epoch, candidate_sha, policy_revision, actor):
                raise RuntimeError("the approval was consumed already")

        try:
            self.engine.write(_w)
            return True
        except RuntimeError:
            return False

    def consume_in(
        self,
        conn: Any,
        approval_id: str,
        epoch: int,
        candidate_sha: str,
        policy_revision: int,
        actor: str = "core",
    ) -> bool:
        """Consume the approval inside a transaction of the caller.

        The effect ledger uses this to spend the approval and to write
        the intent of the effect in one transaction: there is no state
        where the approval is spent and nothing is on the record.
        """
        row = conn.execute("SELECT * FROM approvals WHERE id=?", (approval_id,)).fetchone()
        if row is None:
            return False
        if row["status"] != "approved":
            return False
        if row["expires_at"] is not None and float(row["expires_at"]) < now():
            return False
        if int(row["epoch"] or 0) != int(epoch):
            return False
        if row["candidate_sha"] and row["candidate_sha"] != candidate_sha:
            return False
        if int(row["policy_revision"] or 0) != int(policy_revision):
            return False
        cur = conn.execute(
            "UPDATE approvals SET status='consumed', consumed_at=? "
            "WHERE id=? AND status='approved' AND epoch=? AND candidate_sha=?",
            (now(), approval_id, int(epoch), candidate_sha),
        )
        if cur.rowcount != 1:
            return False
        self.engine.log(conn, actor, "approval.consumed", {"approval": approval_id})
        return True

    def _log_refusal(self, actor: str, approval_id: str, reason: str) -> None:
        self.engine.write(
            lambda conn: self.engine.log(
                conn, actor, "approval.refused", {"approval": approval_id, "reason": reason}
            )
        )
