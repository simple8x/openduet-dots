"""Regression tests for the security findings.

Every test here reproduces one finding from a review of this system:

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

from orchestra.core.sandbox import WorkerSandbox, sanitized_env
from orchestra.core.system import System
from orchestra.core.tools import ToolExecutor
from tests.helpers import ScriptedAdapter, harness_script, make_remote, remote_branches, configure_trusted_fixture


class SecurityBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orchestra-sec-")
        self.system = System(data_dir=os.path.join(self.tmp, "data"))
        settings = self.system.settings()
        settings["daemon"]["async_workers"] = False
        self.system.set_settings(daemon=settings["daemon"])
        self.remote = ""
        self.repo = None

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

    def add_repo(self, name="demo"):
        self.remote = make_remote(self.tmp)
        self.repo = self.system.repos.add(
            name=name, url=self.remote, provider="git", default_branch="main"
        )
        configure_trusted_fixture(self.system, self.tmp, name)
        return self.remote

    def harness(self, command):
        settings = self.system.settings()
        verification = dict(settings.get("verification", {}))
        verification["commands"] = [harness_script(command)]
        self.system.set_settings(verification=verification)

    def use_model(self, turns):
        self.system.model = ScriptedAdapter(turns)
        self.system.broker.model = self.system.model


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
    def test_a_failing_harness_test_blocks_commit_and_push(self):
        self.add_repo()
        self.harness("exit 1")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "write_file",
                            "arguments": {"path": "code.py", "content": "print('hi')\n"},
                        }
                    ]
                },
                {"text": "All done, tests pass."},
            ]
        )
        result = self.system.router.create_task(
            goal="change something", kind="code", repo="demo", source="test", thread="t1"
        )
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        self.assertEqual(ticket["status"], "failed")
        self.assertIn("verification", (ticket["error"] or "").lower())
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))
        # no commit was created at all
        self.assertEqual(ticket["candidate_sha"], "")
        self.assertEqual(self.system.engine.rows("SELECT * FROM artifacts WHERE ticket_id=?", (ticket["id"],)), [])

    def test_the_verdict_is_bound_to_the_candidate_tree(self):
        self.add_repo()
        self.harness("true")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "write_file",
                            "arguments": {"path": "code.py", "content": "print('hi')\n"},
                        }
                    ]
                },
                {"text": "Changed the code."},
            ]
        )
        result = self.system.router.create_task(
            goal="change something", kind="code", repo="demo", source="test", thread="t2"
        )
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        evidence = self.system.verifier.get(ticket["evidence_id"])
        self.assertEqual(evidence["verdict"], "PASS")
        self.assertEqual(evidence["tree_sha"], ticket["tree_sha"])
        self.assertEqual(evidence["candidate_sha"], ticket["candidate_sha"])
        self.assertEqual(evidence["base_sha"], ticket["base_sha"])
        # The evidence names the command that really ran: the harness of
        # the test also writes the report of the test.
        self.assertEqual(len(evidence["test_commands"]), 1)
        self.assertIn("true", evidence["test_commands"][0])


class TestApprovalBoundary(SecurityBase):
    def test_a_denied_approval_cannot_be_dispatched(self):
        self.add_repo()
        self.harness("true")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "write_file",
                            "arguments": {"path": "code.py", "content": "print('hi')\n"},
                        }
                    ]
                },
                {"text": "Changed the code."},
            ]
        )
        result = self.system.router.create_task(
            goal="change something", kind="code", repo="demo", source="test", thread="t1"
        )
        ticket_id = result["ticket_id"]
        pending = self.system.approvals.pending()
        self.assertEqual(len(pending), 1)
        self.system.approvals.decide(pending[0]["id"], False, note="not now")

        # Even a direct dispatch at the execution boundary must refuse.
        outcome = self.system.workers.dispatch(ticket_id, pending[0]["id"])
        self.assertFalse(outcome.get("ok"))
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        self.assertNotEqual(ticket["status"], "done")
        actions = [r["action"] for r in self.system.engine.audit_rows(100)]
        self.assertTrue(
            "dispatch.refused" in actions or "approval.refused" in actions, actions
        )

    def test_an_approval_can_be_consumed_only_once(self):
        self.add_repo()
        self.harness("true")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "write_file",
                            "arguments": {"path": "code.py", "content": "print('hi')\n"},
                        }
                    ]
                },
                {"text": "Changed the code."},
            ]
        )
        result = self.system.router.create_task(
            goal="change something", kind="code", repo="demo", source="test", thread="t2"
        )
        pending = self.system.approvals.pending()[0]
        self.system.approvals.decide(pending["id"], True, note="ok")
        # the approval was consumed by the dispatch that the decision started
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        self.assertEqual(ticket["status"], "done")
        second = self.system.workers.dispatch(result["ticket_id"], pending["id"])
        self.assertFalse(second.get("ok"))
        self.assertEqual(
            self.system.engine.row("SELECT status FROM approvals WHERE id=?", (pending["id"],))["status"],
            "consumed",
        )

    def test_an_expired_approval_is_refused(self):
        self.add_repo()
        self.harness("true")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "write_file",
                            "arguments": {"path": "code.py", "content": "print('hi')\n"},
                        }
                    ]
                },
                {"text": "Changed the code."},
            ]
        )
        result = self.system.router.create_task(
            goal="change something", kind="code", repo="demo", source="test", thread="t3"
        )
        pending = self.system.approvals.pending()[0]
        self.system.approvals.decide(pending["id"], True, note="ok")
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE approvals SET expires_at=? WHERE id=?", (1, pending["id"])
            )
        )
        outcome = self.system.workers.dispatch(result["ticket_id"], pending["id"])
        self.assertFalse(outcome.get("ok"))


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
            self.use_model(
                [
                    {
                        "tool_calls": [
                            {
                                "id": "c1",
                                "name": "run_command",
                                "arguments": {"command": "env; echo ---; ls /"},
                            }
                        ]
                    },
                    {"text": "done"},
                ]
            )
            result = self.system.router.create_task(
                goal="look around", kind="code", source="test", thread="t1"
            )
            worker = self.system.engine.row(
                "SELECT * FROM workers WHERE ticket_id=?", (result["ticket_id"],)
            )
            context = json.loads(worker["context"])
            output = ""
            for message in context.get("messages", []):
                if message.get("role") == "tool":
                    output += message.get("content", "")
            self.assertNotIn("ghp_supersecret", output)
            self.assertNotIn("ORCHESTRA_GITHUB_TOKEN", output)
            self.assertNotIn("orchestra.db", output)
            # the core source and the database are not visible in the sandbox
            self.assertNotIn("orchestra/core", output)
            self.assertNotIn("data/runs", output)
        finally:
            os.environ.pop("ORCHESTRA_GITHUB_TOKEN", None)

    def test_worker_cannot_read_the_database_file(self):
        executor = self.executor()
        db_path = os.path.join(self.system.data_dir, "orchestra.db")
        out = executor.execute("read_file", {"path": db_path})
        self.assertFalse(out["ok"])
        out = executor.execute("read_file", {"path": "../orchestra.db"})
        self.assertFalse(out["ok"])
