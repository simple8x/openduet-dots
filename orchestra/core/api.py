"""HTTP API and webhook intake, on the standard library only.

Endpoints:

    GET  /health              liveness and mode
    GET  /metrics             counters and budget state
    GET  /tasks               list tasks (filter by status, kind, repo)
    GET  /tasks/<id>          one task with artifacts and audit trail
    GET  /approvals           pending approvals
    GET  /repos               registered repositories
    GET  /space               shared context
    POST /tasks               assign a task
    POST /approvals/<id>      approve or deny
    POST /mode                switch observe/auto
    POST /webhooks/<source>   incoming event from a source

Writes need the token (settings server.token_env, default ORCHESTRA_API_TOKEN),
passed as the X-Orchestra-Token header.  Reads are open unless
server.allow_unauthenticated_reads is false.
"""

from __future__ import annotations

import json
import os
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlparse

from .store import dumps, loads, now


class ApiHandler(BaseHTTPRequestHandler):
    server_version = "Orchestra/1.0"
    system: Any = None
    token: str = ""

    # ------------------------------------------------------------- helpers
    def log_message(self, fmt: str, *args: Any) -> None:  # quieter logs
        pass

    def _send(self, code: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False, indent=2, default=str).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        raw = self.rfile.read(length).decode("utf-8", "replace")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            return {}
        return data if isinstance(data, dict) else {}

    def _authorised(self, write: bool) -> bool:
        """Every endpoint needs the token unless reads are explicitly opened.

        Reading task data, audit logs and the shared context is still data
        leak, so the default is: token required for everything.
        """
        if not self.token:
            return False
        supplied = self.headers.get("X-Orchestra-Token") or ""
        if secrets.compare_digest(supplied, self.token):
            return True
        if not write:
            return bool(self.system.settings().get("server", {}).get("allow_unauthenticated_reads", False))
        return False

    # ------------------------------------------------------------------ GET
    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)
        if not self._authorised(False):
            return self._send(401, {"error": "unauthorised"})
        system = self.system
        try:
            if path == "/health":
                return self._send(200, self._health())
            if path == "/metrics":
                return self._send(200, self._metrics())
            if path == "/tasks":
                return self._send(200, {"tasks": self._tasks(query)})
            if path.startswith("/tasks/"):
                return self._send(200, self._task(path.split("/")[-1]))
            if path == "/approvals":
                return self._send(200, {"approvals": system.approvals.pending()})
            if path == "/repos":
                return self._send(200, {"repos": system.repos.list()})
            if path == "/space":
                return self._send(200, {"space": system.space.read(query.get("section", [None])[0])})
            if path == "/schedules":
                return self._send(200, {"schedules": system.scheduler.list()})
            if path == "/audit":
                return self._send(200, {"audit": system.engine.audit_rows(100)})
        except Exception as exc:
            return self._send(500, {"error": str(exc)[:400]})
        return self._send(404, {"error": "not found", "path": path})

    # ----------------------------------------------------------------- POST
    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        if not self._authorised(True):
            return self._send(401, {"error": "unauthorised"})
        system = self.system
        body = self._body()
        try:
            if path == "/tasks":
                goal = (body.get("goal") or "").strip()
                if not goal:
                    return self._send(400, {"error": "goal is required"})
                result = system.router.create_task(
                    goal=goal,
                    kind=body.get("kind", "code"),
                    repo=body.get("repo", ""),
                    source=body.get("source", "api"),
                    thread=body.get("thread", ""),
                    author=body.get("author", "human"),
                    quoted=body.get("quoted", ""),
                )
                return self._send(201, result)
            if path.startswith("/approvals/"):
                approval_id = path.split("/")[-1]
                decision = body.get("decision", "")
                approved = decision in ("approve", "approved", "yes", "true")
                ticket_id = system.approvals.decide(
                    approval_id, approved, note=body.get("note", "")
                )
                if not ticket_id:
                    return self._send(404, {"error": "unknown or already decided approval"})
                return self._send(200, {"ticket_id": ticket_id, "approved": approved})
            if path == "/mode":
                mode = body.get("mode", "")
                if mode not in ("observe", "auto"):
                    return self._send(400, {"error": "mode must be observe or auto"})
                system.set_mode(mode)
                return self._send(200, {"mode": mode})
            if path.startswith("/webhooks/"):
                source_name = path.split("/")[-1]
                source_id = system.ensure_source(source_name)
                event_id = system.router.ingest(
                    source_id=source_id,
                    thread_key=body.get("thread", "general"),
                    author=body.get("author", "webhook"),
                    body=body.get("body", ""),
                    author_listed=bool(body.get("listed", True)),
                    mentions_agent=bool(body.get("mentions", False)),
                    title=body.get("title", ""),
                )
                return self._send(201, {"event_id": event_id})
        except Exception as exc:
            return self._send(500, {"error": str(exc)[:400]})
        return self._send(404, {"error": "not found", "path": path})

    # ------------------------------------------------------------- payloads
    def _health(self) -> Dict[str, Any]:
        system = self.system
        return {
            "status": "ok",
            "mode": system.mode(),
            "provider": system.model.name,
            "search_provider": system.researcher.provider_name(),
            "workers_running": system.engine.rows(
                "SELECT COUNT(*) AS n FROM workers WHERE status='running'"
            )[0]["n"],
            "open_tasks": system.engine.rows(
                "SELECT COUNT(*) AS n FROM tickets WHERE status IN ('open','running','awaiting_approval')"
            )[0]["n"],
            "at": now(),
        }

    def _metrics(self) -> Dict[str, Any]:
        system = self.system
        by_status = {
            row["status"]: row["n"]
            for row in system.engine.rows(
                "SELECT status, COUNT(*) AS n FROM tickets GROUP BY status"
            )
        }
        return {
            "counters": system.engine.metrics(),
            "tickets_by_status": by_status,
            "budget": system.scheduler.budget_state(),
        }

    def _tasks(self, query: Dict[str, List[str]]) -> List[Dict[str, Any]]:
        sql = "SELECT * FROM tickets"
        clauses: List[str] = []
        args: List[Any] = []
        status = query.get("status", [None])[0]
        kind = query.get("kind", [None])[0]
        if status:
            clauses.append("status=?")
            args.append(status)
        if kind:
            clauses.append("kind=?")
            args.append(kind)
        if clauses:
            sql += " WHERE " + " AND ".join(clauses)
        sql += " ORDER BY created_at DESC LIMIT 100"
        rows = self.system.engine.rows(sql, args)
        for row in rows:
            row["mandate"] = loads(row.get("mandate"), {})
        return rows

    def _task(self, ticket_id: str) -> Dict[str, Any]:
        system = self.system
        ticket = system.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        if not ticket:
            return {"error": "not found"}
        ticket["mandate"] = loads(ticket.get("mandate"), {})
        return {
            "ticket": ticket,
            "artifacts": system.engine.rows(
                "SELECT * FROM artifacts WHERE ticket_id=?", (ticket_id,)
            ),
            "audit": system.engine.audit_rows(50),
            "approvals": system.engine.rows(
                "SELECT * FROM approvals WHERE ticket_id=?", (ticket_id,)
            ),
        }


class ApiServer:
    def __init__(self, system: Any, host: str = "", port: int = -1, token: str = ""):
        self.system = system
        settings = system.settings().get("server", {})
        self.host = host or settings.get("host", "127.0.0.1")
        # port -1 -> the configured port, 0 -> an ephemeral port
        self.port = int(settings.get("port", 8787)) if port < 0 else int(port)
        self.token = token or system.api_token()
        self.httpd = None

    def start(self) -> threading.Thread:
        handler = type("BoundApiHandler", (ApiHandler,), {"system": self.system, "token": self.token})
        self.httpd = ThreadingHTTPServer((self.host, self.port), handler)
        self.port = self.httpd.server_address[1]
        thread = threading.Thread(target=self.httpd.serve_forever, daemon=True, name="api")
        thread.start()
        return thread

    def stop(self) -> None:
        if self.httpd:
            self.httpd.shutdown()
