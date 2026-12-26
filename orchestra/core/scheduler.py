"""Scheduler: recurring tasks, budgets and concurrency.

* A schedule is a cron expression plus a payload.  When it is due the
  scheduler creates a task through the router, so a scheduled task goes
  through the same mandate and audit path as a human request.
* Budgets are enforced per hour: a maximum number of tasks and a maximum
  cost.  When the budget is spent the scheduler skips and logs, it does not
  queue forever.
* Concurrency is enforced: at most N workers run at the same time.
"""

from __future__ import annotations

import calendar
import time
from typing import Any, Dict, List, Optional

from .store import dumps, loads, now, uid

ALIASES = {
    "@hourly": "0 * * * *",
    "@daily": "0 0 * * *",
    "@midnight": "0 0 * * *",
    "@weekly": "0 0 * * 0",
    "@monthly": "0 0 1 * *",
}


def _parse_field(field: str, low: int, high: int) -> List[int]:
    values: List[int] = []
    for part in field.split(","):
        part = part.strip()
        if part == "*":
            values.extend(range(low, high + 1))
            continue
        step = 1
        if "/" in part:
            part, _, step_text = part.partition("/")
            step = int(step_text or 1)
            if part == "*":
                start, end = low, high
            else:
                start, _, end = part.partition("-")
                start = int(start)
                end = int(end) if end else high
        elif "-" in part:
            start_text, _, end_text = part.partition("-")
            start, end = int(start_text), int(end_text)
        else:
            start = end = int(part)
        if part == "*":
            start, end = low, high
        for value in range(start, end + 1, step):
            if low <= value <= high:
                values.append(value)
    return sorted(set(values))


def cron_next(expression: str, after: Optional[float] = None) -> float:
    """Next fire time of a 5 field cron expression."""
    expression = ALIASES.get(expression, expression)
    fields = expression.split()
    if len(fields) != 5:
        raise ValueError("cron expression must have 5 fields: " + expression)
    minute_f, hour_f, dom_f, month_f, dow_f = fields
    minutes = _parse_field(minute_f, 0, 59)
    hours = _parse_field(hour_f, 0, 23)
    doms = _parse_field(dom_f, 1, 31)
    months = _parse_field(month_f, 1, 12)
    dows = _parse_field(dow_f, 0, 6)
    dom_restricted = dom_f != "*"
    dow_restricted = dow_f != "*"

    ts = float(after if after is not None else time.time())
    ts = ts - (ts % 60) + 60
    for _ in range(60 * 24 * 400):  # at most 400 days ahead
        moment = time.localtime(ts)
        if moment.tm_mon not in months:
            ts += 60
            continue
        weekday = (moment.tm_wday + 1) % 7  # cron: 0 = Sunday
        if dom_restricted and dow_restricted:
            day_ok = moment.tm_mday in doms or weekday in dows
        elif dom_restricted:
            day_ok = moment.tm_mday in doms
        elif dow_restricted:
            day_ok = weekday in dows
        else:
            day_ok = True
        if not day_ok:
            ts += 60
            continue
        if moment.tm_hour not in hours:
            ts += 60
            continue
        if moment.tm_min not in minutes:
            ts += 60
            continue
        return ts
    raise ValueError("no fire time found for " + expression)


class Scheduler:
    def __init__(self, system: Any):
        self.system = system
        self.engine = system.engine

    # ---------------------------------------------------------------- CRUD
    def add(
        self,
        name: str,
        cron: str,
        kind: str = "code",
        goal: str = "",
        repo: str = "",
        source: str = "schedule",
        thread: str = "",
        enabled: bool = True,
    ) -> str:
        sid = uid("sch")
        payload = {"goal": goal, "repo": repo, "source": source, "thread": thread}
        nxt = cron_next(cron)

        def _w(conn):
            conn.execute(
                "INSERT INTO schedules(id, name, cron, kind, payload, enabled, next_run, created_at) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (sid, name, cron, kind, dumps(payload), 1 if enabled else 0, nxt, now()),
            )
            self.engine.log(conn, "human", "schedule.added", {"name": name, "cron": cron, "kind": kind})

        self.engine.write(_w)
        return sid

    def list(self) -> List[Dict[str, Any]]:
        return self.engine.rows("SELECT * FROM schedules ORDER BY name")

    def remove(self, schedule_id: str) -> None:
        self.engine.write(
            lambda conn: conn.execute("DELETE FROM schedules WHERE id=?", (schedule_id,))
        )

    def set_enabled(self, schedule_id: str, enabled: bool) -> None:
        self.engine.write(
            lambda conn: conn.execute(
                "UPDATE schedules SET enabled=? WHERE id=?", (1 if enabled else 0, schedule_id)
            )
        )

    # ------------------------------------------------------------- budgets
    def budget_state(self) -> Dict[str, Any]:
        settings = self.system.settings()
        hour_ago = now() - 3600
        started = self.engine.rows(
            "SELECT COUNT(*) AS n FROM tickets WHERE created_at > ?", (hour_ago,)
        )[0]["n"]
        cost = self.engine.rows(
            "SELECT COALESCE(SUM(cost_usd),0) AS c FROM tickets WHERE created_at > ?", (hour_ago,)
        )[0]["c"]
        running = self.engine.rows(
            "SELECT COUNT(*) AS n FROM workers WHERE status IN ('running','idle')"
        )[0]["n"]
        return {
            "tasks_last_hour": started,
            "cost_last_hour": cost,
            "max_tasks_per_hour": settings.get("max_tasks_per_hour", 30),
            "budget_per_hour_usd": settings.get("budget_per_hour_usd", 5.0),
            "running_workers": running,
            "max_workers": settings.get("max_workers", 3),
        }

    def can_start(self) -> bool:
        state = self.budget_state()
        if state["tasks_last_hour"] >= state["max_tasks_per_hour"]:
            return False
        if state["cost_last_hour"] >= state["budget_per_hour_usd"]:
            return False
        if state["running_workers"] >= state["max_workers"]:
            return False
        return True

    # --------------------------------------------------------------- runner
    def run_due(self) -> List[Dict[str, Any]]:
        started: List[Dict[str, Any]] = []
        for schedule in self.list():
            if not schedule["enabled"]:
                continue
            if schedule["next_run"] is None or schedule["next_run"] > now():
                continue
            payload = loads(schedule["payload"], {}) or {}
            if not self.can_start():
                self.engine.write(
                    lambda conn, s=schedule: self.engine.log(
                        conn, "scheduler", "schedule.skipped", {"name": s["name"], "reason": "budget or concurrency"}
                    )
                )
                continue
            result = self.system.router.create_task(
                goal=payload.get("goal") or schedule["name"],
                kind=schedule["kind"],
                repo=payload.get("repo", ""),
                source=payload.get("source", "schedule"),
                thread=payload.get("thread", "") or "schedule-" + schedule["id"],
                author="scheduler",
                quoted=payload.get("goal") or schedule["name"],
            )
            nxt = cron_next(schedule["cron"], now())

            def _w(conn, s=schedule, n=nxt):
                conn.execute(
                    "UPDATE schedules SET last_run=?, next_run=? WHERE id=?", (now(), n, s["id"])
                )
                self.engine.log(conn, "scheduler", "schedule.fired", {"name": s["name"], "ticket": result["ticket_id"]})

            self.engine.write(_w)
            started.append({"schedule": schedule["name"], "ticket_id": result["ticket_id"]})
        return started
