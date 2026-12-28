"""Fault injection at every checkpoint of the effect ledger.

The question is never only the state of the ticket: it is how many
times the effect really ran and what the receipt really says.

    tests/test_faults.py
"""

from __future__ import annotations

import os
import time
import unittest

from orchestra.core import effects
from orchestra.core.git import GitWorkspace
from tests.helpers import Base, remote_branches, remote_sha


class FaultBase(Base):
    def setUp(self):
        Base.setUp(self)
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
        self.ticket_id = result["ticket_id"]
        self.approval = self.approvals()[0]
        self.pushes = []

    def repo_object(self):
        return self.system.repos.get("demo")

    def git_object(self):
        return self.system.repos.workspace(self.repo_object(), self.ticket_id)

    def rows(self):
        return self.system.effects.for_ticket(self.ticket_id)

    def expire_the_lease(self):
        """The owner is gone: its lease expired and its heartbeat stopped.

        A worker that is still alive keeps its effect: the recovery only
        touches an effect whose owner does not answer any more.
        """
        past = time.time() - 600
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE effects SET lease_expires=? WHERE ticket_id=?", (past, self.ticket_id)
            )
        )
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE workers SET heartbeat_at=? WHERE ticket_id=?", (past, self.ticket_id)
            )
        )


class TestCrashBeforeThePush(FaultBase):
    """The process dies after the approval is spent."""

    def test_the_effect_stays_dispatched_and_becomes_unknown(self):
        original = GitWorkspace.push_exact

        def boom(self_git, tid, sha, branch):
            raise RuntimeError("the process died before the push")

        GitWorkspace.push_exact = boom
        try:
            self.system.approvals.decide(self.approval["id"], True, note="ok")
        finally:
            GitWorkspace.push_exact = original

        rows = self.rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["status"], effects.DISPATCHED)
        # Nothing was pushed.
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))

        # The recovery does not call it failed: nobody can say what happened.
        self.expire_the_lease()
        recovered = self.system.effects.recover()
        self.assertEqual(len(recovered), 1)
        self.assertEqual(self.rows()[0]["status"], effects.UNKNOWN)
        self.assertEqual(self.ticket(self.ticket_id)["status"], "unknown")
        # And it is never replayed by itself.
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


class TestNoAnswerFromTheRemote(FaultBase):
    """The push says it worked but the remote does not show the sha."""

    def test_the_effect_is_unknown_and_not_failed(self):
        original = GitWorkspace.push_exact

        def silent(self_git, tid, sha, branch):
            return {"ok": True}

        GitWorkspace.push_exact = silent
        try:
            self.system.approvals.decide(self.approval["id"], True, note="ok")
        finally:
            GitWorkspace.push_exact = original

        rows = self.rows()
        self.assertEqual(rows[0]["status"], effects.UNKNOWN)
        self.assertEqual(self.ticket(self.ticket_id)["status"], "unknown")
        self.assertIn("remote", rows[0]["error"])


class TestThePushIsRefused(FaultBase):
    """The push did not happen and nobody can be sure about the remote."""

    def test_the_effect_is_not_applied_and_the_task_failed(self):
        original = GitWorkspace.push_exact

        def refused(self_git, tid, sha, branch):
            return {"ok": False, "error": "the remote refused the push", "not_applied_proof": "remote_rejected"}

        GitWorkspace.push_exact = refused
        try:
            self.system.approvals.decide(self.approval["id"], True, note="ok")
        finally:
            GitWorkspace.push_exact = original

        rows = self.rows()
        self.assertEqual(rows[0]["status"], effects.NOT_APPLIED)
        self.assertEqual(self.ticket(self.ticket_id)["status"], "failed")
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


class TestCrashAfterThePush(FaultBase):
    """The push happened but the receipt was never written."""

    def test_the_reconcile_finds_the_sha_without_pushing_again(self):
        original = GitWorkspace.push_exact
        calls = []

        def push_then_die(self_git, tid, sha, branch):
            calls.append(branch)
            result = original(self_git, tid, sha, branch)
            raise RuntimeError("the process died after the push")

        GitWorkspace.push_exact = push_then_die
        try:
            self.system.approvals.decide(self.approval["id"], True, note="ok")
        finally:
            GitWorkspace.push_exact = original

        self.assertEqual(len(calls), 1)
        rows = self.rows()
        self.assertEqual(rows[0]["status"], effects.DISPATCHED)
        ticket = self.ticket(self.ticket_id)
        # The push is on the remote even though nobody recorded it.
        branch = ticket["branch_name"]
        self.assertEqual(remote_sha(self.remote, branch), ticket["candidate_sha"])

        # The recovery makes it unknown, the reconcile settles it with
        # what the remote really shows.  Nothing is pushed a second time.
        self.expire_the_lease()
        self.system.effects.recover()
        self.assertEqual(self.rows()[0]["status"], effects.UNKNOWN)
        settled = self.system.workers.reconcile_effects(self.ticket_id)
        self.assertTrue(settled.get("ok"))
        self.assertEqual(self.rows()[0]["status"], effects.CONFIRMED)
        self.assertEqual(len(calls), 1)


class TestTheEffectRunsOnce(FaultBase):
    """One approval, one push."""

    def test_the_push_is_executed_exactly_once(self):
        original = GitWorkspace.push_exact
        calls = []

        def counted(self_git, tid, sha, branch):
            calls.append((sha, branch))
            return original(self_git, tid, sha, branch)

        GitWorkspace.push_exact = counted
        try:
            self.system.approvals.decide(self.approval["id"], True, note="ok")
        finally:
            GitWorkspace.push_exact = original

        self.assertEqual(len(calls), 1)
        self.assertEqual(self.ticket(self.ticket_id)["status"], "done")
        # The receipt says what really happened.
        import json

        receipt = json.loads(self.ticket(self.ticket_id)["effect_receipt"] or "{}")
        self.assertTrue(receipt["push"]["verified"])
        self.assertEqual(receipt["push"]["remote_sha"], receipt["pushed_sha"])


if __name__ == "__main__":
    unittest.main()
