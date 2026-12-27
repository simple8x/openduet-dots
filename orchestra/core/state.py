"""Task state machine.

States:

    queued            accepted, nobody is working on it
    claimed           a worker owns it (atomic claim, with a lease)
    running           the agent is working
    verifying         the harness runs the tests on an immutable snapshot
    awaiting_approval the evidence is there, a human must decide
    dispatching       the approved effect is being applied
    done              CONFIRMED: an effect receipt was verified
    failed            it failed for a known reason
    cancelled         a human stopped it
    unknown           the outcome is not known: never replayed automatically
    partial           one effect was applied and the other one failed

Two rules that matter:

* Only a verified effect receipt turns a task into done.  A worker that
  failed, ran out of turns, was cancelled, timed out, exited with an error
  or produced no result never reaches done.
* unknown is never replayed by the supervisor.  A human has to look at it.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from .store import Engine, dumps, loads, now

QUEUED = "queued"
CLAIMED = "claimed"
RUNNING = "running"
VERIFYING = "verifying"
AWAITING_APPROVAL = "awaiting_approval"
DISPATCHING = "dispatching"
DONE = "done"
FAILED = "failed"
CANCELLED = "cancelled"
UNKNOWN = "unknown"
PARTIAL = "partial"

TERMINAL = (DONE, FAILED, CANCELLED, UNKNOWN, PARTIAL)

ALLOWED: Dict[str, Tuple[str, ...]] = {
    QUEUED: (CLAIMED, CANCELLED, FAILED),
    CLAIMED: (RUNNING, FAILED, CANCELLED, UNKNOWN),
    RUNNING: (VERIFYING, AWAITING_APPROVAL, FAILED, CANCELLED, UNKNOWN),
    VERIFYING: (AWAITING_APPROVAL, FAILED, CANCELLED, UNKNOWN),
    AWAITING_APPROVAL: (DISPATCHING, FAILED, CANCELLED, UNKNOWN),
    DISPATCHING: (DONE, FAILED, UNKNOWN, PARTIAL),
    DONE: (),
    FAILED: (QUEUED,),
    CANCELLED: (),
    UNKNOWN: (QUEUED,),
    # The push is on the remote but the pull request is missing: the
    # effect is half applied, so the task is neither done nor failed.
    PARTIAL: (QUEUED,),
}


class TransitionError(RuntimeError):
    pass


class TaskState:
    """Atomic claims and transitions on the ticket table."""

    def __init__(self, engine: Engine):
        self.engine = engine

    # ---------------------------------------------------------------- read
    def get(self, ticket_id: str) -> Optional[Dict[str, Any]]:
        return self.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))

    def state_of(self, ticket_id: str) -> str:
        row = self.get(ticket_id)
        return (row or {}).get("status", QUEUED)

    # --------------------------------------------------------------- write
    def claim(self, ticket_id: str, worker_id: str, lease_s: int = 900) -> bool:
        """Atomic claim.  Only one worker can win."""
        expires = now() + lease_s

        def _w(conn):
            cur = conn.execute(
                "UPDATE tickets SET status=?, claimed_by=?, lease_expires=?, updated_at=? "
                "WHERE id=? AND status=?",
                (CLAIMED, worker_id, expires, now(), ticket_id, QUEUED),
            )
            if cur.rowcount != 1:
                raise TransitionError("ticket is not queued any more")
            self.engine.log(conn, "core", "ticket.claimed", {"ticket": ticket_id, "worker": worker_id})

        try:
            self.engine.write(_w)
            return True
        except TransitionError:
            return False

    def transition(
        self,
        ticket_id: str,
        to_state: str,
        from_states: Optional[Tuple[str, ...]] = None,
        actor: str = "core",
        **fields: Any,
    ) -> bool:
        """Compare and set transition.  Returns False when the task was not
        in one of the expected states."""
        current = self.state_of(ticket_id)
        allowed_from = from_states if from_states is not None else ALLOWED.get(current, ())
        if current not in allowed_from:
            return False
        if to_state not in ALLOWED.get(current, ()) and from_states is None:
            raise TransitionError("illegal transition " + current + " -> " + to_state)
        assignments = ["status=?", "updated_at=?"]
        args: List[Any] = [to_state, now()]
        for key, value in fields.items():
            assignments.append(key + "=?")
            args.append(dumps(value) if isinstance(value, (dict, list)) else value)
        args.append(ticket_id)
        args.extend(allowed_from)

        def _w(conn):
            cur = conn.execute(
                "UPDATE tickets SET " + ", ".join(assignments) + " WHERE id=? AND status IN ("
                + ",".join("?" for _ in allowed_from)
                + ")",
                args,
            )
            if cur.rowcount != 1:
                raise TransitionError("the state changed under us")
            self.engine.log(
                conn, actor, "ticket." + to_state, {"ticket": ticket_id, "from": current}
            )

        try:
            self.engine.write(_w)
            return True
        except TransitionError:
            return False

    def cancel(self, ticket_id: str, reason: str = "", actor: str = "human") -> bool:
        return self.transition(
            ticket_id, CANCELLED, from_states=(QUEUED, CLAIMED, RUNNING, VERIFYING, AWAITING_APPROVAL),
            actor=actor, error=reason,
        )

    # ------------------------------------------------------------ recovery
    def recover(self) -> List[Dict[str, Any]]:
        """Crash recovery.

        A task that was claimed, running, verifying or dispatching when the
        process died becomes unknown: it is not replayed automatically,
        because we cannot know whether an effect was applied.
        """
        stale = self.engine.rows(
            "SELECT * FROM tickets WHERE status IN (?,?,?,?) AND (lease_expires IS NULL OR lease_expires < ?)",
            (CLAIMED, RUNNING, VERIFYING, DISPATCHING, now()),
        )
        recovered: List[Dict[str, Any]] = []
        for ticket in stale:
            def _w(conn, t=ticket):
                conn.execute(
                    "UPDATE tickets SET status=?, updated_at=?, error=? WHERE id=?",
                    (UNKNOWN, now(), "the worker process died; the outcome is unknown", t["id"]),
                )
                conn.execute(
                    "UPDATE workers SET status='unknown', heartbeat_at=? WHERE ticket_id=?",
                    (now(), t["id"]),
                )
                self.engine.log(
                    conn, "supervisor", "ticket.unknown",
                    {"ticket": t["id"], "from": t["status"]},
                )

            self.engine.write(_w)
            recovered.append(ticket)
        return recovered

    def expired_lease(self, ticket_id: str) -> bool:
        row = self.get(ticket_id)
        if not row or not row.get("lease_expires"):
            return False
        return row["lease_expires"] < now()
