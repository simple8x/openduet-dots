"""The five defects of the third review round.

Every test here reproduces one of the defects that survived the second
round and asserts that the remediation holds.  They are written against
the public behaviour of the core, so they can be run against the commit
that still had the defect: at that commit they fail, at the fixed commit
they pass.  CI does exactly that (see .github/workflows/ci.yml).
"""

from __future__ import annotations

import json
import os
import subprocess
import unittest
import uuid

from tests.helpers import Base, remote_branches, remote_sha


def harness_script(command: str) -> str:
    """A harness command that also reports what it ran.

    The report says how many tests ran, how many failed and how many
    were skipped, and it is bound to the tree and to the command.
    """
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


class TestCopyBackDoesNotFollowSymlinks(Base):
    """A symlink must not carry a host secret into the repository."""

    def test_a_symlink_to_a_host_file_is_not_copied_into_the_repository(self):
        self.add_repo()
        self.harness("true")
        dummy = os.path.join(self.tmp, "dummy.txt")
        with open(dummy, "w", encoding="utf-8") as fh:
            fh.write("SECRET-OUTSIDE")
        # The agent creates a symlink to a path of the host.  Inside the
        # sandbox that path does not exist, but the link itself is a file
        # of the workspace and the host would dereference it.
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "run_command",
                            "arguments": {"command": "ln -s " + dummy + " leak.txt"},
                        }
                    ]
                },
                {"text": "I made a link."},
            ]
        )
        result = self.create(goal="make a link")
        ticket_id = result["ticket_id"]
        repo = self.system.repos.get("demo")
        git = self.system.repos.workspace(repo, ticket_id)
        workspace = git.workspace_dir(ticket_id)

        leaked = []
        for root, dirs, files in os.walk(workspace):
            if ".git" in dirs:
                dirs.remove(".git")
            for name in files:
                path = os.path.join(root, name)
                try:
                    with open(path, "rb") as fh:
                        if b"SECRET-OUTSIDE" in fh.read():
                            leaked.append(path)
                except OSError:
                    pass
        self.assertEqual(leaked, [], "the host secret crossed the boundary")
        # And the symlink itself was refused, not silently dereferenced.
        self.assertFalse(os.path.exists(os.path.join(workspace, "leak.txt")))


class TestIsolationFailsClosed(Base):
    """Without the kernel sandbox there is no run at all."""

    def test_auto_refuses_to_run_when_the_kernel_sandbox_is_missing(self):
        from orchestra.core import isolation

        marker = os.path.join(self.tmp, "leaked.txt")
        out_dir = os.path.join(self.tmp, "out")
        original = isolation.kernel_sandbox_available
        isolation.kernel_sandbox_available = lambda: False
        try:
            runner = isolation.SandboxRunner(
                self.system.settings(), os.path.join(self.tmp, "bundle")
            )
            with self.assertRaises(isolation.IsolationError):
                runner.run(
                    phase="probe",
                    workspace=self.tmp,
                    command=["/bin/sh", "-lc", "echo leaked > " + marker],
                    out_dir=out_dir,
                    timeout=30,
                )
        finally:
            isolation.kernel_sandbox_available = original
        self.assertFalse(os.path.exists(marker), "the command ran without isolation")


class TestSnapshotIsImmutable(Base):
    """One harness command may not change what the next one tests."""

    def test_a_command_cannot_make_the_next_one_pass(self):
        self.add_repo()
        settings = self.system.settings()
        verification = dict(settings.get("verification", {}))
        verification["commands"] = [
            harness_script("echo fixed > code.py"),       # rewrites the source
            harness_script("grep -q fixed code.py"),      # would pass on the rewritten source
        ]
        self.system.set_settings(verification=verification)
        # The harness must be able to write in its own copy, otherwise the
        # test would prove nothing about the immutability.
        isolation = dict(settings.get("isolation", {}))
        isolation["worker_uid"] = os.geteuid()
        self.system.set_settings(isolation=isolation)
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
                {"text": "I changed the code."},
            ]
        )
        result = self.create(goal="change the code")
        ticket = self.ticket(result["ticket_id"])
        verdict = (ticket.get("verdict") or "").upper()
        self.assertNotEqual(
            verdict, "PASS", "a command changed the tree the next command tested"
        )
        self.assertNotEqual(ticket["status"], "done")
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))
        self.assertEqual(self.approvals(), [])


class TestWorkerExitCodeIsChecked(Base):
    """A result file is not a proof: the process must exit with 0."""

    def test_a_worker_that_exits_with_an_error_is_refused(self):
        from orchestra.core.isolation import RunResult

        self.add_repo()
        self.harness("true")
        self.use_model([{"text": "I did the work."}])

        original_run = self.system.runner.run

        def fake_run(*args, **kwargs):
            phase = str(kwargs.get("phase", ""))
            if not phase.startswith("agent-"):
                # Only the agent phase is faked: the harness runs for real.
                return original_run(*args, **kwargs)
            # The worker writes a result that claims success, but the
            # process itself dies with an error code.
            out_dir = kwargs.get("out_dir") or ""
            for name in os.listdir(out_dir):
                if name.endswith(".spec.json"):
                    with open(os.path.join(out_dir, name), "r", encoding="utf-8") as fh:
                        spec = json.load(fh)
                    result = spec.get("result", "")
                    host_path = os.path.join(out_dir, os.path.basename(result))
                    with open(host_path, "w", encoding="utf-8") as fh:
                        json.dump({"status": "done", "summary": "pretend", "messages": []}, fh)
            out = RunResult()
            out.exit_code = 7
            out.stdout = "boom"
            return out

        self.system.runner.run = fake_run
        try:
            result = self.create(goal="do the work")
        finally:
            self.system.runner.run = original_run
        ticket = self.ticket(result["ticket_id"])
        self.assertEqual(ticket["status"], "failed")
        self.assertIn("exited with code 7", (ticket["error"] or ""))
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


class TestCancelDuringDispatch(Base):
    """A task whose effect is running is not 'cancelled'."""

    def test_a_cancel_during_the_dispatch_does_not_fake_a_cancelled_ticket(self):
        from orchestra.core.git import GitWorkspace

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
        ticket_id = result["ticket_id"]
        self.assertEqual(self.ticket(ticket_id)["status"], "awaiting_approval")
        approval = self.approvals()[0]

        cancel_results = []
        original_push = GitWorkspace.push_exact

        def push_and_cancel(self_git, tid, sha, branch):
            # The cancel arrives while the push is on its way.
            cancel_results.append(self.system.cancel_task(tid, "stop it"))
            return original_push(self_git, tid, sha, branch)

        GitWorkspace.push_exact = push_and_cancel
        try:
            self.system.approvals.decide(approval["id"], True, note="ok")
        finally:
            GitWorkspace.push_exact = original_push

        ticket = self.ticket(ticket_id)
        self.assertEqual(cancel_results, [False], "the cancel was not refused")
        self.assertNotEqual(
            ticket["status"], "cancelled", "a task with a running effect was called cancelled"
        )
        self.assertTrue(ticket["effect_receipt"], "the effect has no receipt")
        self.assertEqual(ticket["status"], "done")
        self.assertEqual(remote_sha(self.remote, ticket["branch_name"]), ticket["candidate_sha"])

    def test_a_refused_dispatch_does_not_stay_dispatching(self):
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
        ticket_id = result["ticket_id"]
        repo = self.system.repos.get("demo")
        git = self.system.repos.workspace(repo, ticket_id)
        workspace = git.workspace_dir(ticket_id)
        # Somebody commits something else behind our back: the branch head
        # is not the candidate any more.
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
        ticket = self.ticket(ticket_id)
        self.assertNotEqual(
            ticket["status"], "dispatching", "a refused dispatch stays in dispatching forever"
        )
        self.assertEqual(ticket["status"], "failed")
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


if __name__ == "__main__":
    unittest.main()
