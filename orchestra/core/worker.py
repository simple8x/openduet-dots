"""Workers: the execution boundary.

Everything a task can do to the outside world passes through this module,
and every step of it is guarded.

    claim        atomic, one worker per task, with a lease
    agent phase  a worker process in a kernel sandbox, no network, no
                 credentials, only its own workspace
    sync         the core copies the result back into the git workspace
    stage        the tree is written, but no commit exists yet
    verify       the harness runs its own test command on the immutable
                 snapshot of that tree
    commit       only after a PASS verdict the commit object is created
    approval     a human approves that exact commit, that exact base and
                 that exact evidence
    dispatch     the approval is consumed once, the exact sha is pushed, the
                 effect is read back from the remote before the task is done

Invariants:

* Nothing is committed or pushed without a PASS verdict of the harness.
* A failed worker, a max turn, a cancel, a timeout, a process error, a
  missing or corrupt result never becomes done and never causes an effect.
* unknown is never replayed by itself.
* The approval is bound and consumed once: a replay, a denial, an expiry, a
  changed head or base all block the push.
"""

from __future__ import annotations

import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from typing import Any, Dict, List, Optional

from . import effects
from . import state as st
from . import tree
from .sandbox import sanitized_env
from .store import Engine, dumps, loads, now, uid

PROMPTS_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "prompts")
PACKAGE_PARENT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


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
        self.workspaces_root = os.path.join(self.data_dir, "workspaces")
        self.runs_root = os.path.join(self.data_dir, "runs")
        for path in (self.workspaces_root, self.runs_root):
            os.makedirs(path, exist_ok=True)



    # --------------------------------------------------------------- spawn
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

    def deliver(self, worker_id: str, event: Dict[str, Any]) -> None:
        """Pass-through: a follow up on an owned thread goes straight to the
        worker that owns it."""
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

    # ------------------------------------------------------------- helpers
    def _chown(self, path: str) -> None:
        if os.geteuid() != 0:
            return
        # The files must belong to the uid the worker has inside the sandbox.
        uid_value = self.system_ref.runner.outer_uid()
        for root, dirs, files in os.walk(path):
            for name in dirs + files:
                try:
                    os.chown(os.path.join(root, name), uid_value, uid_value)
                except OSError:
                    pass
        try:
            os.chown(path, uid_value, uid_value)
        except OSError:
            pass

    # ---------------------------------------------------------- file safety
    def _is_inside(self, path: str, root: str) -> bool:
        """Is this path really inside the root, after every symlink?"""
        try:
            real = os.path.realpath(path)
            base = os.path.realpath(root)
        except OSError:
            return False
        return real == base or real.startswith(base + os.sep)

    def _refuse(self, ticket_id: str, path: str, reason: str) -> None:
        """An artifact that must not cross the boundary is refused and
        logged.  It is never copied, not even partially."""
        self.engine.write(
            lambda conn: self.engine.log(
                conn, "worker", "artifact.refused",
                {"ticket": ticket_id, "path": path[:300], "reason": reason},
            )
        )

    def _copy_out(self, git: Any, ticket_id: str, dst: str, tree_sha: str) -> Dict[str, Any]:
        """Build the workspace of the agent from the Git tree.

        Not from a copy of the working directory: the tree of the Git
        object is what the agent gets to see, byte for byte, with the
        modes of the tree.  The git metadata, the history and the other
        branches are not part of it.
        """
        shutil.rmtree(dst, ignore_errors=True)
        os.makedirs(dst, exist_ok=True)
        try:
            manifest = tree.materialize(git.workspace_dir(ticket_id), tree_sha, dst)
        except Exception as exc:
            return {"ok": False, "error": "the workspace could not be built: " + str(exc)[:200]}
        return {"ok": True, "manifest": manifest}

    def _safe_destination(self, dst: str, rel: str) -> str:
        """The destination of a file, or an empty string when the path
        would leave the workspace.

        A component of the path may be a symlink that points outside the
        repository (a tracked symlink, for example).  Writing through it
        would put a file somewhere else on the host, so such a path is
        refused on both sides of the copy.
        """
        parts = [part for part in rel.split(os.sep) if part not in ("", ".")]
        current = dst
        for part in parts[:-1]:
            current = os.path.join(current, part)
            if os.path.islink(current):
                return ""
        target = os.path.join(dst, *parts) if parts else dst
        if os.path.islink(target):
            return ""
        return target

    def _copy_back(self, git: Any, ticket_id: str, agent_workspace: str) -> Dict[str, Any]:
        """Take the result of the agent back into the repository.

        Two phases.  First the whole result is read and checked: an
        object that cannot be part of a tree or a symlink that leaves the
        tree holds the whole result, nothing is staged.  Only when every
        path is accepted the index is written from the manifest and the
        working tree follows it.
        """
        workspace = git.workspace_dir(ticket_id)
        try:
            manifest = tree.scan(workspace, agent_workspace)
        except tree.SymlinkEscape as exc:
            self._refuse(ticket_id, exc.path, "the symlink points outside the tree")
            return {
                "ok": False,
                "error": "the result holds a symlink that points outside the tree: " + str(exc.path),
            }
        except tree.UnsupportedObject as exc:
            self._refuse(ticket_id, exc.path, exc.kind)
            return {
                "ok": False,
                "error": "the result holds an object that cannot be part of a tree: " + str(exc.kind),
            }
        try:
            tree_sha = git.stage_manifest(ticket_id, manifest)
            tree.sync_manifest(workspace, manifest, workspace)
        except Exception as exc:
            return {"ok": False, "error": "the result could not be staged: " + str(exc)[:200]}
        return {"ok": True, "manifest": manifest, "tree_sha": tree_sha}

    # --------------------------------------------------------------- run
    def run(self, worker_id: str) -> Dict[str, Any]:
        worker = self.engine.row("SELECT * FROM workers WHERE id=?", (worker_id,))
        if not worker:
            return {"ok": False, "error": "unknown worker"}
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (worker["ticket_id"],))
        if not ticket:
            return {"ok": False, "error": "unknown ticket"}

        tasks = self.system_ref.state
        if not tasks.claim(ticket["id"], worker_id, int(self.system_ref.settings().get("lease_seconds", 900))):
            return {"ok": False, "error": "the task was claimed by somebody else"}
        if not tasks.transition(ticket["id"], st.RUNNING, from_states=(st.CLAIMED,)):
            return {"ok": False, "error": "the task could not start"}

        context = loads(worker["context"], {}) or {}
        repo = None
        git = None
        branch = ""
        base_sha = ""
        agent_workspace = os.path.join(self.workspaces_root, ticket["id"])
        os.makedirs(agent_workspace, exist_ok=True)

        if ticket.get("repo_id") and self.repos is not None:
            repo = self.repos.get(ticket["repo_id"])
        if repo:
            git = self.repos.workspace(repo, ticket["id"])
            created = git.create_branch_with_base(ticket["id"], ticket["goal"])
            branch = created["branch"]
            base_sha = created["base_sha"]
            built = self._copy_out(
                git, ticket["id"], agent_workspace, git.tree_sha(ticket["id"])
            )
            if not built.get("ok"):
                self._fail(
                    ticket, worker_id, built.get("error", "the workspace could not be built")
                )
                return {"ok": False, "error": built.get("error")}
            self.engine.write(
                lambda conn: conn.execute(
                    "UPDATE tickets SET branch_name=?, base_sha=? WHERE id=?",
                    (branch, base_sha, ticket["id"]),
                )
            )
        self._chown(agent_workspace)

        outcome = self._agent_phase(ticket, agent_workspace, context)
        if not outcome.get("ok"):
            self._fail(ticket, worker_id, outcome.get("error", "the agent phase failed"))
            return {"ok": False, "error": outcome.get("error")}
        result = outcome["result"]
        context["messages"] = result.get("messages", [])
        self._save_context(worker_id, context, ticket["id"])

        if not git:
            # A task without a repository has no effect on the outside world:
            # the report is the result.
            return self._finish_report(ticket, worker_id, result.get("summary", ""), agent_workspace)

        return self._stage_verify_dispatch(ticket, worker_id, result, git, branch, base_sha, agent_workspace, repo)

    # -------------------------------------------------------- agent phase
    def _agent_phase(
        self, ticket: Dict[str, Any], agent_workspace: str, context: Dict[str, Any]
    ) -> Dict[str, Any]:
        settings = self.system_ref.settings()
        run_id = uid("run")
        run_dir = os.path.join(self.runs_root, ticket["id"])
        os.makedirs(run_dir, exist_ok=True)
        # The unix socket path must stay short: the limit is 108 bytes.
        socket_dir = os.path.join(tempfile.gettempdir(), "orchestra-" + run_id)
        shutil.rmtree(socket_dir, ignore_errors=True)
        os.makedirs(socket_dir, exist_ok=True)
        os.chmod(socket_dir, 0o755)

        spec_path = os.path.join(run_dir, run_id + ".spec.json")
        result_path = os.path.join(run_dir, run_id + ".result.json")
        kind = ticket.get("kind", "code")
        capability = self.system_ref.broker.open_run(
            run_id,
            socket_dir,
            capabilities={
                "model": True,
                "search": kind == "research",
                "fetch": kind == "research",
            },
            budget={
                "max_model_calls": int(settings.get("worker", {}).get("max_model_calls", 200)),
                "max_tokens": int(settings.get("worker", {}).get("max_tokens", 800000)),
                "max_search_calls": int(settings.get("worker", {}).get("max_search_calls", 50)),
                "max_fetch_calls": int(settings.get("worker", {}).get("max_fetch_calls", 100)),
                "deadline_s": int(settings.get("worker", {}).get("process_timeout_s", 1800)),
            },
        )
        prefix = self.system_ref.runner.out_prefix(run_dir)
        sandboxed = self.system_ref.runner.will_sandbox()
        # The plan of the worker is read only: the worker may read it but
        # never rewrite it, so it is bound into the sandbox on its own.
        spec_arg = "/run/spec.json" if sandboxed else spec_path
        extra_binds: List[Dict[str, Any]] = []
        if sandboxed:
            extra_binds.append(
                {"src": spec_path, "dst": "/run/spec.json", "mode": "ro", "dir": False}
            )
        spec = {
            "socket": self.system_ref.runner.socket_path(capability.socket_path),
            "token": capability.token,
            "settings": {
                "worker": settings.get("worker", {}),
                "research": settings.get("research", {}),
            },
            "kind": kind,
            "workspace": "/work",
            "ticket_id": ticket["id"],
            "goal": ticket["goal"],
            "messages": context.get("messages") or [],
            "git_workspace": False,
            "system_prompt": load_prompt(
                "research_agent.md" if kind == "research" else "worker_agent.md"
            ),
            "task_prompt": self._task_prompt(ticket),
            "result": prefix + os.path.basename(result_path),
        }
        with open(spec_path, "w", encoding="utf-8") as fh:
            json.dump(spec, fh, ensure_ascii=False)
        os.chmod(spec_path, 0o644)
        # The worker writes its result into the output area of the run,
        # never into the run directory itself: the log, the plan and the
        # receipts of the task belong to the control plane.
        self._chown(socket_dir)

        timeout = int(settings.get("worker", {}).get("process_timeout_s", 1800))
        try:
            run = self.system_ref.runner.run(
                phase="agent-" + run_id,
                workspace=agent_workspace,
                command=[
                    sys.executable,
                    "-m",
                    "orchestra_worker.worker_main",
                    "--spec",
                    spec_arg,
                ],
                out_dir=run_dir,
                socket_path=capability.socket_path,
                timeout=timeout,
                extra_binds=extra_binds,
            )
        finally:
            # The capability dies with the run, whatever happened.
            self.system_ref.broker.close_run(run_id)

        self._record_run(ticket["id"], "agent", run)
        if run.timed_out:
            return {"ok": False, "error": "the worker process timed out and was killed"}
        if run.killed:
            return {"ok": False, "error": "the worker process was killed"}
        if run.exit_code is None or run.exit_code != 0:
            # A result file is not a proof.  The process itself has to end
            # with exit code 0, otherwise the run is a failure whatever
            # the result file claims.
            return {
                "ok": False,
                "error": "the worker process exited with code " + str(run.exit_code),
            }

        # The result file lives in the output area of the run, not in the
        # sandbox: the sandbox wrote it to /out, which is that area.
        read = self._read_result(
            os.path.join(run.out_dir, os.path.basename(result_path)), run.out_dir
        )
        if not read.get("ok"):
            return {"ok": False, "error": read.get("error", "the worker produced no result")}
        result = read["result"]
        if result.get("status") != "done":
            reason = result.get("summary") or "the agent did not finish"
            if result.get("failed_commands"):
                reason += " (failing commands: " + ", ".join(
                    str(item.get("command", ""))[:60] for item in result["failed_commands"][:3]
                ) + ")"
            return {"ok": False, "error": reason}
        return {"ok": True, "result": result}

    def _read_result(self, path: str, root: str) -> Dict[str, Any]:
        """Read the result of the worker without following a symlink.

        The worker can write in the output directory of the run, so the
        file it leaves there can be a link to something else on the host.
        The result is only accepted when it is a plain file inside the
        run directory.
        """
        try:
            real = os.path.realpath(path)
            base = os.path.realpath(root)
        except OSError:
            return {"ok": False, "error": "the result path could not be resolved"}
        if real != base and not real.startswith(base + os.sep):
            return {"ok": False, "error": "the result file is outside the run directory"}
        flags = os.O_RDONLY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            handle = os.open(path, flags)
        except OSError as exc:
            return {
                "ok": False,
                "error": "the result file could not be opened: " + str(exc)[:120],
            }
        try:
            info = os.fstat(handle)
            if not stat.S_ISREG(info.st_mode):
                return {"ok": False, "error": "the result file is not a regular file"}
            with os.fdopen(handle, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except Exception as exc:
            return {"ok": False, "error": "the worker result is corrupt: " + str(exc)[:200]}
        finally:
            try:
                os.close(handle)
            except OSError:
                pass
        if not isinstance(data, dict):
            return {"ok": False, "error": "the worker result is not an object"}
        return {"ok": True, "result": data}

    def _record_run(self, ticket_id: str, phase: str, run: Any) -> None:
        def _w(conn):
            conn.execute(
                "INSERT INTO runs(id, ticket_id, phase, sandboxed, exit_code, timed_out, started_at, ended_at) "
                "VALUES (?,?,?,?,?,?,?,?)",
                (
                    uid("run"), ticket_id, phase, 1 if run.sandboxed else 0,
                    run.exit_code, 1 if run.timed_out else 0,
                    now() - run.duration_s, now(),
                ),
            )

        self.engine.write(_w)

    def _task_prompt(self, ticket: Dict[str, Any]) -> str:
        mandate = loads(ticket["mandate"], {}) or {}
        details = [
            "Task: " + ticket["goal"],
            "Mandate quotes: " + dumps(mandate.get("quotes", {})),
            "Rules applied: " + ", ".join(mandate.get("rules_applied", []) or []),
            "You work in a sandbox: only the files of this task are visible.",
            "Do not commit, push or merge: the core does that after you finish,",
            "and only after the harness test passes.",
            "Finish with a short report of what you did and what changed.",
        ]
        return "\n".join(details)

    # ------------------------------------------- stage, verify, dispatch
    def _stage_verify_dispatch(
        self,
        ticket: Dict[str, Any],
        worker_id: str,
        result: Dict[str, Any],
        git: Any,
        branch: str,
        base_sha: str,
        agent_workspace: str,
        repo: Dict[str, Any],
    ) -> Dict[str, Any]:
        tasks = self.system_ref.state
        summary = result.get("summary", "")
        # The agent works on a copy without git metadata.  The core takes
        # the result back, validates it as a whole and stages it from the
        # manifest of the result.
        copied = self._copy_back(git, ticket["id"], agent_workspace)
        if not copied.get("ok"):
            self._fail(
                ticket, worker_id, copied.get("error", "the result could not be validated")
            )
            return {"ok": False, "error": copied.get("error")}
        tree_sha = copied["tree_sha"]
        if not tree_sha:
            self._fail(ticket, worker_id, "the agent produced no change to verify")
            return {"ok": False, "error": "no change"}

        epoch = int(ticket.get("epoch", 0)) + 1
        policy_revision = int(self.system_ref.policy_revision())
        run_dir = os.path.join(self.runs_root, ticket["id"])
        evidence = self.system_ref.verifier.verify(
            ticket,
            git,
            tree_sha,
            base_sha,
            branch,
            run_dir,
            epoch,
            policy_revision,
            repo_name=repo["name"],
        )
        self.engine.write(
            lambda conn: conn.execute(
                "UPDATE tickets SET tree_sha=?, evidence_id=?, epoch=?, policy_revision=?, verdict=? "
                "WHERE id=?",
                (tree_sha, evidence["id"], epoch, policy_revision, evidence["verdict"], ticket["id"]),
            )
        )
        if evidence["verdict"] != "PASS":
            self._fail(
                ticket,
                worker_id,
                "verification "
                + evidence["verdict"].lower()
                + ": "
                + (evidence.get("detail") or "the harness test did not pass")
                + ". Nothing was committed and nothing was pushed.",
            )
            return {"ok": False, "error": "verification did not pass"}

        # Only now a commit may exist.
        commit = git.commit_tree(ticket["id"], tree_sha, base_sha, _commit_message(summary))
        if not commit.get("ok"):
            self._fail(ticket, worker_id, "could not create the commit: " + commit.get("error", ""))
            return {"ok": False, "error": "commit failed"}
        candidate_sha = commit["sha"]
        if not self.system_ref.verifier.bind_commit(
            evidence["id"], candidate_sha, git=git, ticket_id=ticket["id"]
        ):
            self._fail(ticket, worker_id, "the candidate commit does not match verified evidence")
            return {"ok": False, "error": "commit evidence binding failed"}
        git.point_branch(ticket["id"], branch, candidate_sha)
        self.engine.write(
            lambda conn: conn.execute(
                "UPDATE tickets SET candidate_sha=?, updated_at=? WHERE id=?",
                (candidate_sha, now(), ticket["id"]),
            )
        )

        # Every push and every pull request needs a human approval.  There is
        # no policy that skips it.
        bindings = {
            "repo": repo["name"],
            "remote": repo.get("url", ""),
            "provider": repo.get("provider", "git"),
            "project": repo.get("project", ""),
            "api_url": repo.get("api_url", ""),
            "branch": branch,
            "base_sha": base_sha,
            "candidate_sha": candidate_sha,
            "evidence_id": evidence["id"],
            # A provider without a review interface gets a push only:
            # asking for a pull request that cannot exist would leave the
            # task half finished for ever.
            "action": (
                "push_and_pull_request"
                if repo.get("provider", "git") in ("github", "gitlab")
                else "push"
            ),
            "policy_revision": policy_revision,
            "epoch": epoch,
        }
        self.approvals.request(
            ticket["id"],
            "push " + candidate_sha[:12] + " to " + branch + " and open a pull request",
            "The harness test passed on tree " + tree_sha[:12] + ".",
            "medium",
            bindings=bindings,
            actor="core",
        )
        tasks.transition(
            ticket["id"], st.AWAITING_APPROVAL, from_states=(st.RUNNING, st.VERIFYING)
        )
        self.report_result(
            worker_id,
            "Verification passed (" + evidence["id"] + "). Waiting for an approval to push.",
            [{"path": candidate_sha, "kind": "candidate"}],
        )
        return {"ok": True, "status": "awaiting_approval", "candidate_sha": candidate_sha}

    # ------------------------------------------------------------ dispatch
    def dispatch(self, ticket_id: str, approval_id: str) -> Dict[str, Any]:
        """Apply the approved effect.

        The push and the pull request are two effects of the ledger.  The
        approval is spent and the intent is written in one transaction
        before anything happens outside.  The pull request is only
        started once the push is confirmed and written down.
        """
        tasks = self.system_ref.state
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        if not ticket:
            return {"ok": False, "error": "unknown ticket"}
        approval = self.approvals.get(approval_id)
        if not approval:
            return {"ok": False, "error": "unknown approval"}
        # The scope of the approval says what was approved: the push,
        # the pull request or both.
        scope = loads(approval.get("scope"), {}) or {}
        action = scope.get("action") or "push_and_pull_request"
        kind = "push" if action in ("push", "push_and_pull_request") else "pr"

        if kind == "pr":
            # A pull request may only be opened on a push that is
            # confirmed in the ledger.
            view = self.system_ref.effects.view(ticket_id)
            pushed = any(
                e["kind"] == "push" and e["status"] == effects.CONFIRMED
                for e in view["effects"]
            )
            if not pushed:
                return {"ok": False, "error": "the push is not confirmed: the pull request may not be opened"}

        refusal = self._check_dispatch(ticket, approval)
        if refusal:
            self.engine.write(
                lambda conn: self.engine.log(
                    conn, "supervisor", "dispatch.refused", {"ticket": ticket_id, "reason": refusal}
                )
            )
            self._fail(ticket, None, "the push was refused: " + refusal)
            return {"ok": False, "error": refusal}

        repo = self.repos.get(ticket["repo_id"]) if self.repos else None
        if repo is None:
            return {"ok": False, "error": "the repository of the task is gone"}
        git = self.repos.workspace(repo, ticket_id)
        branch = ticket.get("branch_name", "")
        candidate_sha = ticket.get("candidate_sha", "")
        epoch = int(ticket.get("epoch", 0))
        policy_revision = int(self.system_ref.policy_revision())
        lease = int(self.system_ref.settings().get("lease_seconds", 900))
        owner = ticket.get("worker_id") or ""

        intent = {
            "repo": repo.get("name", ""),
            "remote": repo.get("url", ""),
            "provider": repo.get("provider", "git"),
            "project": repo.get("project", ""),
            "api_url": repo.get("api_url", ""),
            "branch": branch,
            "base_sha": ticket.get("base_sha", ""),
            "head_sha": candidate_sha,
            "tree_sha": ticket.get("tree_sha", ""),
            "evidence_id": ticket.get("evidence_id", ""),
            "policy_revision": policy_revision,
            "epoch": epoch,
            "action": action,
        }

        if kind == "push":
            begun = self.system_ref.effects.begin(
                ticket_id,
                "push",
                intent,
                owner=owner,
                approval_id=approval_id,
                lease_s=lease,
            )
            if not begun.get("ok"):
                self._fail(
                    ticket, None, "the push was refused: " + str(begun.get("error", ""))
                )
                return {"ok": False, "error": begun.get("error")}
            effect_id = begun["id"]
            # The owner says it is still working on the effect.
            self.system_ref.effects.renew(effect_id, owner, lease_s=lease)
            # The exact tested sha is pushed, never the name of a branch
            # that could have moved in the meantime.
            push = git.push_exact(ticket_id, candidate_sha, branch)
            answer = git.remote_ref(ticket_id, branch)
            remote = answer.get("sha", "")
            proof = {
                "sha": candidate_sha,
                "remote_sha": remote,
                "branch": branch,
                "error": push.get("error", "") if not push.get("ok") else "",
            }
            push_confirmed = False
            timed_out = push.get("code") == 124 or "timeout" in (
                (push.get("error") or "").lower()
            )
            if remote and remote == candidate_sha:
                proof["verified"] = True
                # The ledger has to accept the confirmation: only then
                # is the push really confirmed.
                push_confirmed = self.system_ref.effects.confirm(
                    effect_id, proof, fencing=begun.get("fencing")
                )
            elif timed_out or not answer.get("answered"):
                # Nobody can say what happened on the remote: a timeout
                # and a silent remote are not a failure that may be
                # retried, they are an unknown outcome.
                proof["verified"] = False
                self.system_ref.effects.mark_unknown(
                    effect_id,
                    "the remote did not answer: " + str(answer.get("error", ""))
                    + (push.get("error", "") if timed_out else ""),
                    proof,
                    fencing=begun.get("fencing"),
                )
            elif push.get("ok"):
                # The push said it worked but the remote does not show
                # it: nobody can say what happened on the remote.
                proof["verified"] = False
                self.system_ref.effects.mark_unknown(
                    effect_id,
                    "the push reported success but the remote does not show the sha",
                    proof, fencing=begun["fencing"],
                )
            else:
                proof["verified"] = False
                proof["not_applied_proof"] = push.get("not_applied_proof", "")
                if proof["not_applied_proof"] in ("remote_rejected", "not_dispatched"):
                    self.system_ref.effects.not_applied(
                        effect_id, "the push was explicitly refused: " + str(push.get("error", "")),
                        proof, fencing=begun["fencing"],
                    )
                else:
                    self.system_ref.effects.mark_unknown(
                        effect_id, "the push outcome is not proven: " + str(push.get("error", "")),
                        proof, fencing=begun["fencing"],
                    )
            # The push is confirmed and written down in the ledger.  The
            # state of the task is settled once, after every effect of
            # this approval.
            if action != "push_and_pull_request":
                return self._settle_from_ledger(ticket_id)
            if not push_confirmed:
                return self._settle_from_ledger(ticket_id)

        # The pull request is a second effect of the ledger.
        if int(self.system_ref.policy_revision()) != policy_revision:
            return self._settle_from_ledger(ticket_id)
        pr_intent = dict(intent)
        pr_intent["action"] = "pr"
        begun = self.system_ref.effects.begin(
            ticket_id,
            "pr",
            pr_intent,
            owner=owner,
            approval_id=approval_id,
            lease_s=lease,
            consume_approval=(kind == "pr"),
        )
        if not begun.get("ok"):
            # Admission refusal did not dispatch a new effect; never create
            # a second ambiguous row just to represent the refusal.
            if kind == "push":
                return self._settle_from_ledger(ticket_id)
            return {"ok": False, "error": begun.get("error", "PR admission refused")}
        effect_id = begun["id"]
        title = _commit_message(ticket.get("result", "") or ticket["goal"]).splitlines()[0][:120]
        body = (ticket.get("result", "") or "")[:3000] + chr(10) + chr(10) + "---" + chr(10) + "Evidence: " + ticket.get("evidence_id", "")
        remote_head = git.remote_ref(ticket_id, branch)
        remote_base = git.remote_ref(ticket_id, repo.get("base_ref") or repo.get("default_branch") or "main")
        if (not remote_head.get("answered") or remote_head.get("sha") != candidate_sha
                or not remote_base.get("answered") or remote_base.get("sha") != intent["base_sha"]):
            pr = {"ok": False, "error": "remote head/base not verified before PR",
                  "not_applied_proof": "not_dispatched"}
        else:
            pr = git.open_pull_request(ticket_id, branch, title, body)
        from urllib.parse import urlparse
        expected_base = repo.get("base_ref") or repo.get("default_branch") or "main"
        project = intent.get("project") or ""
        host = urlparse(repo.get("url", "")).hostname or ""
        url = pr.get("url", "")
        parsed = urlparse(url)
        number = pr.get("number")
        proof = {
            "url": url, "number": number, "branch": branch,
            "remote": intent["remote"], "expected_host": host,
            "expected_project": project, "expected_base_ref": expected_base,
            "expected_head_ref": branch, "expected_base_sha": intent["base_sha"],
            "expected_head_sha": candidate_sha,
            "observed_host": parsed.hostname or "", "observed_project": pr.get("base_project", ""),
            "observed_head_project": pr.get("head_project", ""),
            "observed_base_ref": pr.get("base_ref", ""), "observed_head_ref": pr.get("head_ref", ""),
            "observed_base_sha": pr.get("base_sha", ""), "observed_head_sha": pr.get("head_sha", ""),
            "error": pr.get("error", ""),
        }
        from .git import pr_identity
        identity_ok = pr_identity(repo, branch, intent["base_sha"], candidate_sha, pr)
        proof["verified"] = identity_ok
        if identity_ok:
            self.system_ref.effects.confirm(effect_id, proof, fencing=begun["fencing"])
        elif pr.get("not_applied_proof") == "not_dispatched":
            proof["not_applied_proof"] = "not_dispatched"
            self.system_ref.effects.not_applied(effect_id, "the pull request was not dispatched", proof,
                                                fencing=begun["fencing"])
        else:
            self.system_ref.effects.mark_unknown(effect_id, "the pull request outcome or identity is unproven",
                                                proof, fencing=begun["fencing"])
        return self._settle_from_ledger(ticket_id)

    def _settle_from_ledger(self, ticket_id: str) -> Dict[str, Any]:
        """The state of the task is the state of its effects."""
        view = self.system_ref.effects.view(ticket_id)
        status = view["status"]
        receipt = view["receipt"]
        # The receipt carries the ledger and, for every effect, what was
        # really observed.
        for effect in view["effects"]:
            proof = effect.get("receipt") or {}
            if effect["kind"] == "push":
                receipt["push"] = {
                    "sha": proof.get("sha", ""),
                    "remote_sha": proof.get("remote_sha", ""),
                    "verified": effect["status"] == effects.CONFIRMED,
                    "status": effect["status"],
                    "error": effect.get("error", ""),
                }
                if effect["status"] == effects.CONFIRMED:
                    receipt["pushed_sha"] = proof.get("sha", "")
                    receipt["remote_sha"] = proof.get("remote_sha", "")
                    receipt["verified"] = True
            if effect["kind"] == "pr":
                receipt["pull_request"] = {
                    "url": proof.get("url", ""),
                    "ok": effect["status"] == effects.CONFIRMED,
                    "status": effect["status"],
                    "error": effect.get("error", ""),
                }
                receipt["pr_url"] = proof.get("url", "")
                receipt["pr_ok"] = effect["status"] == effects.CONFIRMED
                receipt["pr_error"] = effect.get("error", "")
        error = ""
        if status == effects.UNKNOWN:
            error = "the outcome of an effect is not known: " + "; ".join(
                e.get("error", "") for e in view["effects"] if e.get("error")
            )
        elif status == effects.PARTIAL:
            error = "only part of the effect was applied: " + "; ".join(
                e.get("error", "") for e in view["effects"] if e.get("error")
            )
        elif status == effects.NOT_APPLIED:
            error = "the effect was not applied: " + "; ".join(
                e.get("error", "") for e in view["effects"] if e.get("error")
            )
        state = {
            effects.CONFIRMED: st.DONE,
            effects.UNKNOWN: st.UNKNOWN,
            effects.PARTIAL: st.PARTIAL,
            effects.NOT_APPLIED: st.FAILED,
        }.get(status, st.FAILED)
        settled = self.system_ref.state.transition(
            ticket_id,
            state,
            # The task may already be unknown or partial: the ledger is
            # the truth and it settles the task from wherever it is.
            from_states=(st.DISPATCHING, st.UNKNOWN, st.PARTIAL, st.FAILED),
            actor="core",
            effect_receipt=dumps(receipt),
            error=error[:800],
        )
        if settled:
            worker = self.engine.row("SELECT * FROM workers WHERE ticket_id=?", (ticket_id,))
            if worker:
                self.report_result(
                    worker["id"],
                    self._summary_for(status, receipt),
                    [{"path": receipt.get("pushed_sha", ""), "kind": "commit"}],
                    receipt,
                    report_status=state,
                )
        return {"ok": settled, "status": status, "receipt": receipt, "state": state}

    def _summary_for(self, status: str, receipt: Dict[str, Any]) -> str:
        sha = receipt.get("pushed_sha", "")
        if status == effects.CONFIRMED:
            return "Pushed " + sha[:12] + ". " + (receipt.get("pr_url") or "")
        if status == effects.UNKNOWN:
            return "The outcome of the effect is not known. A human has to look at it."
        if status == effects.PARTIAL:
            return "Only part of the effect was applied: " + sha[:12] + " is on the remote."
        return "The effect was not applied."

    def _check_dispatch(self, ticket: Dict[str, Any], approval: Dict[str, Any]) -> str:
        """Every reason to refuse the push, checked at the boundary."""
        settings = self.system_ref.settings()
        if ticket.get("status") != st.DISPATCHING:
            return "the task is not in the dispatching state"
        if approval.get("ticket_id") != ticket["id"]:
            return "approval belongs to another ticket"
        if approval.get("status") != "approved":
            return "the approval is " + str(approval.get("status"))
        if approval.get("expires_at") and approval["expires_at"] < now():
            return "the approval expired"
        if int(approval.get("epoch", 0)) != int(ticket.get("epoch", 0)):
            return "the epoch of the approval does not match the task"
        if int(approval.get("policy_revision", 0)) != int(self.system_ref.policy_revision()):
            return "the policy changed after the approval"
        candidate_sha = ticket.get("candidate_sha", "")
        if approval.get("candidate_sha") != candidate_sha:
            return "the approval is for a different commit"
        evidence_id = ticket.get("evidence_id", "")
        if approval.get("evidence_id") != evidence_id:
            return "the approval is for a different evidence"
        evidence = self.system_ref.verifier.get(evidence_id) if evidence_id else None
        if not evidence:
            return "the evidence is missing"
        trusted_report = (evidence.get("report") or {}).get("trusted") or {}
        if (trusted_report.get("version") != 1 or trusted_report.get("verdict") != "PASS"
                or not trusted_report.get("cases")):
            return "the evidence has no control-plane oracle pass"
        if evidence.get("verdict") != "PASS":
            return "the evidence does not pass"
        if evidence.get("candidate_sha") != candidate_sha:
            return "the evidence is for a different commit"
        if evidence.get("tree_sha") != ticket.get("tree_sha"):
            return "the evidence is for a different tree"
        if int(evidence.get("epoch", -1)) != int(ticket.get("epoch", 0)) or int(evidence.get("policy_revision", -1)) != int(self.system_ref.policy_revision()):
            return "the evidence policy or epoch is stale"
        repo = self.repos.get(ticket.get("repo_id")) if self.repos else None
        if repo is None:
            return "the repository of the task is gone"
        approved_scope = loads(approval.get("scope"), {}) or {}
        if any(approved_scope.get(k) != v for k, v in (
            ("repo", repo["name"]), ("remote", repo.get("url", "")),
            ("provider", repo.get("provider", "git")), ("project", repo.get("project", "")),
            ("api_url", repo.get("api_url", "")),
            ("base_sha", ticket.get("base_sha", "")), ("branch", ticket.get("branch_name", "")),
        )):
            return "the approved target changed"
        from . import trusted
        try:
            suite = trusted.resolve_suite(settings, repo["name"])
        except trusted.SuiteError:
            return "the trusted suite is no longer available"
        if suite[0] != trusted_report.get("suite_sha256") or trusted_report.get("oracle_sha256") != trusted.ORACLE_DIGEST:
            return "the trusted suite or evaluator changed after verification"
        if not evidence.get("source_unchanged") or not evidence.get("source_read_only"):
            return "the immutable source proof is missing"
        git = self.repos.workspace(repo, ticket["id"])
        head = git.head_sha(ticket["id"])
        if head != candidate_sha:
            return "the branch moved after the verification: " + head + " != " + candidate_sha
        actual_tree = git.tree_sha(ticket["id"])
        if actual_tree != ticket.get("tree_sha"):
            return "the candidate tree does not match the verified tree"
        base_ref = git.remote_ref(ticket["id"], repo.get("base_ref") or repo.get("default_branch") or "main")
        if not base_ref.get("answered") or not base_ref.get("sha") or base_ref["sha"] != ticket.get("base_sha"):
            return "the base branch moved or cannot be verified"
        branch = ticket.get("branch_name", "")
        remote_answer = git.remote_ref(ticket["id"], branch)
        if not remote_answer.get("answered"):
            return "the remote branch cannot be verified"
        remote_branch = remote_answer.get("sha", "")
        if remote_branch and remote_branch != candidate_sha:
            return "the remote branch already exists with a different commit"
        if not settings.get("approval", {}).get("require_for_push", True):
            return "pushing without an approval is not allowed"
        return ""

    # ------------------------------------------------------------- results
    def _finish_report(self, ticket: Dict[str, Any], worker_id: str, text: str, workspace: str) -> Dict[str, Any]:
        summary = (text or "").strip()
        folder = self.system_ref.settings().get("research", {}).get("output_dir", "research")
        name = ticket["id"].replace("_", "-") + ".md"
        from .sandbox import WorkerSandbox

        path = WorkerSandbox(workspace).write_text(os.path.join(folder, name), summary)
        self.report_result(worker_id, summary, [{"path": path, "kind": "report"}], state=st.DONE)
        return {"ok": True, "status": st.DONE, "summary": summary}

    def report_result(
        self,
        worker_id: Optional[str],
        summary: str,
        artifacts: Optional[List[Dict[str, Any]]] = None,
        extra: Optional[Dict[str, Any]] = None,
        state: Optional[str] = None,
        report_status: str = "done",
    ) -> Dict[str, Any]:
        extra = extra or {}
        ticket_id = None
        if worker_id:
            worker = self.engine.row("SELECT * FROM workers WHERE id=?", (worker_id,))
            ticket_id = worker["ticket_id"] if worker else None
        if ticket_id is None:
            return {"ok": False, "error": "unknown worker"}

        def _w(conn):
            conn.execute(
                "UPDATE workers SET status=?, last_progress=?, heartbeat_at=? WHERE id=?",
                (report_status, now(), now(), worker_id),
            )
            if state:
                conn.execute(
                    "UPDATE tickets SET status=?, result=?, updated_at=? WHERE id=?",
                    (state, summary[:4000], now(), ticket_id),
                )
            else:
                conn.execute(
                    "UPDATE tickets SET result=?, updated_at=? WHERE id=?",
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
                    "status": report_status,
                    "summary": summary,
                    "artifacts": artifacts or [],
                    "pr_url": extra.get("pr_url", ""),
                    "error": extra.get("error", ""),
                },
            )

        self.engine.write(_w)
        return {"ok": True, "ticket_id": ticket_id}

    def _write_receipt(self, ticket_id: str, receipt: Dict[str, Any]) -> None:
        """Record what the effect really was, even when it failed."""
        self.engine.write(
            lambda conn: conn.execute(
                "UPDATE tickets SET effect_receipt=?, updated_at=? WHERE id=?",
                (dumps(receipt), now(), ticket_id),
            )
        )

    def _settle(self, ticket_id: str, status: str, receipt: Dict[str, Any], error: str = "") -> bool:
        """Write the receipt and the new state in one transaction.

        Every effect that was applied is on the record, whatever the
        outcome of the task is.
        """
        fields: Dict[str, Any] = {"effect_receipt": dumps(receipt)}
        if error:
            fields["error"] = error[:800]
        settled = self.system_ref.state.transition(
            ticket_id, status, from_states=(st.DISPATCHING,), actor="core", **fields
        )
        if not settled:
            self._write_receipt(ticket_id, receipt)
            self.engine.write(
                lambda conn: self.engine.log(
                    conn, "core", "dispatch.state_conflict",
                    {"ticket": ticket_id, "status": status},
                )
            )
        return settled

    def _fail(self, ticket: Dict[str, Any], worker_id: Optional[str], error: str) -> None:
        ticket_id = ticket["id"]

        def _w(conn):
            if worker_id:
                conn.execute(
                    "UPDATE workers SET status='failed', heartbeat_at=? WHERE id=?", (now(), worker_id)
                )
            conn.execute(
                # A refused or failed dispatch leaves 'dispatching' too: the
                # task must not stay in a state that nothing will ever
                # finish.  A done or cancelled task is never overwritten.
                "UPDATE tickets SET status=?, error=?, updated_at=? WHERE id=? AND status NOT IN (?,?)",
                (st.FAILED, error[:800], now(), ticket_id, st.DONE, st.CANCELLED),
            )
            self.engine.log(conn, "worker", "worker.failed", {"ticket": ticket_id, "error": error})
            self.engine.enqueue(
                conn,
                "router.report",
                {
                    "ticket_id": ticket_id,
                    "worker_id": worker_id,
                    "status": "failed",
                    "summary": "Failed: " + error,
                    "error": error,
                },
            )

        self.engine.write(_w)

    def reconcile_effects(self, ticket_id: str) -> Dict[str, Any]:
        """Settle the unknown effects of a task with what the remote shows.

        Nothing is pushed again and nothing is approved again: the
        remote is read and the ledger is updated.
        """
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        if not ticket:
            return {"ok": False, "error": "unknown ticket"}
        repo = self.repos.get(ticket["repo_id"]) if self.repos else None
        git = self.repos.workspace(repo, ticket_id) if repo else None
        self.system_ref.effects.reconcile(ticket_id, git)
        return self._settle_from_ledger(ticket_id)

    def resume_effects(self, ticket_id: str) -> Dict[str, Any]:
        """Ask for the approval of the part that did not happen.

        A task that is partial or unknown is never replayed as a whole.
        Only the missing effect is asked for again, and the approval is
        bound to exactly that scope: the same candidate, the same
        evidence, the same branch.
        """
        view = self.system_ref.effects.view(ticket_id)
        if not view["effects"]:
            return {"ok": False, "error": "the task has no effect to reconcile"}
        if any(e["status"] in (effects.DISPATCHED, effects.UNKNOWN) for e in view["effects"]):
            return {"ok": False, "error": "an unresolved effect must be reconciled before retry"}
        latest = {}
        for e in view["effects"]:
            if e["kind"] not in latest or e["attempt"] > latest[e["kind"]]["attempt"]:
                latest[e["kind"]] = e
        missing = [e for e in latest.values() if e["status"] != effects.CONFIRMED]
        if not missing:
            push = latest.get("push")
            if push and "pr" not in latest and push["intent"].get("action") == "push_and_pull_request":
                # No PR intent was ever recorded: no PR was dispatched by the core.
                missing = [{"kind": "pr", "intent": push["intent"],
                            "receipt": {"not_applied_proof": "not_dispatched"}}]
            else:
                return {"ok": False, "error": "every effect of the task is confirmed"}
        if any(e["status"] in (effects.DISPATCHED, effects.UNKNOWN) for e in view["effects"]):
            return {"ok": False, "error": "an unresolved effect must be reconciled before retry"}
        target = missing[-1]
        if (target.get("receipt") or {}).get("not_applied_proof") not in ("remote_rejected", "not_dispatched"):
            return {"ok": False, "error": "non-application is not proven"}
        intent = target.get("intent") or {}
        ticket = self.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        if not ticket:
            return {"ok": False, "error": "unknown ticket"}
        if intent.get("head_sha") != ticket.get("candidate_sha"):
            return {"ok": False, "error": "the candidate of the effect is not the candidate of the task"}
        if intent.get("evidence_id") != ticket.get("evidence_id"):
            return {"ok": False, "error": "the evidence of the effect is not the evidence of the task"}
        bindings = {
            "repo": intent.get("repo", ""),
            "remote": intent.get("remote", ""),
            "provider": intent.get("provider", "git"),
            "project": intent.get("project", ""),
            "api_url": intent.get("api_url", ""),
            "branch": intent.get("branch", ""),
            "base_sha": intent.get("base_sha", ""),
            "candidate_sha": intent.get("head_sha", ""),
            "evidence_id": intent.get("evidence_id", ""),
            "action": "push" if target["kind"] == "push" else "pr",
            "policy_revision": int(intent.get("policy_revision", 0)),
            "epoch": int(intent.get("epoch", 0)),
        }
        approval_id = self.approvals.request(
            ticket_id,
            "retry the " + target["kind"] + " of " + bindings["branch"],
            "Only the missing effect is retried, with the same candidate.",
            "medium",
            bindings=bindings,
            actor="core",
        )
        self.system_ref.state.transition(
            ticket_id,
            st.AWAITING_APPROVAL,
            from_states=(st.PARTIAL, st.UNKNOWN, st.FAILED),
            actor="core",
        )
        return {"ok": True, "approval_id": approval_id, "kind": target["kind"]}

    # -------------------------------------------------------------- resume
    def resume(self, worker_id: str) -> Dict[str, Any]:
        """A retry.  Only a task that failed for a known reason may run
        again, and never one whose outcome is unknown."""
        ticket = self.engine.row(
            "SELECT * FROM tickets WHERE id=(SELECT ticket_id FROM workers WHERE id=?)", (worker_id,)
        )
        if not ticket:
            return {"ok": False, "error": "unknown worker"}
        if ticket.get("status") in (st.UNKNOWN, st.PARTIAL):
            # Only the missing effect is reconciled, never the whole task.
            return self.resume_effects(ticket["id"])
        if ticket.get("status") not in (st.FAILED, st.QUEUED):
            return {"ok": False, "error": "the task is not retryable in state " + str(ticket.get("status"))}
        self.engine.write(
            lambda conn: conn.execute(
                "UPDATE tickets SET status=?, updated_at=? WHERE id=?", (st.QUEUED, now(), ticket["id"])
            )
        )
        return self.run(worker_id)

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
            # Only a task that is not running an effect may be reported as
            # cancelled.  A task in 'dispatching' is pushing right now:
            # calling it cancelled would be a lie.
            if current is not None and current["status"] in (
                st.QUEUED, st.CLAIMED, st.RUNNING, st.VERIFYING, st.AWAITING_APPROVAL
            ):
                conn.execute(
                    "UPDATE tickets SET status=?, updated_at=? WHERE id=? AND status=?",
                    (st.CANCELLED, now(), ticket_id, current["status"]),
                )
            self.engine.log(conn, "supervisor", "ticket.stopped", {"ticket": ticket_id, "note": note})

        self.engine.write(_w)

    def cancel(self, ticket_id: str, reason: str = "cancelled by a human") -> bool:
        """Cancel a task and kill its process tree.

        A task whose effect is already on its way cannot be cancelled:
        the cancel is refused, the ticket keeps the state it has and the
        receipt of the effect is written.  Reporting 'cancelled' for a
        task that is pushing would be a lie.
        """
        current = self.system_ref.state.state_of(ticket_id)
        if current not in (
            st.QUEUED, st.CLAIMED, st.RUNNING, st.VERIFYING, st.AWAITING_APPROVAL
        ):
            if current == st.DISPATCHING:
                # The effect is on its way.  The cancel is a request, it
                # does not pretend that the task stopped.
                self.engine.write(
                    lambda conn: conn.execute(
                        "UPDATE tickets SET cancel_requested=1, updated_at=? WHERE id=?",
                        (now(), ticket_id),
                    )
                )
                self.engine.write(
                    lambda conn: self.engine.log(
                        conn, "human", "cancel.requested",
                        {"ticket": ticket_id, "status": current, "reason": reason},
                    )
                )
            else:
                self.engine.write(
                    lambda conn: self.engine.log(
                        conn, "human", "cancel.refused",
                        {"ticket": ticket_id, "status": current, "reason": reason},
                    )
                )
            return False
        self.kill_run(ticket_id)
        ok = self.system_ref.state.cancel(ticket_id, reason)
        if ok:
            self.stop(ticket_id, reason)
        return ok

    def kill_run(self, ticket_id: str) -> None:
        """Kill the whole process tree of a running task."""
        worker = self.engine.row("SELECT * FROM workers WHERE ticket_id=?", (ticket_id,))
        if not worker:
            return
        context = loads(worker["context"], {}) or {}
        pid = context.get("pid")
        if not pid:
            return
        import signal

        try:
            os.killpg(int(pid), signal.SIGKILL)
        except (OSError, ProcessLookupError, ValueError):
            pass

    def _save_context(self, worker_id: str, context: Dict[str, Any], ticket_id: str) -> None:
        def _w(conn):
            conn.execute("UPDATE workers SET context=? WHERE id=?", (dumps(context), worker_id))
            conn.execute("UPDATE tickets SET updated_at=? WHERE id=?", (now(), ticket_id))

        self.engine.write(_w)

    system_ref: Any = None
