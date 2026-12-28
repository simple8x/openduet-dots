"""The effect ledger: the durable truth about what happened outside.

Every effect on the outside world (a push, a pull request) is a row in
the ledger.  The row is written before the effect is attempted and it
is the only thing that says what really happened:

    dispatched    the intent is recorded, the effect is on its way
    confirmed     the effect was applied and verified
    not_applied   the effect definitely did not happen
    unknown       nobody can say what happened: no response, timeout,
                  crash or a contradiction
    partial       one effect is confirmed and another one is not

Rules of this module (docs/EXECUTION-CONTRACT.md, section C):

* The approval is consumed and the intent is written in ONE transaction.
  There is no state where the approval is spent but nothing is on the
  record.
* Every update is a compare and set on the effect id, its status and its
  fencing token.
* An effect has an owner and a lease.  Recovery only touches an effect
  whose lease expired and whose owner is not alive any more.
* UNKNOWN and PARTIAL are never replayed as a whole.  They are
  reconciled: only the missing part is asked for again, and only with an
  approval of the right scope.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Optional

from .store import Engine, dumps, loads, now, uid

DISPATCHED = "dispatched"
CONFIRMED = "confirmed"
NOT_APPLIED = "not_applied"
UNKNOWN = "unknown"
PARTIAL = "partial"

TERMINAL = (CONFIRMED, NOT_APPLIED, UNKNOWN, PARTIAL)


class LedgerRefused(RuntimeError):
    """The effect may not start."""


class Effects:
    def __init__(self, engine: Engine, approvals: Any = None):
        self.engine = engine
        self.approvals = approvals

    # ------------------------------------------------------------- helpers
    def _next_attempt(self, conn: Any, ticket_id: str, kind: str) -> int:
        row = conn.execute(
            "SELECT MAX(attempt) AS n FROM effects WHERE ticket_id=? AND kind=?",
            (ticket_id, kind),
        ).fetchone()
        return int((row["n"] if row and row["n"] is not None else 0) or 0) + 1

    # -------------------------------------------------------------- begin
    def begin(
        self,
        ticket_id: str,
        kind: str,
        intent: Dict[str, Any],
        owner: str = "",
        approval_id: str = "",
        lease_s: int = 900,
        required: bool = True,
        consume_approval: bool = True,
    ) -> Dict[str, Any]:
        """Record the intent and spend the approval in one transaction.

        Nothing outside happens before this transaction is committed.
        """
        effect_id = uid("eff")
        expires = now() + lease_s
        token = {"attempt": 0}

        def _w(conn):
            attempt = self._next_attempt(conn, ticket_id, kind)
            token["attempt"] = attempt
            # A live or ambiguous effect is never superseded. Every
            # attempt (including a PR-only continuation) binds the same target.
            identity = ("repo", "remote", "provider", "project", "branch",
                        "base_sha", "head_sha", "tree_sha", "evidence_id", "api_url")
            previous = conn.execute(
                "SELECT * FROM effects WHERE ticket_id=?", (ticket_id,)
            ).fetchall()
            for old in previous:
                old_intent = loads(old["intent"], {}) or {}
                if any(old_intent.get(k) != intent.get(k) for k in identity):
                    raise LedgerRefused("the effect target or candidate changed")
                if old["status"] in (DISPATCHED, UNKNOWN):
                    raise LedgerRefused("an unresolved effect blocks dispatch")
                if old["kind"] == kind and old["status"] == CONFIRMED:
                    raise LedgerRefused("the effect is already confirmed")
                if old["status"] == NOT_APPLIED:
                    proof = loads(old["receipt"], {}) or {}
                    if proof.get("not_applied_proof") not in ("remote_rejected", "not_dispatched"):
                        raise LedgerRefused("the old result lacks proof of non-application")
            if kind == "pr":
                if not any(row["kind"] == "push" and row["status"] == CONFIRMED
                           for row in previous):
                    raise LedgerRefused("PR requires a confirmed push")
            if approval_id:
                auth = conn.execute("SELECT * FROM approvals WHERE id=?", (approval_id,)).fetchone()
                if not auth or auth["ticket_id"] != ticket_id:
                    raise LedgerRefused("approval belongs to another ticket")
                scope = loads(auth["scope"], {}) or {}
                for k, v in (("repo", "repo"), ("remote", "remote"),
                             ("provider", "provider"), ("project", "project"), ("api_url", "api_url"), ("branch", "branch"),
                             ("base_sha", "base_sha"), ("candidate_sha", "head_sha"),
                             ("evidence_id", "evidence_id")):
                    if scope.get(k, "") != intent.get(v, ""):
                        raise LedgerRefused("approval scope does not match the effect")
                if consume_approval:
                    if scope.get("action") != intent.get("action"):
                        raise LedgerRefused("approval action does not match")
                elif not (kind == "pr" and auth["status"] == "consumed"
                          and scope.get("action") == "push_and_pull_request"
                          and any(row["kind"] == "push" and row["status"] == CONFIRMED
                                  and row["approval_id"] == approval_id for row in previous)):
                    raise LedgerRefused("PR continuation requires its consumed push approval")
                if auth["expires_at"] is not None and auth["expires_at"] < now():
                    raise LedgerRefused("approval expired")
            if approval_id and consume_approval and self.approvals is not None:
                consumed = self.approvals.consume_in(
                    conn,
                    approval_id,
                    int(intent.get("epoch", 0)),
                    str(intent.get("head_sha", "")),
                    int(intent.get("policy_revision", 0)),
                )
                if not consumed:
                    raise LedgerRefused("the approval could not be consumed")
            conn.execute(
                "INSERT INTO effects(id, ticket_id, kind, status, intent, receipt, error, "
                "owner, lease_expires, fencing, attempt, approval_id, required, created_at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    effect_id, ticket_id, kind, DISPATCHED, dumps(intent), "{}", "",
                    owner, expires, attempt, attempt, approval_id,
                    1 if required else 0, now(), now(),
                ),
            )
            self.engine.log(
                conn, owner or "core", "effect.dispatched",
                {"ticket": ticket_id, "effect": effect_id, "kind": kind, "attempt": attempt},
            )

        try:
            self.engine.write(_w)
        except LedgerRefused as exc:
            return {"ok": False, "error": str(exc)}
        except Exception as exc:
            return {"ok": False, "error": "the effect could not be recorded: " + str(exc)[:200]}
        # The token of the attempt: the owner has to show it when it
        # settles the effect.
        return {"ok": True, "id": effect_id, "kind": kind, "fencing": token["attempt"]}

    def record_unknown(
        self,
        ticket_id: str,
        kind: str,
        intent: Dict[str, Any],
        error: str,
        owner: str = "",
        approval_id: str = "",
    ) -> Dict[str, Any]:
        """An effect that could not even be started is unknown.

        The row is still written: the fact that something was intended
        and that nobody can say what happened is exactly what a human
        has to look at.
        """
        effect_id = uid("eff")

        def _w(conn):
            attempt = self._next_attempt(conn, ticket_id, kind)
            conn.execute(
                "INSERT INTO effects(id, ticket_id, kind, status, intent, receipt, error, "
                "owner, lease_expires, fencing, attempt, approval_id, required, created_at, updated_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    effect_id, ticket_id, kind, UNKNOWN, dumps(intent), "{}", error[:800],
                    owner, None, attempt, attempt, approval_id, 1, now(), now(),
                ),
            )
            self.engine.log(
                conn, owner or "core", "effect.unknown",
                {"ticket": ticket_id, "effect": effect_id, "kind": kind},
            )

        try:
            self.engine.write(_w)
        except Exception as exc:
            return {"ok": False, "error": str(exc)[:200]}
        return {"ok": True, "id": effect_id, "kind": kind}

    # ------------------------------------------------------------- settle
    def _settle(
        self,
        effect_id: str,
        status: str,
        receipt: Optional[Dict[str, Any]] = None,
        error: str = "",
        fencing: Optional[int] = None,
        from_statuses: Any = (DISPATCHED,),
    ) -> bool:
        """A compare and set on the effect id, its status and its token."""
        payload = dumps(receipt or {})
        wanted = tuple(from_statuses)

        if fencing is None:
            return False
        if status == NOT_APPLIED and (receipt or {}).get("not_applied_proof") not in (
            "remote_rejected", "not_dispatched"
        ):
            return False

        def _w(conn):
            cur = conn.execute(
                "UPDATE effects SET status=?, receipt=?, error=?, updated_at=? "
                "WHERE id=? AND status IN ("
                + ",".join("?" for _ in wanted)
                + ") AND fencing=?",
                (status, payload, error[:800], now(), effect_id) + wanted + (fencing,),
            )
            if cur.rowcount != 1:
                raise RuntimeError("the effect changed under us")
            self.engine.log(
                conn, "core", "effect." + status,
                {"effect": effect_id, "error": error[:200]},
            )

        try:
            self.engine.write(_w)
            return True
        except RuntimeError:
            return False
        except Exception:
            return False

    def confirm(
        self,
        effect_id: str,
        receipt: Dict[str, Any],
        from_statuses: Any = (DISPATCHED,),
        fencing: Optional[int] = None,
    ) -> bool:
        return self._settle(effect_id, CONFIRMED, receipt, "", fencing, from_statuses)

    def not_applied(
        self,
        effect_id: str,
        error: str,
        receipt: Optional[Dict[str, Any]] = None,
        from_statuses: Any = (DISPATCHED,),
        fencing: Optional[int] = None,
    ) -> bool:
        return self._settle(effect_id, NOT_APPLIED, receipt or {}, error, fencing, from_statuses)

    def mark_unknown(
        self,
        effect_id: str,
        error: str,
        receipt: Optional[Dict[str, Any]] = None,
        from_statuses: Any = (DISPATCHED,),
        fencing: Optional[int] = None,
    ) -> bool:
        return self._settle(effect_id, UNKNOWN, receipt or {}, error, fencing, from_statuses)

    # -------------------------------------------------------------- lease
    def renew(self, effect_id: str, owner: str, lease_s: int = 900) -> bool:
        """The owner says it is still working on the effect."""
        def _w(conn):
            cur = conn.execute(
                "UPDATE effects SET lease_expires=?, updated_at=? "
                "WHERE id=? AND status=? AND owner=?",
                (now() + lease_s, now(), effect_id, DISPATCHED, owner),
            )
            if cur.rowcount != 1:
                raise RuntimeError("the lease could not be renewed")

        try:
            self.engine.write(_w)
            return True
        except Exception:
            return False

    def recover(self) -> List[Dict[str, Any]]:
        """Effects whose owner is gone become unknown.

        An effect whose owner still has a heartbeat is left alone: a
        process that is alive is not a crash.
        """
        stale = self.engine.rows(
            "SELECT * FROM effects WHERE status=? AND (lease_expires IS NULL OR lease_expires < ?)",
            (DISPATCHED, now()),
        )
        recovered: List[Dict[str, Any]] = []
        for effect in stale:
            owner = effect.get("owner") or ""
            alive = False
            if owner:
                row = self.engine.row(
                    "SELECT heartbeat_at FROM workers WHERE id=?", (owner,)
                )
                if row and row.get("heartbeat_at") and float(row["heartbeat_at"]) > now() - 120:
                    alive = True
            if alive:
                continue
            if self._settle(
                effect["id"],
                UNKNOWN,
                {},
                "the owner of the effect disappeared; nobody can say what happened",
                int(effect.get("fencing", 0)),
            ):
                recovered.append(effect)
                self._ticket_unknown(effect["ticket_id"])
        return recovered

    def _ticket_unknown(self, ticket_id: str) -> None:
        """The task follows its effects: an unknown effect makes the task
        unknown, never failed."""
        from . import state as st

        view = self.view(ticket_id)
        receipt = view.get("receipt") or {}
        error = "an effect of the task is unknown: nobody can say what happened"
        try:
            self.engine.write(
                lambda conn: conn.execute(
                    "UPDATE tickets SET status=?, error=?, effect_receipt=?, updated_at=? "
                    "WHERE id=? AND status=?",
                    (st.UNKNOWN, error, dumps(receipt), now(), ticket_id, st.DISPATCHING),
                )
            )
        except Exception:
            pass

    def reconcile(self, ticket_id: str, git: Any = None) -> Dict[str, Any]:
        """Look at the world and settle the effects that are unknown.

        Nothing is executed again.  The remote is read and the effect is
        settled with what the remote really shows: this is the
        reconciliation of an unknown outcome, not a replay.
        """
        for effect in self.for_ticket(ticket_id):
            if effect["status"] != UNKNOWN:
                continue
            intent = effect.get("intent") or {}
            if effect["kind"] != "push" or git is None:
                continue
            branch = intent.get("branch", "")
            head = intent.get("head_sha", "")
            target = getattr(git, "repo", None)
            if target is not None and any(target.get(a, default) != intent.get(b, default)
                                         for a, b, default in (("url", "remote", ""), ("name", "repo", ""),
                                                               ("provider", "provider", "git"), ("project", "project", ""))):
                continue  # reconcile only the exact recorded target
            try:
                answer = git.remote_ref(ticket_id, branch)
            except Exception as exc:
                answer = {
                    "answered": False,
                    "sha": "",
                    "error": "the remote could not be reached: " + str(exc)[:200],
                }
            remote = answer.get("sha", "")
            proof = {"sha": head, "remote_sha": remote, "branch": branch}
            if remote and remote == head:
                proof["verified"] = True
                self.confirm(effect["id"], proof, from_statuses=(UNKNOWN,), fencing=effect["fencing"])
            elif not answer.get("answered"):
                # The remote did not answer.  Nobody can say what happened
                # there, so the effect stays unknown and is reconciled
                # later, never replayed.
                continue
            # Absence or a different current ref does not prove that a
            # previous push never landed (it may have been moved/deleted).
            # Stay UNKNOWN and never replay from absence alone.
        return self.view(ticket_id)

    # --------------------------------------------------------------- read
    def for_ticket(self, ticket_id: str) -> List[Dict[str, Any]]:
        rows = self.engine.rows(
            "SELECT * FROM effects WHERE ticket_id=? ORDER BY created_at", (ticket_id,)
        )
        for row in rows:
            row["intent"] = loads(row.get("intent"), {})
            row["receipt"] = loads(row.get("receipt"), {})
        return rows

    def view(self, ticket_id: str) -> Dict[str, Any]:
        """What the ledger says about a task.

        The status of the task is the status of its effects, never
        something else.
        """
        effects = self.for_ticket(ticket_id)
        if not effects:
            return {"status": "none", "effects": [], "missing": []}
        confirmed = [e for e in effects if e["status"] == CONFIRMED]
        # Only the latest attempt of every kind counts: an attempt that was
        # taken over says nothing about the task any more.
        latest: Dict[str, Dict[str, Any]] = {}
        for row in effects:
            kind = row["kind"]
            current = latest.get(kind)
            if current is None or int(row.get("attempt", 0)) >= int(current.get("attempt", 0)):
                latest[kind] = row
        # A task that was approved for a push and a pull request needs both
        # of them confirmed before it may be done.
        actions = set()
        for row in effects:
            action = (row.get("intent") or {}).get("action", "")
            if action:
                actions.add(action)
        needed = ["push", "pr"] if "push_and_pull_request" in actions else sorted(latest.keys())
        missing = []
        for kind in needed:
            row = latest.get(kind)
            if row is None:
                missing.append({"kind": kind, "status": "missing", "id": ""})
            elif row["status"] != CONFIRMED:
                missing.append({"kind": kind, "status": row["status"], "id": row["id"]})
        unknown = [e for e in effects if e["status"] in (UNKNOWN, DISPATCHED)]
        not_applied = [e for e in latest.values() if e["status"] == NOT_APPLIED]
        confirmed = [e for e in latest.values() if e["status"] == CONFIRMED]
        if unknown:
            status = UNKNOWN
        elif not missing:
            status = CONFIRMED
        elif confirmed and (not_applied or missing):
            status = PARTIAL
        elif not_applied:
            status = NOT_APPLIED
        else:
            status = PARTIAL
        receipt = {
            "effects": [
                {
                    "id": e["id"],
                    "kind": e["kind"],
                    "status": e["status"],
                    "attempt": e["attempt"],
                    "receipt": e["receipt"],
                    "error": e.get("error", ""),
                }
                for e in effects
            ],
            "confirmed": len(confirmed),
            "missing": len(missing),
        }
        return {"status": status, "effects": effects, "missing": missing, "receipt": receipt}
