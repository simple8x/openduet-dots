"""Real git behaviour through the execution boundary.

The tests use a local bare repository as the remote, so the whole path
(clone, edit, stage, verify, approve, push) runs without network.
"""

from __future__ import annotations

import os
import subprocess
import tempfile
import unittest

from orchestra.core.sandbox import WorkerSandbox
from orchestra.core.system import System
from orchestra.core.tools import ToolExecutor
from tests.helpers import harness_script, make_remote, remote_branches, remote_sha, configure_trusted_fixture


class TestGitWorkflow(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orchestra-git-")
        self.system = System(data_dir=os.path.join(self.tmp, "data"))
        settings = self.system.settings()
        settings["daemon"]["async_workers"] = False
        self.system.set_settings(daemon=settings["daemon"])
        verification = dict(settings.get("verification", {}))
        verification["commands"] = [harness_script("true")]  # the harness decides the test
        self.system.set_settings(verification=verification)
        self.remote = make_remote(self.tmp)
        self.main_sha = remote_sha(self.remote, "main")
        self.repo = self.system.repos.add(
            name="demo", url=self.remote, provider="git", default_branch="main"
        )
        configure_trusted_fixture(self.system, self.tmp)

    def tearDown(self):
        self.system.close()

    def _create(self, goal: str = "add an agent note"):
        return self.system.router.create_task(
            goal=goal, kind="code", repo="demo", source="test", thread="t-" + goal[:6]
        )

    def _approve(self) -> str:
        pending = self.system.approvals.pending()
        self.assertEqual(len(pending), 1)
        self.system.approvals.decide(pending[0]["id"], True, note="ok")
        return pending[0]["id"]

    def test_the_worker_stages_and_waits_for_an_approval(self):
        result = self._create()
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        self.assertEqual(ticket["status"], "awaiting_approval")
        self.assertTrue(ticket["candidate_sha"])
        self.assertTrue(ticket["evidence_id"])
        # nothing is pushed before the approval
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))

    def test_an_approved_task_pushes_the_exact_commit(self):
        result = self._create()
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        candidate = ticket["candidate_sha"]
        self._approve()
        after = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        self.assertEqual(after["status"], "done")
        branches = remote_branches(self.remote)
        self.assertTrue(any(b.startswith("agent/") for b in branches), branches)
        branch = [b for b in branches if b.startswith("agent/")][0]
        self.assertEqual(remote_sha(self.remote, branch), candidate)
        import json

        receipt = json.loads(after["effect_receipt"])
        self.assertEqual(receipt["pushed_sha"], candidate)
        self.assertEqual(receipt["remote_sha"], candidate)
        self.assertTrue(receipt["verified"])

    def test_every_push_needs_an_approval(self):
        result = self._create("needs approval")
        pending = self.system.approvals.pending()
        self.assertEqual(len(pending), 1)
        approval = pending[0]
        # the approval binds the commit, the base and the evidence
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        self.assertEqual(approval["candidate_sha"], ticket["candidate_sha"])
        self.assertEqual(approval["evidence_id"], ticket["evidence_id"])
        self.assertEqual(approval["base_sha"], ticket["base_sha"])
        self.assertEqual(approval["repo"], "demo")
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))

    def test_the_agent_never_merges(self):
        self._create("no merge")
        self._approve()
        self.assertEqual(remote_sha(self.remote, "main"), self.main_sha)

    def test_research_task_writes_a_report_file(self):
        result = self.system.router.create_task(
            goal="summarise the repository", kind="research", source="test", thread="t4"
        )
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        self.assertEqual(ticket["status"], "done")
        artifacts = self.system.engine.rows(
            "SELECT * FROM artifacts WHERE ticket_id=?", (ticket["id"],)
        )
        self.assertTrue(any(a["kind"] == "report" for a in artifacts))


class TestToolsExecutor(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orchestra-tools-")
        self.system = System(data_dir=os.path.join(self.tmp, "data"))
        self.sandbox = WorkerSandbox(os.path.join(self.tmp, "ws"))
        self.ticket = {"id": "tkt_x", "goal": "g", "kind": "code"}
        self.executor = ToolExecutor(
            self.system.settings(), "code", self.sandbox, ticket_id="tkt_x", goal="g"
        )

    def tearDown(self):
        self.system.close()

    def test_write_and_read(self):
        out = self.executor.execute("write_file", {"path": "a.txt", "content": "hello"})
        self.assertTrue(out["ok"])
        out = self.executor.execute("read_file", {"path": "a.txt"})
        self.assertEqual(out["output"], "hello")

    def test_edit_reports_missing_text(self):
        self.executor.execute("write_file", {"path": "b.txt", "content": "alpha"})
        out = self.executor.execute("edit_file", {"path": "b.txt", "old": "beta", "new": "gamma"})
        self.assertFalse(out["ok"])
        out = self.executor.execute("edit_file", {"path": "b.txt", "old": "alpha", "new": "gamma"})
        self.assertTrue(out["ok"])

    def test_run_command_is_sandboxed(self):
        out = self.executor.execute("run_command", {"command": "echo hi && pwd"})
        self.assertTrue(out["ok"])
        self.assertIn("hi", out["output"])

    def test_path_escape_is_rejected(self):
        out = self.executor.execute("read_file", {"path": "../../etc/passwd"})
        self.assertFalse(out["ok"])

    def test_search_repo(self):
        self.executor.execute("write_file", {"path": "c.py", "content": "def marker():\n    pass\n"})
        out = self.executor.execute("search_repo", {"pattern": "marker"})
        self.assertIn("c.py", out["output"])
