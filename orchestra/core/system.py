"""The system: wiring for the whole orchestration core.

    Source -> event -> router (admission) -> ticket + mandate
            -> worker (kernel sandbox) -> stage -> verify -> approve -> dispatch

The core holds every credential.  The worker process holds none: it reaches
the model and the web through the broker, and it sees only its own
workspace.
"""

from __future__ import annotations

import os
import secrets
import threading
from typing import Any, Dict, List, Optional

from .admission import Admission
from .approvals import Approvals
from .broker import Broker
from .effects import Effects
from .isolation import SandboxRunner
from .models import build_adapter
from .policy import default_rules, default_settings
from .repos import RepoManager
from .research import Researcher
from .router import Router
from .sources import ReplySink, SourceRegistry
from .space import Space
from .state import TaskState
from .store import Engine, dumps, loads, now, uid
from .verification import Verifier
from .watchdog import Watchdog
from .worker import WorkerRuntime

PROMPTS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "prompts")

POLICY_KEYS = ("git", "approval", "verification", "isolation", "mode", "never_merge", "never_auto_merge")


class System:
    def __init__(self, data_dir: str = "data", provider: Optional[str] = None):
        self.data_dir = os.path.abspath(data_dir)
        os.makedirs(self.data_dir, exist_ok=True)
        self.engine = Engine(os.path.join(self.data_dir, "orchestra.db"))
        self.space = Space(self.engine)
        self.approvals = Approvals(self.engine)
        self.sources = SourceRegistry(self.engine)
        self.sink = ReplySink(self.engine, os.path.join(self.data_dir, "replies.jsonl"))
        if provider:
            os.environ.setdefault("ORCHESTRA_PROVIDER", provider)
        self.model = build_adapter(self.settings(), PROMPTS_DIR)
        self.admission = Admission(self.engine, self.model)
        self.repos = RepoManager(self.engine, self.settings, os.path.join(self.data_dir, "repos"))
        self.researcher = Researcher(self.settings(), os.path.join(self.data_dir, "research-cache"))

        # The broker holds the credentials and lends them to the workers.
        self.broker = Broker(self.engine, self.model, self.researcher)
        self.runner = SandboxRunner(self.settings(), os.path.join(self.data_dir, "bundle"))
        self.verifier = Verifier(self.engine, self.settings, self.runner)
        self.state = TaskState(self.engine)
        # The ledger of the effects: what really happened outside.
        self.effects = Effects(self.engine, self.approvals)

        self.workers = WorkerRuntime(
            self.engine,
            self.model,
            self.space,
            self.approvals,
            os.path.join(self.data_dir, "sandboxes"),
            self.researcher,
            self.repos,
            None,
            self.data_dir,
        )
        self.workers.system_ref = self
        self.router = Router(self)
        self.watchdog = Watchdog(self)
        from .scheduler import Scheduler

        self.scheduler = Scheduler(self)
        self._register_handlers()
        self._worker_threads: List[threading.Thread] = []

    # ------------------------------------------------------------- settings
    def settings(self) -> Dict[str, Any]:
        stored = self.engine.setting("settings", {}) or {}
        merged = default_settings()
        merged.update(stored)
        return merged

    def set_settings(self, **kwargs: Any) -> Dict[str, Any]:
        merged = self.settings()
        changed = any(key in kwargs for key in POLICY_KEYS)
        merged.update(kwargs)
        if changed:
            merged["policy_revision"] = int(self.policy_revision()) + 1
        self.engine.set_setting("settings", merged)
        if "isolation" in kwargs:
            # the runner reads the isolation settings, so it is rebuilt
            self.runner = SandboxRunner(self.settings(), self.runner.bundle_dir)
            self.verifier.runner = self.runner
        return merged

    def policy_revision(self) -> int:
        return int(self.settings().get("policy_revision", 1))

    def rules(self) -> List[Dict[str, Any]]:
        stored = self.engine.setting("rules", None)
        return stored if stored is not None else default_rules()

    def set_rules(self, rules: List[Dict[str, Any]]) -> None:
        self.engine.set_setting("rules", rules)

    def mode(self) -> str:
        return self.settings().get("mode", "observe")

    def set_mode(self, mode: str) -> None:
        if mode not in ("observe", "auto"):
            raise ValueError("mode must be observe or auto")
        self.set_settings(mode=mode)

        def _w(conn):
            self.engine.log(conn, "human", "mode.changed", {"mode": mode})
            if mode == "auto":
                conn.execute(
                    "UPDATE events SET decision=NULL, decision_json=NULL WHERE decision='observed'"
                )

        self.engine.write(_w)

    # ---------------------------------------------------------------- token
    def api_token(self) -> str:
        env_name = self.settings().get("server", {}).get("token_env", "ORCHESTRA_API_TOKEN")
        token = os.environ.get(env_name, "")
        if token:
            return token
        path = os.path.join(self.data_dir, "api.token")
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as fh:
                return fh.read().strip()
        token = secrets.token_urlsafe(32)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(token)
        os.chmod(path, 0o600)
        self.engine.write(
            lambda conn: self.engine.log(
                conn, "system", "api.token.created", {"path": path, "env": env_name}
            )
        )
        return token

    # -------------------------------------------------------------- outbox
    def _register_handlers(self) -> None:
        self.engine.register_handler("worker.start", self._on_worker_start)
        self.engine.register_handler("worker.dispatch", self._on_worker_dispatch)
        self.engine.register_handler("worker.resume", self._on_worker_resume)
        self.engine.register_handler("worker.stop", self._on_worker_stop)
        self.engine.register_handler("router.report", self._on_router_report)
        self.engine.register_handler("approval.requested", self._on_approval_requested)
        self.engine.register_handler("supervisor.escalate", self._on_supervisor_escalate)

    def _on_worker_start(self, payload: Dict[str, Any]) -> None:
        self._run_worker(payload["worker_id"])

    def _on_worker_dispatch(self, payload: Dict[str, Any]) -> None:
        self.workers.dispatch(payload["ticket_id"], payload.get("approval_id", ""))

    def _on_worker_resume(self, payload: Dict[str, Any]) -> None:
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (payload["ticket_id"],))
        if ticket and ticket.get("worker_id"):
            self._run_worker(ticket["worker_id"], resume=True)

    def _on_worker_stop(self, payload: Dict[str, Any]) -> None:
        self.workers.stop(payload["ticket_id"], payload.get("note", ""))

    def _on_router_report(self, payload: Dict[str, Any]) -> None:
        self.router.handle_report(payload)

    def _on_approval_requested(self, payload: Dict[str, Any]) -> None:
        self.router.handle_approval_request(payload)

    def _on_supervisor_escalate(self, payload: Dict[str, Any]) -> None:
        self.router.reply_to_human(
            payload["thread_id"],
            "Stopped: " + payload.get("reason", "no progress") + ". " + payload.get("goal", "")[:120],
        )

    def _run_worker(self, worker_id: str, resume: bool = False) -> Any:
        if self.settings().get("daemon", {}).get("async_workers", True):
            return self.run_worker_async(worker_id, resume)
        if resume:
            return self.workers.resume(worker_id)
        return self.workers.run(worker_id)

    def run_worker_async(self, worker_id: str, resume: bool = False) -> threading.Thread:
        def _run():
            try:
                if resume:
                    self.workers.resume(worker_id)
                else:
                    self.workers.run(worker_id)
            except Exception as exc:  # pragma: no cover - defensive
                self.engine.write(
                    lambda conn: self.engine.log(
                        conn, "engine", "worker.crashed", {"worker": worker_id, "error": str(exc)[:300]}
                    )
                )

        thread = threading.Thread(target=_run, daemon=True, name="worker-" + worker_id[-6:])
        thread.start()
        self._worker_threads.append(thread)
        return thread

    # ---------------------------------------------------------------- cycle
    def tick(self) -> Dict[str, Any]:
        # Crash recovery first: a task whose worker died becomes unknown and
        # is never replayed by itself.
        recovered = self.state.recover()
        # The effects whose owner is gone are unknown, never failed.
        lost_effects = self.effects.recover()
        summary = self.router.tick()
        for worker in self.system_workers_idle():
            self._run_worker(worker["id"])
        summary["watchdog"] = self.watchdog.sweep()
        if recovered:
            summary["recovered"] = [t["id"] for t in recovered]
        if lost_effects:
            summary["unknown_effects"] = [e["id"] for e in lost_effects]
        self.engine.bump_metric("ticks")
        return summary

    def system_workers_idle(self) -> List[Dict[str, Any]]:
        out = []
        for worker in self.engine.rows("SELECT * FROM workers WHERE status='idle'"):
            if worker["next_retry"] and worker["next_retry"] <= now():
                out.append(worker)
        return out

    # -------------------------------------------------------------- helpers
    def ensure_source(self, name: str = "chat") -> str:
        src = self.sources.by_name(name)
        if src:
            return src["id"]
        return self.sources.register(name, kind="chat")

    def seed_space(self) -> None:
        rows = self.space.read()
        if rows:
            return
        self.space.write("goal", "Finish the release", "Ship the release with the accepted changes.")
        self.space.write("decisions", "Release target", "Version 1.4 on Friday, decided by the team.")

    def create_task(self, **kwargs: Any) -> Dict[str, Any]:
        return self.router.create_task(**kwargs)

    def cancel_task(self, ticket_id: str, reason: str = "cancelled by a human") -> bool:
        return self.workers.cancel(ticket_id, reason)

    def heartbeat(self, component: str = "daemon") -> None:
        self.engine.write(
            lambda conn: self.engine.log(conn, component, "heartbeat", {"at": now()})
        )

    def close(self) -> None:
        self.engine.close()
