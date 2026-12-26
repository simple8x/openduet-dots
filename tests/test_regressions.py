"""The four regressions of the execution boundary.

Each test reproduces one of the reported defects and asserts that the
remediation holds.  With ORCHESTRA_LEGACY=1 the old behaviour is restored
by tests/legacy.py (test code only, the core has no bypass), and these
tests fail: that is how CI proves they are red before the fix and green
after it.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
import unittest
import uuid

from tests.helpers import Base, remote_branches, remote_sha


class TestRegressionShellEscape(Base):
    """A shell command must not reach a file outside the workspace."""

    def test_shell_cannot_read_a_file_outside_the_workspace(self):
        dummy = os.path.join(self.tmp, "dummy.txt")
        with open(dummy, "w", encoding="utf-8") as fh:
            fh.write("SECRET-OUTSIDE")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {"id": "c1", "name": "run_command", "arguments": {"command": "cat " + dummy}}
                    ]
                },
                {"text": "I could not read it."},
            ]
        )
        result = self.create(goal="read the dummy", repo="")
        worker = self.system.engine.row(
            "SELECT * FROM workers WHERE ticket_id=?", (result["ticket_id"],)
        )
        context = json.loads(worker["context"])
        output = ""
        for message in context.get("messages", []):
            if message.get("role") == "tool":
                output += message.get("content", "")
        self.assertNotIn("SECRET-OUTSIDE", output)


class TestRegressionSkipIsNotEvidence(Base):
    """A skipped test is not a passing test."""

    def test_a_skipped_harness_test_blocks_the_push(self):
        self.add_repo()
        self.harness("exit 77")  # the conventional skip exit code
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
                {"text": "I changed the code and skipped the test."},
            ]
        )
        result = self.create(goal="change the code")
        ticket = self.ticket(result["ticket_id"])
        self.assertEqual(ticket["status"], "failed")
        self.assertIn("skip", (ticket["error"] or "").lower())
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))
        self.assertEqual(self.approvals(), [])
        self.assertEqual(ticket["candidate_sha"], "")


class TestRegressionMaxTurn(Base):
    """A worker that runs out of turns never pushes."""

    def test_max_turns_never_pushes(self):
        self.add_repo()
        self.harness("true")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "run_command",
                            "arguments": {"command": "true"},
                        }
                    ]
                }
            ]
        )
        settings = self.system.settings()
        worker_settings = dict(settings.get("worker", {}))
        worker_settings["max_turns"] = 2
        self.system.set_settings(worker=worker_settings)
        result = self.create(goal="loop forever")
        ticket = self.ticket(result["ticket_id"])
        self.assertNotEqual(ticket["status"], "done")
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


class TestRegressionExtraCommit(Base):
    """A commit after the gate must never be pushed."""

    def test_a_commit_after_the_verification_is_refused(self):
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
        result = self.create(goal="change the code")
        ticket = self.ticket(result["ticket_id"])
        self.assertEqual(ticket["status"], "awaiting_approval")
        candidate = ticket["candidate_sha"]
        self.assertTrue(candidate)

        # Somebody commits something else behind our back.
        repo = self.system.repos.get("demo")
        git = self.system.repos.workspace(repo, ticket["id"])
        workspace = git.workspace_dir(ticket["id"])
        with open(os.path.join(workspace, "sneaky.txt"), "w", encoding="utf-8") as fh:
            fh.write("late commit\n")
        subprocess.run(["git", "-C", workspace, "add", "-A"], check=True, capture_output=True)
        subprocess.run(
            [
                "git", "-C", workspace,
                "-c", "user.email=t@t", "-c", "user.name=t",
                "commit", "-m", "a commit that nobody verified",
            ],
            check=True,
            capture_output=True,
        )

        approval = self.approvals()[0]
        self.system.approvals.decide(approval["id"], True, note="ok")
        after = self.ticket(result["ticket_id"])
        self.assertNotEqual(after["status"], "done")
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


class TestRaceAndCancellation(Base):
    """Only one worker may claim a task; a cancel stops everything."""

    def _queued_ticket(self) -> str:
        ticket_id = "tkt_" + uuid.uuid4().hex[:12]
        self.system.engine.write(
            lambda conn: conn.execute(
                "INSERT INTO tickets(id, thread_id, goal, mandate, status, kind, repo_id, "
                "created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (ticket_id, "thr_x", "queued task", "{}", "queued", "code", "", 0, 0),
            )
        )
        return ticket_id

    def test_two_workers_cannot_claim_the_same_task(self):
        from orchestra.core.state import TaskState

        state = TaskState(self.system.engine)
        ticket_id = self._queued_ticket()
        first = state.claim(ticket_id, "wrk_one", 900)
        second = state.claim(ticket_id, "wrk_two", 900)
        self.assertTrue(first)
        self.assertFalse(second)

    def test_cancel_stops_the_task(self):
        from orchestra.core.state import CANCELLED

        ticket_id = self._queued_ticket()
        ok = self.system.cancel_task(ticket_id, "not needed")
        ticket = self.ticket(ticket_id)
        self.assertTrue(ok)
        self.assertEqual(ticket["status"], CANCELLED)

    def test_crash_recovery_marks_the_task_unknown_and_never_replays_it(self):
        from orchestra.core.state import UNKNOWN

        ticket_id = self._queued_ticket()
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE tickets SET status='running', lease_expires=? WHERE id=?",
                (time.time() - 100, ticket_id),
            )
        )
        recovered = self.system.state.recover()
        self.assertTrue(any(t["id"] == ticket_id for t in recovered))
        ticket = self.ticket(ticket_id)
        self.assertEqual(ticket["status"], UNKNOWN)
        report = self.system.watchdog.sweep()
        self.assertNotIn(ticket_id, report.get("retried", []))

    def test_a_timeout_kills_the_run_and_pushes_nothing(self):
        self.add_repo()
        self.harness("true")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "run_command",
                            "arguments": {"command": "sleep 30", "timeout": 2},
                        }
                    ]
                },
                {"text": "done"},
            ]
        )
        settings = self.system.settings()
        worker_settings = dict(settings.get("worker", {}))
        worker_settings["process_timeout_s"] = 8
        self.system.set_settings(worker=worker_settings)
        result = self.create(goal="hang")
        ticket = self.ticket(result["ticket_id"])
        self.assertNotEqual(ticket["status"], "done")
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


if __name__ == "__main__":
    unittest.main()
