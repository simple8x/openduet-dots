"""Independent variants of the defects of the last rounds.

The old probes stay as they are.  These are new probes for the same
weaknesses, written against the contract and not against the old
implementation.

    tests/test_variants.py
"""

from __future__ import annotations

import json
import os
import unittest

from orchestra.core import isolation
from orchestra.core.git import GitWorkspace
from tests.helpers import Base, remote_branches


def harness_script(command: str) -> str:
    """A harness command that also reports what it ran."""
    return (
        "__code=0\n"
        + command
        + " || __code=$?\n"
        + "__tests=1; __failed=0; __skipped=0\n"
        + 'if [ "$__code" = "77" ]; then __skipped=1; __tests=0; fi\n'
        + 'if [ "$__code" != "0" ] && [ "$__code" != "77" ]; then __failed=1; fi\n'
        + 'printf \'{"tree": "%s", "command": "%s", "index": %s, "tests": %s, '
        + '"failed": %s, "skipped": %s}\\n\' '
        + '"${ORCHESTRA_TREE:-}" "${ORCHESTRA_COMMAND:-}" "${ORCHESTRA_INDEX:-0}" '
        + '"$__tests" "$__failed" "$__skipped" '
        + '> "${ORCHESTRA_REPORT:-/out/verdict.json}"\n'
        + "exit $__code\n"
    )


class TestARefusedResultIsNotStagedAtAll(Base):
    """One bad path holds the whole result: nothing is half staged."""

    def test_a_symlink_out_of_the_tree_holds_the_whole_result(self):
        self.add_repo()
        self.harness("true")
        outside = os.path.join(self.tmp, "outside.txt")
        with open(outside, "w", encoding="utf-8") as fh:
            fh.write("SECRET-OUTSIDE")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "run_command",
                            "arguments": {
                                "command": "ln -s " + outside + " link.txt && echo hi > new.py"
                            },
                        }
                    ]
                },
                {"text": "I made a link and a file."},
            ]
        )
        result = self.create(goal="make a link")
        ticket_id = result["ticket_id"]
        ticket = self.ticket(ticket_id)
        self.assertEqual(ticket["status"], "failed")
        self.assertIn("symlink", (ticket["error"] or "").lower())
        repo = self.system.repos.get("demo")
        git = self.system.repos.workspace(repo, ticket_id)
        workspace = git.workspace_dir(ticket_id)
        # Neither the secret nor the file of the refused result is there.
        for name in ("link.txt", "new.py"):
            self.assertFalse(os.path.exists(os.path.join(workspace, name)))
        for root, dirs, files in os.walk(workspace):
            if ".git" in dirs:
                dirs.remove(".git")
            for name in files:
                with open(os.path.join(root, name), "rb") as fh:
                    self.assertNotIn(b"SECRET-OUTSIDE", fh.read())
        # Nothing was committed and nothing was pushed.
        self.assertEqual(ticket["candidate_sha"], "")
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


class TestStrictAlsoFailsClosed(Base):
    """The strict mode is not a special case: it fails closed too."""

    def test_strict_refuses_to_run_without_the_kernel(self):
        original = isolation.kernel_sandbox_available
        isolation.kernel_sandbox_available = lambda: False
        try:
            runner = isolation.SandboxRunner(
                self.system.settings(), os.path.join(self.tmp, "bundle")
            )
            runner.mode = "strict"
            with self.assertRaises(isolation.IsolationError):
                runner.run(
                    phase="probe",
                    workspace=self.tmp,
                    command=["/bin/sh", "-lc", "true"],
                    out_dir=os.path.join(self.tmp, "out"),
                    timeout=30,
                )
        finally:
            isolation.kernel_sandbox_available = original


class TestTheHarnessCannotPrepareTheNextCommand(Base):
    """The source is read only for every command, not only for the first."""

    def test_a_command_cannot_prepare_the_next_one(self):
        self.add_repo()
        settings = self.system.settings()
        verification = dict(settings.get("verification", {}))
        verification["commands"] = [
            harness_script("echo prepared > code.py"),
            harness_script("grep -q prepared code.py"),
        ]
        self.system.set_settings(verification=verification)
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "write_file",
                            "arguments": {"path": "code.py", "content": "print('original')\n"},
                        }
                    ]
                },
                {"text": "Changed the code."},
            ]
        )
        result = self.create(goal="change the code")
        ticket = self.ticket(result["ticket_id"])
        self.assertNotEqual((ticket.get("verdict") or "").upper(), "PASS")
        self.assertNotEqual(ticket["status"], "done")


class TestAWorkerKilledByASignal(Base):
    """The exit code of the worker is checked, a signal too."""

    def test_a_worker_that_was_killed_is_refused(self):
        from orchestra.core.isolation import RunResult

        self.add_repo()
        self.harness("true")
        self.use_model([{"text": "I did the work."}])
        original_run = self.system.runner.run

        def fake_run(*args, **kwargs):
            if not str(kwargs.get("phase", "")).startswith("agent-"):
                return original_run(*args, **kwargs)
            out = RunResult()
            out.exit_code = -9
            out.signal = 9
            out.stdout = "killed"
            return out

        self.system.runner.run = fake_run
        try:
            result = self.create(goal="do the work")
        finally:
            self.system.runner.run = original_run
        ticket = self.ticket(result["ticket_id"])
        self.assertEqual(ticket["status"], "failed")
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


class TestACancelDuringThePullRequest(Base):
    """A cancel while an effect runs is a request, never a cancellation."""

    def test_the_task_is_not_cancelled_while_the_effect_runs(self):
        # A provider with a review interface: the pull request is a real
        # effect of this task.
        self.add_repo(provider="github")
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
        ticket_id = result["ticket_id"]
        approval = self.approvals()[0]
        cancel_results = []
        original_pr = GitWorkspace.open_pull_request

        def pr_and_cancel(self_git, tid, branch, title, body):
            cancel_results.append(self.system.cancel_task(tid, "stop it"))
            return {"ok": False, "error": "the provider refused the pull request", "not_applied_proof": "not_dispatched"}

        GitWorkspace.open_pull_request = pr_and_cancel
        try:
            self.system.approvals.decide(approval["id"], True, note="ok")
        finally:
            GitWorkspace.open_pull_request = original_pr

        ticket = self.ticket(ticket_id)
        self.assertEqual(cancel_results, [False])
        self.assertNotEqual(ticket["status"], "cancelled")
        # The push is on the remote and the pull request is not: partial.
        self.assertEqual(ticket["status"], "partial")
        receipt = json.loads(ticket["effect_receipt"] or "{}")
        self.assertTrue(receipt["push"]["verified"])
        self.assertFalse(receipt["pull_request"]["ok"])


if __name__ == "__main__":
    unittest.main()