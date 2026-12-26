"""The watchdog: a supervisor that checks progress, not only liveness.

Liveness means "the process is still there".  Progress means "the worker is
still moving toward the goal".  The prototype this is modelled on tracks
retries and health; that is liveness.  Here the supervisor additionally
detects drift (the same step repeated) and stops work when the policy mode
is switched off (the kill switch).
"""

from __future__ import annotations

from typing import Any, Dict, List

from .store import Engine, loads, now


class Watchdog:
    def __init__(self, system: Any):
        self.system = system
        self.engine: Engine = system.engine

    def sweep(self) -> Dict[str, Any]:
        settings = self.system.settings()
        timeout = settings.get("progress_timeout_s", 180)
        max_attempts = settings.get("max_attempts", 3)
        backoff = settings.get("retry_backoff_s", 30)
        mode = settings.get("mode", "observe")
        report = {"retried": [], "escalated": [], "stopped": []}

        workers = self.engine.rows("SELECT * FROM workers WHERE status IN ('running','idle')")
        for worker in workers:
            ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (worker["ticket_id"],))
            if not ticket:
                continue
            mandate = loads(ticket["mandate"], {}) or {}

            # Kill switch: work that started in auto mode stops when the mode
            # is turned off.
            if mandate.get("created_in_mode") == "auto" and mode != "auto":
                self.system.workers.stop(ticket["id"], "mode switched to " + mode)
                report["stopped"].append(ticket["id"])
                continue

            last = worker["last_progress"] or worker["heartbeat_at"] or worker["created_at"]
            if now() - last < timeout:
                continue

            context = loads(worker["context"], {}) or {}
            notes = context.get("notes", [])
            drifted = len(notes) >= 3 and len(set(notes[-3:])) == 1
            attempts = worker["attempts"]

            if drifted or attempts >= max_attempts:
                def _escalate(conn):
                    conn.execute(
                        "UPDATE workers SET status='failed', heartbeat_at=? WHERE id=?",
                        (now(), worker["id"]),
                    )
                    conn.execute(
                        "UPDATE tickets SET status='failed', updated_at=? WHERE id=?", (now(), ticket["id"])
                    )
                    self.engine.log(
                        conn,
                        "supervisor",
                        "supervisor.escalate",
                        {
                            "ticket": ticket["id"],
                            "worker": worker["id"],
                            "reason": "drift" if drifted else "no progress",
                            "attempts": attempts,
                        },
                    )
                    self.engine.enqueue(
                        conn,
                        "supervisor.escalate",
                        {
                            "ticket_id": ticket["id"],
                            "thread_id": ticket["thread_id"],
                            "goal": ticket["goal"],
                            "reason": "drift" if drifted else "no progress",
                        },
                    )

                self.engine.write(_escalate)
                report["escalated"].append(ticket["id"])
                continue

            def _retry(conn):
                conn.execute(
                    "UPDATE workers SET status='idle', next_retry=?, heartbeat_at=? WHERE id=?",
                    (now() + backoff * attempts, now(), worker["id"]),
                )
                self.engine.log(
                    conn,
                    "supervisor",
                    "supervisor.retry",
                    {"ticket": ticket["id"], "worker": worker["id"], "attempts": attempts + 1},
                )

            self.engine.write(_retry)
            report["retried"].append(ticket["id"])
        return report
