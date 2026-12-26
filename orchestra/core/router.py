"""The router: one long lived session that talks to people.

The router receives every event, keeps the global memory, dispatches work
and is the only surface that can reply to a human.  It has no execution
tools at all: it cannot read files, cannot run a shell command, cannot do
the work itself.  That is enforced in code (see tools.py), not by a prompt.

Batching: events that arrive while a decision is being made are collected
and judged in the next pass, one evaluation per thread.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Tuple

from .models import ReplyContext
from .store import Engine, dumps, loads, now, uid


def normalise_goal(goal: str) -> str:
    text = (goal or "").lower().strip()
    text = " ".join(text.split())
    return text.rstrip(".")


class Router:
    def __init__(self, system: Any):
        self.system = system
        self.engine: Engine = system.engine

    @property
    def tools(self):
        from .tools import RouterTools

        return RouterTools(self)

    # --------------------------------------------------------------- intake
    def ingest(
        self,
        source_id: str,
        thread_key: str,
        author: str,
        body: str,
        author_listed: bool = True,
        mentions_agent: bool = False,
        external_id: Optional[str] = None,
        title: str = "",
    ) -> str:
        """A trigger arrives from a source."""
        thread = self.engine.row(
            "SELECT * FROM threads WHERE source_id=? AND external_id=?", (source_id, thread_key)
        )
        if not thread:
            tid = uid("thr")

            def _t(conn):
                conn.execute(
                    "INSERT INTO threads(id, source_id, external_id, title, state, created_at) "
                    "VALUES (?,?,?,?,?,?)",
                    (tid, source_id, thread_key, title or thread_key, "open", now()),
                )

            self.engine.write(_t)
            thread_id = tid
        else:
            thread_id = thread["id"]

        eid = uid("evt")

        def _e(conn):
            conn.execute(
                "INSERT INTO events(id, thread_id, source_id, external_id, author, author_listed, "
                "mentions_agent, body, body_len, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (
                    eid, thread_id, source_id, external_id, author,
                    1 if author_listed else 0, 1 if mentions_agent else 0,
                    body, len(body or ""), now(),
                ),
            )
            self.engine.log(conn, "source", "event.ingested", {"thread": thread_id, "author": author})

        self.engine.write(_e)
        return eid

    # ------------------------------------------------------------ main loop
    def tick(self) -> Dict[str, Any]:
        summary = {"pass_through": 0, "ignored": 0, "accepted": 0, "deferred": 0, "observed": 0}
        summary["pass_through"] = self._pass_through()
        summary.update(self._admit())
        return summary

    def _pass_through(self) -> int:
        count = 0
        threads = self.engine.rows(
            "SELECT * FROM threads WHERE owner_worker IS NOT NULL AND state='open'"
        )
        for thread in threads:
            worker = self.engine.row("SELECT * FROM workers WHERE id=?", (thread["owner_worker"],))
            if not worker or worker["status"] in ("done", "failed", "stopped"):
                continue
            events = self.engine.rows(
                "SELECT * FROM events WHERE thread_id=? AND decision IS NULL", (thread["id"],)
            )
            for event in events:
                self.system.workers.deliver(thread["owner_worker"], event)
                count += 1
        return count

    def _admit(self) -> Dict[str, int]:
        counters = {"ignored": 0, "accepted": 0, "deferred": 0, "observed": 0}
        rules = self.system.rules()
        mode = self.system.settings().get("mode", "observe")
        threads = self.engine.rows("SELECT * FROM threads WHERE state='open'")
        for thread in threads:
            pending = self.engine.rows(
                "SELECT * FROM events WHERE thread_id=? AND decision IS NULL ORDER BY created_at",
                (thread["id"],),
            )
            if not pending:
                continue
            history = self.engine.rows(
                "SELECT * FROM events WHERE thread_id=? ORDER BY created_at", (thread["id"],)
            )
            for event in pending:
                fast = self.system.admission.stage1_fast_table(event, rules)
                if fast["class"] == "ignore":
                    self._record_decision(event, "ignore", {"reason": fast["reason"], "stage": "fast_table"})
                    counters["ignored"] += 1
                    continue
                decision = self.system.admission.stage2_judge(event, thread, history, rules, mode=mode)
                if decision.action == "accept" and mode != "auto":
                    self._record_decision(event, "observed", decision.to_json())
                    self._record_would_have_acted(thread, event, decision)
                    counters["observed"] += 1
                    continue
                self._record_decision(event, decision.action, decision.to_json())
                if decision.action == "accept":
                    goal = decision.goal or event["body"]
                    if self._is_duplicate(thread["id"], goal):
                        self._record_decision(
                            event,
                            "ignore",
                            {"reason": "Duplicate of a request already being worked on.", "stage": "dedupe"},
                        )
                        counters["ignored"] += 1
                        continue
                    self.route_task(
                        thread["id"],
                        goal,
                        decision.quotes,
                        decision.rules_applied,
                        source_event=event["id"],
                        kind=decision.kind,
                        repo=decision.repo,
                    )
                    counters["accepted"] += 1
                elif decision.action == "defer":
                    counters["deferred"] += 1
                else:
                    counters["ignored"] += 1
        return counters

    def _record_decision(self, event: Dict[str, Any], decision: str, payload: Dict[str, Any]) -> None:
        def _w(conn):
            conn.execute(
                "UPDATE events SET decision=?, decision_json=? WHERE id=?",
                (decision, dumps(payload), event["id"]),
            )
            self.engine.log(
                conn,
                "router",
                "admission." + decision,
                {"event": event["id"], "author": event["author"], "reason": payload.get("reason", "")},
            )

        self.engine.write(_w)

    def _record_would_have_acted(self, thread: Dict[str, Any], event: Dict[str, Any], decision: Any) -> None:
        content = (
            "Would accept: " + (decision.goal or event["body"]) + "\n"
            "Quotes: " + dumps(decision.quotes)
        )

        def _w(conn):
            self.engine.log(
                conn,
                "router",
                "observe.would_accept",
                {"thread": thread["id"], "event": event["id"], "goal": decision.goal},
            )
            conn.execute(
                "INSERT INTO space(id, section, title, content, updated_at) VALUES (?,?,?,?,?)",
                (uid("sp"), "review", "would have acted: " + (thread["title"] or thread["id"]), content, now()),
            )

        self.engine.write(_w)

    def _is_duplicate(self, thread_id: str, goal: str) -> bool:
        target = normalise_goal(goal)
        for ticket in self.engine.rows(
            "SELECT * FROM tickets WHERE thread_id=? AND status IN ('open','running','awaiting_approval')",
            (thread_id,),
        ):
            if normalise_goal(ticket["goal"]) == target:
                return True
        return False

    # ------------------------------------------------------------- dispatch
    def route_task(
        self,
        thread_id: str,
        goal: str,
        quotes: Dict[str, str],
        rules: List[str],
        source_event: str = "",
        kind: str = "code",
        repo: str = "",
    ) -> str:
        """One transaction: ticket, mandate, worker, outbox entries."""
        repo_id = ""
        if repo and self.system.repos is not None:
            row = self.system.repos.get(repo)
            if row:
                repo_id = row["id"]
        ticket_id = uid("tkt")
        mandate = {
            "goal": goal,
            "quotes": quotes,
            "rules_applied": rules,
            "source_event": source_event,
            "decided_at": now(),
            "decided_by": "router",
            "authority": "team rule + explicit request",
            "created_in_mode": self.system.settings().get("mode", "observe"),
            "kind": kind,
            "repo": repo,
        }

        def _w(conn):
            conn.execute(
                "INSERT INTO tickets(id, thread_id, goal, mandate, status, kind, repo_id, "
                "created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (ticket_id, thread_id, goal, dumps(mandate), "queued", kind, repo_id, now(), now()),
            )
            conn.execute("UPDATE threads SET ticket_id=?, state='open' WHERE id=?", (ticket_id, thread_id))
            self.engine.log(
                conn, "router", "ticket.created",
                {"ticket": ticket_id, "goal": goal, "kind": kind, "repo": repo, "quotes": quotes},
            )
            conn.execute(
                "INSERT INTO space(id, section, title, content, updated_at) VALUES (?,?,?,?,?)",
                (uid("sp"), "wip", goal, "ticket " + ticket_id + " - kind " + kind, now()),
            )

        self.engine.write(_w)
        worker_id = self.system.workers.spawn(ticket_id, thread_id)
        self.system.workers.subscribe_thread(worker_id, thread_id)

        def _o(conn):
            self.engine.enqueue(conn, "worker.start", {"worker_id": worker_id, "ticket_id": ticket_id})

        self.engine.write(_o)
        return ticket_id

    def create_task(
        self,
        goal: str,
        kind: str = "code",
        repo: str = "",
        source: str = "api",
        thread: str = "",
        author: str = "human",
        quoted: str = "",
    ) -> Dict[str, Any]:
        """A task assigned directly (API, CLI, schedule), bypassing admission.

        The mandate records the human instruction as the authority."""
        source_id = self.system.ensure_source(source)
        thread_key = thread or ("task-" + uid("x")[:8])
        event_id = self.ingest(
            source_id=source_id,
            thread_key=thread_key,
            author=author,
            body=goal,
            author_listed=True,
            mentions_agent=True,
            title=thread_key,
        )
        thread_row = self.engine.row(
            "SELECT * FROM threads WHERE source_id=? AND external_id=?", (source_id, thread_key)
        )
        quotes = {
            "discussion": quoted or goal,
            "specific_change": goal,
            "settled_direction": quoted or goal,
        }
        ticket_id = self.route_task(
            thread_row["id"], goal, quotes, ["direct-assignment"], source_event=event_id,
            kind=kind, repo=repo,
        )
        return {"ticket_id": ticket_id, "thread_id": thread_row["id"], "event_id": event_id}

    # ---------------------------------------------------------------- reply
    def reply_to_human(self, thread_id: str, text: str) -> Dict[str, Any]:
        thread = self.engine.row("SELECT * FROM threads WHERE id=?", (thread_id,))
        if not thread:
            return {"ok": False, "error": "unknown thread"}
        limited = self._apply_reply_limits(text, thread["source_id"])
        return self.system.sink.send(thread["source_id"], thread_id, limited, kind="reply")

    def _apply_reply_limits(self, text: str, source_id: str) -> str:
        settings = self.system.settings()
        limits = settings.get("channel_reply_limits", {})
        limit = limits.get(source_id, settings.get("reply_word_limit", 60))
        max_questions = settings.get("max_questions_per_reply", 1)
        words = (text or "").split()
        if sum(1 for w in words if w.endswith("?")) > max_questions:
            trimmed = " ".join(words)
            while trimmed.count("?") > max_questions:
                idx = trimmed.rfind("?")
                trimmed = trimmed[:idx].rstrip() + "."
                trimmed = trimmed.replace("?.", ".")
            words = trimmed.split()
        if len(words) > limit:
            words = words[:limit] + ["..."]
        return " ".join(words)

    def compose_reply(self, report: Dict[str, Any]) -> str:
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (report["ticket_id"],))
        thread = self.engine.row("SELECT * FROM threads WHERE id=?", (ticket["thread_id"],)) if ticket else None
        settings = self.system.settings()
        ctx = ReplyContext(
            thread=thread or {},
            result=report,
            word_limit=settings.get("reply_word_limit", 60),
            questions=report.get("questions", []),
        )
        text = self.system.model.reply(ctx)
        return self._apply_reply_limits(text, (thread or {}).get("source_id", "chat"))

    def handle_report(self, report: Dict[str, Any]) -> Dict[str, Any]:
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (report["ticket_id"],))
        if not ticket:
            return {"ok": False}
        summary = report.get("summary", "")
        extra = ""
        if report.get("pr_url"):
            extra = " PR: " + report["pr_url"]
        elif report.get("error"):
            extra = " " + report["error"][:120]
        text = self.compose_reply(report) + extra
        record = self.reply_to_human(ticket["thread_id"], text)
        status = report.get("status", "done")
        section = "review" if status == "done" else "wip"
        self.system.space.write(
            section, ticket["goal"], status + ": " + summary[:500], actor="router"
        )

        def _w(conn):
            conn.execute("UPDATE tickets SET updated_at=? WHERE id=?", (now(), ticket["id"]))
            if status == "done":
                conn.execute("UPDATE threads SET state='done' WHERE id=?", (ticket["thread_id"],))

        self.engine.write(_w)
        return record

    def handle_approval_request(self, payload: Dict[str, Any]) -> Dict[str, Any]:
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (payload["ticket_id"],))
        if not ticket:
            return {"ok": False}
        text = (
            "Can not finish without approval: "
            + payload.get("action", "an action")
            + ". Reason: "
            + payload.get("reason", "")
            + ". Approve? (yes/no)"
        )
        return self.reply_to_human(ticket["thread_id"], text)
