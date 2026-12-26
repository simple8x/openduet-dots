"""Regression tests for the security findings.

Every test here reproduces one finding from the review of this system:

1. the worker could read files outside the workspace
2. the worker could write into a neighbouring directory
3. a git token leaked into the worker shell
4. a research task was given file write and shell tools
5. a failing test command did not stop the commit and the push
6. a denied approval could still be resumed into a push
7. the clone token ended up in the remote URL and in .git/config
8. the API served data without authentication
9. the worker was not separated from the database and the credentials
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest

from orchestra.core.models import ModelTurn, ToolCall
from orchestra.core.sandbox import WorkerSandbox, sanitized_env
from orchestra.core.system import System
from orchestra.core.tools import ToolExecutor


class ScriptedAdapter:
    """A model whose turns are scripted, so a test can drive the agent."""

    name = "scripted"

    def __init__(self, turns):
        self.turns = list(turns)
        self.index = 0

    def complete(self, messages, tools):
        turn = self.turns[min(self.index, len(self.turns) - 1)]
        self.index += 1
        return ModelTurn(
            text=turn.get("text", ""),
            tool_calls=[ToolCall(**c) for c in turn.get("tool_calls", [])],
        )

    def admit(self, ctx):
        from orchestra.core.models import Decision

        return Decision(action="ignore")

    def reply(self, ctx):
        return ctx.result.get("summary", "")


def make_remote(root: str) -> str:
    remote = os.path.join(root, "remote.git")
    subprocess.run(["git", "init", "--bare", "-b", "main", remote], check=True, capture_output=True)
    seed = os.path.join(root, "seed")
    subprocess.run(["git", "clone", remote, seed], check=True, capture_output=True)
    with open(os.path.join(seed, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# demo\n")
    subprocess.run(["git", "-C", seed, "add", "-A"], check=True, capture_output=True)
    subprocess.run(
        ["git", "-C", seed, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"],
        check=True,
        capture_output=True,
    )
    subprocess.run(["git", "-C", seed, "push", "origin", "main"], check=True, capture_output=True)
    return remote


def remote_branches(remote: str):
    out = subprocess.run(
        ["git", "--git-dir", remote, "branch", "--list"], capture_output=True, text=True
    ).stdout
    return [line.strip().lstrip("* ").strip() for line in out.splitlines() if line.strip()]


class SecurityBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orchestra-sec-")
        self.system = System(data_dir=os.path.join(self.tmp, "data"))
        settings = self.system.settings()
        settings["daemon"]["async_workers"] = False
        self.system.set_settings(daemon=settings["daemon"])

    def tearDown(self):
        self.system.close()

    def executor(self, kind="code", workspace=None):
        workspace = workspace or os.path.join(self.tmp, "ws")
        os.makedirs(workspace, exist_ok=True)
        return ToolExecutor(
            self.system.settings(),
            kind,
            WorkerSandbox(workspace),
            ticket_id="tkt_x",
            goal="g",
        )


class TestSandboxEscape(SecurityBase):
    def test_absolute_path_is_refused(self):
        executor = self.executor()
        out = executor.execute("read_file", {"path": "/etc/passwd"})
        self.assertFalse(out["ok"])
        self.assertIn("absolute", out["error"])

    def test_relative_escape_is_refused(self):
        executor = self.executor()
        out = executor.execute("read_file", {"path": "../../etc/passwd"})
        self.assertFalse(out["ok"])

    def test_sibling_directory_is_refused(self):
        root = os.path.join(self.tmp, "dirs")
        workspace = os.path.join(root, "ws")
        sibling = os.path.join(root, "ws-evil")
        os.makedirs(workspace)
        os.makedirs(sibling)
        executor = self.executor(workspace=workspace)
        out = executor.execute("write_file", {"path": "../ws-evil/evil.txt", "content": "x"})
        self.assertFalse(out["ok"])
        self.assertFalse(os.path.exists(os.path.join(sibling, "evil.txt")))

    def test_symlink_out_of_the_workspace_is_refused(self):
        workspace = os.path.join(self.tmp, "ws")
        os.makedirs(workspace)
        outside = os.path.join(self.tmp, "outside.txt")
        with open(outside, "w", encoding="utf-8") as fh:
            fh.write("secret")
        os.symlink(outside, os.path.join(workspace, "link.txt"))
        executor = self.executor(workspace=workspace)
        out = executor.execute("read_file", {"path": "link.txt"})
        self.assertFalse(out["ok"])


class TestTokenLeak(SecurityBase):
    def test_worker_environment_has_no_token(self):
        os.environ["ORCHESTRA_GITHUB_TOKEN"] = "ghp_supersecret"
        os.environ["GITHUB_TOKEN"] = "ghp_another"
        os.environ["MY_API_KEY"] = "key-secret"
        try:
            executor = self.executor()
            out = executor.execute("run_command", {"command": "env"})
            self.assertTrue(out["ok"])
            self.assertNotIn("ghp_supersecret", out["output"])
            self.assertNotIn("ghp_another", out["output"])
            self.assertNotIn("key-secret", out["output"])
        finally:
            for key in ("ORCHESTRA_GITHUB_TOKEN", "GITHUB_TOKEN", "MY_API_KEY"):
                os.environ.pop(key, None)

    def test_sanitized_env_is_built_from_scratch(self):
        os.environ["ORCHESTRA_GITHUB_TOKEN"] = "ghp_supersecret"
        try:
            env = sanitized_env()
            self.assertNotIn("ORCHESTRA_GITHUB_TOKEN", env)
            self.assertIn("PATH", env)
        finally:
            os.environ.pop("ORCHESTRA_GITHUB_TOKEN", None)


class TestToolSurfaceByKind(SecurityBase):
    def test_research_task_has_no_write_or_shell_tools(self):
        executor = self.executor(kind="research")
        allowed = executor.allowed_names()
        for forbidden in ("write_file", "edit_file", "delete_file", "run_command"):
            self.assertNotIn(forbidden, allowed)

    def test_research_task_cannot_execute_a_forbidden_tool(self):
        executor = self.executor(kind="research")
        out = executor.execute("write_file", {"path": "x.txt", "content": "x"})
        self.assertFalse(out["ok"])
        out = executor.execute("run_command", {"command": "id"})
        self.assertFalse(out["ok"])

    def test_code_task_keeps_the_full_surface(self):
        executor = self.executor(kind="code")
        allowed = executor.allowed_names()
        self.assertIn("write_file", allowed)
        self.assertIn("run_command", allowed)


class TestVerificationGate(SecurityBase):
    def _setup_repo(self):
        remote = make_remote(self.tmp)
        self.system.repos.add(name="demo", url=remote, provider="git", default_branch="main")
        return remote

    def test_failing_command_blocks_commit_and_push(self):
        remote = self._setup_repo()
        self.system.model = ScriptedAdapter(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "run_command",
                            "arguments": {"command": "exit 1"},
                        }
                    ]
                },
                {"text": "All done, tests pass."},
            ]
        )
        self.system.proxy.model = self.system.model
        result = self.system.router.create_task(
            goal="change something", kind="code", repo="demo", source="test", thread="t1"
        )
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        self.assertEqual(ticket["status"], "failed")
        self.assertIn("verification failed", ticket["error"])
        branches = remote_branches(remote)
        self.assertFalse(any(b.startswith("agent/") for b in branches), branches)
        self.assertFalse(
            self.system.engine.rows("SELECT * FROM artifacts WHERE ticket_id=?", (ticket["id"],))
        )


class TestApprovalBoundary(SecurityBase):
    def _setup(self):
        remote = make_remote(self.tmp)
        self.system.repos.add(name="demo", url=remote, provider="git", default_branch="main")
        policy = self.system.settings()["git"]
        policy["require_approval_before_push"] = True
        self.system.set_settings(git=policy)
        return remote

    def test_denied_approval_cannot_be_resumed_into_a_push(self):
        remote = self._setup()
        result = self.system.router.create_task(
            goal="change something", kind="code", repo="demo", source="test", thread="t1"
        )
        ticket_id = result["ticket_id"]
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        self.assertEqual(ticket["status"], "awaiting_approval")
        pending = self.system.approvals.pending()
        self.assertEqual(len(pending), 1)

        self.system.approvals.decide(pending[0]["id"], False, note="not now")
        worker = self.system.engine.row(
            "SELECT * FROM workers WHERE ticket_id=?", (ticket_id,)
        )
        # The reviewer called resume directly, at the execution boundary.
        self.system.workers.resume(worker["id"])

        branches = remote_branches(remote)
        self.assertFalse(any(b.startswith("agent/") for b in branches), branches)
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        self.assertIn(ticket["status"], ("failed", "stopped"))
        actions = [r["action"] for r in self.system.engine.audit_rows(100)]
        self.assertIn("resume.refused", actions)

    def test_approved_approval_pushes(self):
        remote = self._setup()
        result = self.system.router.create_task(
            goal="change something", kind="code", repo="demo", source="test", thread="t2"
        )
        pending = self.system.approvals.pending()[0]
        self.system.approvals.decide(pending["id"], True, note="ok")
        branches = remote_branches(remote)
        self.assertTrue(any(b.startswith("agent/") for b in branches), branches)


class TestGitCredentialHygiene(SecurityBase):
    def test_clone_never_writes_the_token_into_the_config(self):
        os.environ["ORCHESTRA_GITHUB_TOKEN"] = "ghp_supersecret"
        try:
            remote = make_remote(self.tmp)
            repo = self.system.repos.add(
                name="remote",
                url=remote,
                provider="git",
                default_branch="main",
                token_env="ORCHESTRA_GITHUB_TOKEN",
            )
            workspace = self.system.repos.workspace(repo, "tkt_test")
            workspace.ensure_clone("tkt_test")
            config_path = os.path.join(workspace.workspace_dir("tkt_test"), ".git", "config")
            with open(config_path, "r", encoding="utf-8") as fh:
                config = fh.read()
            self.assertNotIn("ghp_supersecret", config)
            self.assertNotIn("ghp_supersecret", workspace.clone_url())
        finally:
            os.environ.pop("ORCHESTRA_GITHUB_TOKEN", None)


class TestApiAuth(SecurityBase):
    def test_reads_need_the_token(self):
        from orchestra.core.api import ApiServer
        import urllib.error
        import urllib.request

        api = ApiServer(self.system, host="127.0.0.1", port=0, token="secret")
        api.start()
        try:
            request = urllib.request.Request("http://127.0.0.1:%d/tasks" % api.port)
            with self.assertRaises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(request, timeout=10)
            self.assertEqual(caught.exception.code, 401)

            request = urllib.request.Request(
                "http://127.0.0.1:%d/tasks" % api.port,
                headers={"X-Orchestra-Token": "secret"},
            )
            with urllib.request.urlopen(request, timeout=10) as resp:
                self.assertEqual(resp.status, 200)
        finally:
            api.stop()


class TestWorkerIsolation(SecurityBase):
    def test_worker_process_sees_no_credentials_and_no_database(self):
        os.environ["ORCHESTRA_GITHUB_TOKEN"] = "ghp_supersecret"
        try:
            self.system.model = ScriptedAdapter(
                [
                    {
                        "tool_calls": [
                            {
                                "id": "c1",
                                "name": "run_command",
                                "arguments": {"command": "env; echo ---; pwd"},
                            }
                        ]
                    },
                    {"text": "done"},
                ]
            )
            self.system.proxy.model = self.system.model
            result = self.system.router.create_task(
                goal="look around", kind="code", source="test", thread="t1"
            )
            ticket_id = result["ticket_id"]
            worker = self.system.engine.row("SELECT * FROM workers WHERE ticket_id=?", (ticket_id,))
            context = json.loads(worker["context"])
            tool_output = ""
            for message in context.get("messages", []):
                if message.get("role") == "tool":
                    tool_output += message.get("content", "")
            self.assertNotIn("ghp_supersecret", tool_output)
            self.assertNotIn("ORCHESTRA_GITHUB_TOKEN", tool_output)
            self.assertNotIn("orchestra.db", tool_output)
        finally:
            os.environ.pop("ORCHESTRA_GITHUB_TOKEN", None)

    def test_worker_cannot_read_the_database_file(self):
        executor = self.executor()
        db_path = os.path.join(self.system.data_dir, "orchestra.db")
        out = executor.execute("read_file", {"path": db_path})
        self.assertFalse(out["ok"])
        out = executor.execute("read_file", {"path": "../orchestra.db"})
        self.assertFalse(out["ok"])
