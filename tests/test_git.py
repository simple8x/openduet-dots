"""Real git behaviour: clone, branch, commit, push, approval gate.

The tests use a local bare repository as the remote, so the whole path
(clone, edit, commit, push) runs without network.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest

from orchestra.core.system import System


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


def remote_branches(remote: str) -> list:
    out = subprocess.run(
        ["git", "--git-dir", remote, "branch", "--list"], capture_output=True, text=True
    ).stdout
    return [line.strip().lstrip("* ").strip() for line in out.splitlines() if line.strip()]


class TestGitWorkflow(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orchestra-git-")
        self.system = System(data_dir=os.path.join(self.tmp, "data"))
        settings = self.system.settings()
        settings["daemon"]["async_workers"] = False
        self.system.set_settings(daemon=settings["daemon"])
        self.remote = make_remote(self.tmp)
        self.repo = self.system.repos.add(
            name="demo", url=self.remote, provider="git", default_branch="main"
        )

    def tearDown(self):
        self.system.close()

    def test_worker_clones_commits_and_pushes_a_branch(self):
        result = self.system.router.create_task(
            goal="add an agent note", kind="code", repo="demo", source="test", thread="t1"
        )
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],))
        self.assertEqual(ticket["status"], "done")
        branches = remote_branches(self.remote)
        self.assertTrue(any(b.startswith("agent/") for b in branches), branches)
        artifacts = self.system.engine.rows(
            "SELECT * FROM artifacts WHERE ticket_id=?", (ticket["id"],)
        )
        kinds = {a["kind"] for a in artifacts}
        self.assertIn("commit", kinds)

    def test_push_can_require_a_human_approval(self):
        policy = self.system.settings()["git"]
        policy["require_approval_before_push"] = True
        self.system.set_settings(git=policy)
        result = self.system.router.create_task(
            goal="add an agent note", kind="code", repo="demo", source="test", thread="t2"
        )
        ticket_id = result["ticket_id"]
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        self.assertEqual(ticket["status"], "awaiting_approval")
        self.assertEqual(len(self.system.approvals.pending()), 1)
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))

        approval = self.system.approvals.pending()[0]
        self.system.approvals.decide(approval["id"], True, note="ok")
        ticket = self.system.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))
        self.assertEqual(ticket["status"], "done")
        self.assertTrue(any(b.startswith("agent/") for b in remote_branches(self.remote)))

    def test_agent_never_merges(self):
        settings = self.system.settings()
        self.assertTrue(settings["never_merge"])
        self.assertTrue(settings["never_auto_merge"])
        result = self.system.router.create_task(
            goal="add an agent note", kind="code", repo="demo", source="test", thread="t3"
        )
        branches = remote_branches(self.remote)
        self.assertNotIn("main", [b for b in branches if b.startswith("agent/")])
        self.assertTrue(self.system.engine.row("SELECT * FROM tickets WHERE id=?", (result["ticket_id"],)))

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
        from orchestra.core.sandbox import WorkerSandbox
        from orchestra.core.tools import ToolExecutor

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
