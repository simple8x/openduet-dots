"""Workers: one isolated process per task.

A worker owns one task.  It runs in its own process with a sanitised
environment: no API key, no search key, no database path, no credential of
any kind.  It can only reach the model and the web through the proxy of the
core, and it can only touch files inside its own workspace.

The agent loop runs in that process.  The core keeps the bookkeeping, and
the core performs the side effects (commit, push, pull request) after the
worker finished and after verification passed.

Durability: the conversation is written after every turn, so a task that is
paused for an approval, or a worker that is retried, continues where it
stopped.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from typing import Any, Callable, Dict, List, Optional

from .sandbox import sanitized_env
from .store import Engine, dumps, loads, now, uid

PROMPTS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "prompts")
PACKAGE_PARENT = os.path.dirname(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
)


def load_prompt(name: str) -> str:
    path = os.path.join(PROMPTS_DIR, name)
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read()
    return ""


def _commit_message(summary: str) -> str:
    lines = [line.strip() for line in (summary or "").strip().splitlines() if line.strip()]
    return (lines[0][:120] if lines else "agent change") or "agent change"


class WorkerRuntime:
    def __init__(
        self,
        engine: Engine,
        model: Any,
        space: Any,
        approvals: Any,
        sandbox_root: str,
        researcher: Any = None,
        repos: Any = None,
        proxy: Any = None,
        data_dir: str = "",
    ):
        self.engine = engine
        self.model = model
        self.space = space
        self.approvals = approvals
        self.sandbox_root = sandbox_root
        self.researcher = researcher
        self.repos = repos
        self.proxy = proxy
        self.data_dir = data_dir or os.path.dirname(sandbox_root)
        os.makedirs(sandbox_root, exist_ok=True)
        self.specs_dir = os.path.join(self.data_dir, "specs")
        os.makedirs(self.specs_dir, exist_ok=True)
        os.chmod(self.specs_dir, 0o700)

    # ------------------------------------------------------------- workspace
    def sandbox(self, worker_id: str):
        from .sandbox import WorkerSandbox

        return WorkerSandbox(self.sandbox_root, worker_id)

    def _workspace_for(self, ticket: Dict[str, Any]) -> tuple:
        """Returns (workspace path, git workspace or None, branch)."""
        repo = None
        if ticket.get("repo_id") and self.repos is not None:
            repo = self.repos.get(ticket["repo_id"])
        if repo:
            git = self.repos.workspace(repo, ticket["id"])
            branch = git.create_branch(ticket["id"], ticket["goal"])
            return git.workspace_dir(ticket["id"]), git, branch
        path = os.path.join(self.sandbox_root, ticket["id"])
        os.makedirs(path, exist_ok=True)
        return path, None, ""

    # --------------------------------------------------------------- runtime
    def spawn(self, ticket_id: str, thread_id: str) -> str:
        worker_id = uid("wrk")

        def _w(conn):
            conn.execute(
                "INSERT INTO workers(id, ticket_id, status, attempts, context, created_at) "
                "VALUES (?,?,?,?,?,?)",
                (worker_id, ticket_id, "idle", 0, dumps({"subscribed": [thread_id]}), now()),
            )
            conn.execute("UPDATE tickets SET worker_id=?, updated_at=? WHERE id=?", (worker_id, now(), ticket_id))
            conn.execute(
                "UPDATE threads SET owner_worker=? WHERE id=(SELECT thread_id FROM tickets WHERE id=?)",
                (worker_id, ticket_id),
            )
            self.engine.log(conn, "router", "worker.spawned", {"ticket": ticket_id, "worker": worker_id})

        self.engine.write(_w)
        return worker_id

    def deliver(self, worker_id: str, event: Dict[str, Any]) -> None:
        worker = self.engine.row("SELECT * FROM workers WHERE id=?", (worker_id,))
        if not worker:
            return
        context = loads(worker["context"], {}) or {}
        events = context.get("events", [])
        events.append(
            {"id": event["id"], "author": event["author"], "body": event["body"], "at": event["created_at"]}
        )
        context["events"] = events[-25:]

        def _w(conn):
            conn.execute("UPDATE workers SET context=? WHERE id=?", (dumps(context), worker_id))
            conn.execute(
                "UPDATE events SET decision='pass', delivered_to=? WHERE id=?",
                ("worker:" + worker_id, event["id"]),
            )

        self.engine.write(_w)

    def subscribe_thread(self, worker_id: str, thread_id: str) -> Dict[str, Any]:
        worker = self.engine.row("SELECT * FROM workers WHERE id=?", (worker_id,))
        if not worker:
            return {"ok": False, "error": "unknown worker"}
        context = loads(worker["context"], {}) or {}
        subs = set(context.get("subscribed", []))
        subs.add(thread_id)
        context["subscribed"] = sorted(subs)

        def _w(conn):
            conn.execute("UPDATE workers SET context=? WHERE id=?", (dumps(context), worker_id))
            self.engine.log(conn, "worker", "worker.subscribe", {"thread": thread_id})

        self.engine.write(_w)
        return {"ok": True, "subscribed": sorted(subs)}

    def progress(self, worker_id: str, note: str) -> None:
        worker = self.engine.row("SELECT * FROM workers WHERE id=?", (worker_id,))
        context = loads(worker["context"], {}) or {} if worker else {}
        notes = list(context.get("notes", []))
        notes.append(note)
        context["notes"] = notes[-20:]

        def _w(conn):
            conn.execute(
                "UPDATE workers SET progress_count=progress_count+1, last_progress=?, heartbeat_at=?, "
                "context=? WHERE id=?",
                (now(), now(), dumps(context), worker_id),
            )
            self.engine.log(conn, "worker", "worker.progress", {"worker": worker_id, "note": note})

        self.engine.write(_w)

    # ------------------------------------------------------------ agent loop
    def run(self, worker_id: str) -> Dict[str, Any]:
        worker = self.engine.row("SELECT * FROM workers WHERE id=?", (worker_id,))
        if not worker:
            return {"ok": False, "error": "unknown worker"}
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (worker["ticket_id"],))
        if not ticket:
            return {"ok": False, "error": "unknown ticket"}
        context = loads(worker["context"], {}) or {}

        def _start(conn):
            conn.execute(
                "UPDATE workers SET status='running', attempts=attempts+1, heartbeat_at=? WHERE id=?",
                (now(), worker_id),
            )
            conn.execute(
                "UPDATE tickets SET status='running', attempts=attempts+1, updated_at=? WHERE id=?",
                (now(), ticket["id"]),
            )

        self.engine.write(_start)

        workspace, git, branch = self._workspace_for(ticket)
        outcome = self._run_agent_process(worker_id, ticket, workspace, git, context)
        if not outcome.get("ok"):
            self._fail(ticket, worker_id, outcome.get("error", "worker process failed"))
            return {"ok": False, "error": outcome.get("error")}

        result = outcome["result"]
        failed_commands = result.get("failed_commands") or []
        if failed_commands:
            detail = "; ".join(
                str(item.get("command", ""))[:80] + " (exit " + str(item.get("exit_code")) + ")"
                for item in failed_commands[:3]
            )
            self._fail(
                ticket,
                worker_id,
                "verification failed: " + detail
                + ". Nothing was committed or pushed; fix the failure and run the task again.",
            )
            return {"ok": False, "status": "failed", "error": "verification failed"}

        context["messages"] = result.get("messages", [])
        self._save_context(worker_id, context, ticket["id"])
        return self._finish(ticket, worker_id, result.get("summary", ""), git, branch, workspace, context)

    def _run_agent_process(
        self,
        worker_id: str,
        ticket: Dict[str, Any],
        workspace: str,
        git: Any,
        context: Dict[str, Any],
    ) -> Dict[str, Any]:
        """Start the worker process and wait for its result file."""
        if self.proxy is None:
            return {"ok": False, "error": "no model proxy: the worker process has no model access"}
        settings = self.system_ref.settings()
        spec = {
            "settings": {
                "worker": settings.get("worker", {}),
                "research": settings.get("research", {}),
            },
            "kind": ticket.get("kind", "code"),
            "workspace": workspace,
            "ticket_id": ticket["id"],
            "goal": ticket["goal"],
            "messages": context.get("messages") or [],
            "git_workspace": bool(git),
            "proxy_url": self.proxy.start(),
            "proxy_token": self.proxy.token,
            "system_prompt": load_prompt(
                "research_agent.md" if ticket.get("kind") == "research" else "worker_agent.md"
            ),
            "task_prompt": self._task_prompt(ticket, git),
        }
        spec_path = os.path.join(self.specs_dir, worker_id + ".spec.json")
        result_path = os.path.join(self.specs_dir, worker_id + ".result.json")
        for path in (spec_path, result_path):
            if os.path.exists(path):
                os.remove(path)
        with open(spec_path, "w", encoding="utf-8") as fh:
            json.dump(spec, fh, ensure_ascii=False)
        os.chmod(spec_path, 0o600)

        env = sanitized_env(extra={"PYTHONPATH": PACKAGE_PARENT})
        log_path = os.path.join(self.specs_dir, worker_id + ".log")
        timeout = int(settings.get("worker", {}).get("process_timeout_s", 1800))
        try:
            with open(log_path, "wb") as log:
                proc = subprocess.Popen(
                    [sys.executable, "-m", "orchestra.core.workerproc", spec_path, result_path],
                    cwd=workspace,
                    env=env,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                )
        except Exception as exc:
            return {"ok": False, "error": "could not start the worker process: " + str(exc)[:200]}

        deadline = time.time() + timeout
        while time.time() < deadline:
            if proc.poll() is not None:
                break
            time.sleep(0.05)
        if proc.poll() is None:
            proc.kill()
            return {"ok": False, "error": "worker process exceeded " + str(timeout) + "s and was killed"}

        if not os.path.exists(result_path):
            tail = ""
            if os.path.exists(log_path):
                with open(log_path, "r", encoding="utf-8", errors="replace") as fh:
                    tail = fh.read()[-1200:]
            return {"ok": False, "error": "worker process failed: " + tail[-800:]}
        with open(result_path, "r", encoding="utf-8") as fh:
            result = json.load(fh)
        for path in (spec_path, result_path):
            try:
                os.remove(path)
            except OSError:
                pass
        return {"ok": True, "result": result}

    def _task_prompt(self, ticket: Dict[str, Any], git: Any) -> str:
        mandate = loads(ticket["mandate"], {}) or {}
        details = [
            "Task: " + ticket["goal"],
            "Mandate quotes: " + dumps(mandate.get("quotes", {})),
            "Rules applied: " + ", ".join(mandate.get("rules_applied", []) or []),
        ]
        if git is not None:
            details.append("Repository: " + git.repo["name"] + " (" + git.repo["url"] + ")")
            details.append("Your branch: " + git.repo.get("default_branch", "main"))
            details.append("Do not commit, push or merge: the core does that after you finish.")
        else:
            details.append("No repository is bound to this task: work in the workspace directory.")
        details.append("Finish with a short report of what you did and what changed.")
        return "\n".join(details)

    # ------------------------------------------------------------- plumbing
    def _save_context(self, worker_id: str, context: Dict[str, Any], ticket_id: str) -> None:
        def _w(conn):
            conn.execute("UPDATE workers SET context=? WHERE id=?", (dumps(context), worker_id))
            conn.execute("UPDATE tickets SET updated_at=? WHERE id=?", (now(), ticket_id))

        self.engine.write(_w)

    def _finish(
        self,
        ticket: Dict[str, Any],
        worker_id: str,
        text: str,
        git: Any,
        branch: str,
        workspace: str,
        context: Dict[str, Any],
    ) -> Dict[str, Any]:
        """The agent is done.  The core performs the side effects."""
        kind = ticket.get("kind", "code")
        artifacts: List[Dict[str, Any]] = []
        summary = (text or "").strip()
        push_result: Dict[str, Any] = {}

        if kind == "research":
            folder = self.system_ref.settings().get("research", {}).get("output_dir", "research")
            name = ticket["id"].replace("_", "-") + ".md"
            from .sandbox import WorkerSandbox

            path = WorkerSandbox(workspace).write_text(os.path.join(folder, name), summary)
            artifacts.append({"path": path, "kind": "report"})
        elif git is not None:
            status = git.status(ticket["id"])
            if not status.get("changed"):
                summary = summary or "No file changes were needed."
            else:
                commit = git.commit(ticket["id"], _commit_message(summary))
                if commit.get("ok"):
                    artifacts.append({"path": ticket["id"], "kind": "commit", "sha": commit.get("sha", "")})
                    policy = self.system_ref.settings().get("git", {})
                    if policy.get("require_approval_before_push"):
                        context["pending_action"] = {"type": "push", "branch": branch, "summary": summary}
                        self._save_context(worker_id, context, ticket["id"])
                        self.approvals.request(
                            ticket["id"],
                            "push branch " + branch + " and open a pull request",
                            "The agent changed files in " + git.repo["name"] + ".",
                            "medium",
                            actor="core",
                        )
                        return {"ok": True, "status": "awaiting_approval", "branch": branch}
                    push_result = self._push_and_pr(ticket, git, branch, summary)
                    if push_result.get("pr_url"):
                        artifacts.append({"path": push_result["pr_url"], "kind": "pull_request"})

        self.report_result(worker_id, summary, artifacts, push_result)
        return {"ok": True, "status": "done", "summary": summary}

    def _push_and_pr(self, ticket: Dict[str, Any], git: Any, branch: str, summary: str) -> Dict[str, Any]:
        policy = self.system_ref.settings().get("git", {})
        result: Dict[str, Any] = {}
        if policy.get("push", True):
            push = git.push(ticket["id"], branch)
            result["push"] = push
            if not push.get("ok"):
                result["pr_url"] = ""
                result["error"] = push.get("error", "")
                return result
        if policy.get("open_pr", True):
            title = _commit_message(summary).splitlines()[0][:120]
            body = summary[:3000] + "\n\n---\nOrchestra agent. Branch: " + branch
            pr = git.open_pull_request(ticket["id"], branch, title, body)
            result["pr_url"] = pr.get("url", "")
            result["pr_error"] = pr.get("error", "")
        return result

    def report_result(
        self,
        worker_id: str,
        summary: str,
        artifacts: Optional[List[Dict[str, Any]]] = None,
        extra: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        worker = self.engine.row("SELECT * FROM workers WHERE id=?", (worker_id,))
        if not worker:
            return {"ok": False, "error": "unknown worker"}
        ticket_id = worker["ticket_id"]
        extra = extra or {}

        def _w(conn):
            conn.execute(
                "UPDATE workers SET status='done', last_progress=?, heartbeat_at=? WHERE id=?",
                (now(), now(), worker_id),
            )
            conn.execute(
                "UPDATE tickets SET status='done', result=?, updated_at=? WHERE id=?",
                (summary[:4000], now(), ticket_id),
            )
            for artifact in artifacts or []:
                conn.execute(
                    "INSERT INTO artifacts(id, ticket_id, kind, path, meta, created_at) VALUES (?,?,?,?,?,?)",
                    (uid("art"), ticket_id, artifact.get("kind", "file"), artifact.get("path", ""),
                     dumps(artifact), now()),
                )
            self.engine.log(
                conn, "worker", "worker.done",
                {"ticket": ticket_id, "summary": summary[:400], "artifacts": artifacts or []},
            )
            self.engine.enqueue(
                conn,
                "router.report",
                {
                    "ticket_id": ticket_id,
                    "worker_id": worker_id,
                    "status": "done",
                    "summary": summary,
                    "artifacts": artifacts or [],
                    "pr_url": extra.get("pr_url", ""),
                    "error": extra.get("error", ""),
                },
            )

        self.engine.write(_w)
        return {"ok": True, "ticket_id": ticket_id}

    def _fail(self, ticket: Dict[str, Any], worker_id: str, error: str) -> None:
        def _w(conn):
            conn.execute("UPDATE workers SET status='failed', heartbeat_at=? WHERE id=?", (now(), worker_id))
            conn.execute(
                "UPDATE tickets SET status='failed', error=?, updated_at=? WHERE id=?",
                (error[:800], now(), ticket["id"]),
            )
            self.engine.log(conn, "worker", "worker.failed", {"ticket": ticket["id"], "error": error})
            self.engine.enqueue(
                conn,
                "router.report",
                {
                    "ticket_id": ticket["id"],
                    "worker_id": worker_id,
                    "status": "failed",
                    "summary": "Failed: " + error,
                    "error": error,
                },
            )

        self.engine.write(_w)

    def stop(self, ticket_id: str, note: str = "") -> None:
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        if not ticket:
            return
        worker_id = ticket["worker_id"]

        def _w(conn):
            if worker_id:
                conn.execute("UPDATE workers SET status='stopped', heartbeat_at=? WHERE id=?", (now(), worker_id))
                row = conn.execute("SELECT context FROM workers WHERE id=?", (worker_id,)).fetchone()
                if row is not None:
                    context = loads(row["context"], {}) or {}
                    context.pop("pending_action", None)
                    conn.execute("UPDATE workers SET context=? WHERE id=?", (dumps(context), worker_id))
            current = conn.execute("SELECT status FROM tickets WHERE id=?", (ticket_id,)).fetchone()
            if current is not None and current["status"] not in ("failed", "done"):
                conn.execute(
                    "UPDATE tickets SET status='stopped', updated_at=? WHERE id=?", (now(), ticket_id)
                )
            self.engine.log(conn, "supervisor", "ticket.stopped", {"ticket": ticket_id, "note": note})

        self.engine.write(_w)

    # ---------------------------------------------------------------- resume
    def resume(self, worker_id: str) -> Dict[str, Any]:
        """Continue a paused task.  The approval is re-validated at this
        boundary: a denied approval, a changed policy or a changed mode all
        stop the action."""
        worker = self.engine.row("SELECT * FROM workers WHERE id=?", (worker_id,))
        if not worker:
            return {"ok": False, "error": "unknown worker"}
        context = loads(worker["context"], {}) or {}
        pending = context.get("pending_action")
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (worker["ticket_id"],))
        if not ticket:
            return {"ok": False, "error": "unknown ticket"}
        if self._approval_state(ticket["id"]) == "denied":
            # A denied approval stops the task for good: no resume, no retry.
            self.engine.write(
                lambda conn: self.engine.log(
                    conn, "supervisor", "resume.refused",
                    {"ticket": ticket["id"], "reason": "the approval was denied"},
                )
            )
            self._fail(ticket, worker_id, "push refused: the approval was denied")
            return {"ok": False, "status": "refused", "error": "the approval was denied"}
        if not (pending and pending.get("type") == "push"):
            return self.run(worker_id)

        refusal = self._validate_push(ticket)
        if refusal:
            self.engine.write(
                lambda conn: self.engine.log(
                    conn, "supervisor", "resume.refused",
                    {"ticket": ticket["id"], "reason": refusal},
                )
            )
            self._fail(ticket, worker_id, "push refused: " + refusal)
            return {"ok": False, "status": "refused", "error": refusal}

        repo = self.repos.get(ticket["repo_id"]) if self.repos else None
        if repo is None:
            return self.run(worker_id)
        git = self.repos.workspace(repo, ticket["id"])
        branch = pending.get("branch", "")
        summary = pending.get("summary", "")
        result = self._push_and_pr(ticket, git, branch, summary)
        context.pop("pending_action", None)
        self._save_context(worker_id, context, ticket["id"])
        artifacts = []
        if result.get("pr_url"):
            artifacts.append({"path": result["pr_url"], "kind": "pull_request"})
        self.report_result(worker_id, summary, artifacts, result)
        return {"ok": True, "status": "done", "summary": summary}

    def _approval_state(self, ticket_id: str) -> str:
        """The latest human decision for this task: approved, denied or none."""
        approvals = self.engine.rows(
            "SELECT * FROM approvals WHERE ticket_id=? ORDER BY created_at DESC", (ticket_id,)
        )
        if not approvals:
            return "none"
        return approvals[0]["status"]

    def _validate_push(self, ticket: Dict[str, Any]) -> str:
        """Re-check every condition at the execution boundary.

        An explicit human approval is the authority here.  The policy and
        the decision of the human are re-read at this exact moment, so a
        denial, a policy change or a finished task stops the push.
        """
        settings = self.system_ref.settings()
        policy = settings.get("git", {})
        if not policy.get("push", True):
            return "pushing is disabled by policy"
        state = self._approval_state(ticket["id"])
        if state == "denied":
            return "the approval was denied"
        if state != "approved":
            return "no approval was granted"
        ticket_status = ticket.get("status")
        if ticket_status in ("failed", "stopped", "done"):
            return "the task is already " + str(ticket_status)
        return ""

    system_ref: Any = None
