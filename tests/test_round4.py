"""The three defects of the fourth review round.

They reproduce the reported behaviour against the previous commit: the
tree of the repository loses its directories, the source under test can be
changed by the harness itself, and a failed pull request still leaves the
task done.
"""

from __future__ import annotations

import json
import os
import subprocess
import unittest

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


def seed_nested_file(remote: str, root: str) -> None:
    """Put a file in a subdirectory of the remote repository."""
    seed = os.path.join(root, "seed-nested")
    subprocess.run(["git", "clone", remote, seed], check=True, capture_output=True)
    os.makedirs(os.path.join(seed, "nested"), exist_ok=True)
    with open(os.path.join(seed, "nested", "code.txt"), "w", encoding="utf-8") as fh:
        fh.write("print('nested')\n")
    subprocess.run(["git", "-C", seed, "add", "-A"], check=True, capture_output=True)
    subprocess.run(
        ["git", "-C", seed, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "nested"],
        check=True,
        capture_output=True,
    )
    subprocess.run(["git", "-C", seed, "push", "origin", "main"], check=True, capture_output=True)


class TestTheTreeOfTheRepositorySurvives(Base):
    """A plain directory is part of the tree, not something to skip."""

    def test_a_nested_directory_survives_the_copy_in_and_out(self):
        self.add_repo()
        seed_nested_file(self.remote, self.tmp)
        self.harness("true")
        self.use_model(
            [
                {
                    "tool_calls": [
                        {
                            "id": "c1",
                            "name": "write_file",
                            "arguments": {"path": "top.py", "content": "print('top')\n"},
                        }
                    ]
                },
                {"text": "I added a file."},
            ]
        )
        result = self.create(goal="add a file")
        ticket_id = result["ticket_id"]

        # The agent must see the whole tree, directories included.
        agent_workspace = os.path.join(self.system.workers.workspaces_root, ticket_id)
        nested = os.path.join(agent_workspace, "nested", "code.txt")
        self.assertTrue(os.path.isfile(nested), "the agent did not see the nested directory")

        # And the repository must still have it after the copy back.
        repo = self.system.repos.get("demo")
        git = self.system.repos.workspace(repo, ticket_id)
        workspace = git.workspace_dir(ticket_id)
        self.assertTrue(
            os.path.isfile(os.path.join(workspace, "nested", "code.txt")),
            "the copy back deleted the nested directory of the repository",
        )


class TestTheSourceUnderTestIsReadOnly(Base):
    """The harness cannot rewrite the source it is testing."""

    def test_a_command_cannot_rewrite_the_source_and_then_pass(self):
        self.add_repo()
        settings = self.system.settings()
        verification = dict(settings.get("verification", {}))
        verification["commands"] = [
            # One single command: rewrite the source, then check it.
            harness_script("echo fixed > code.py && grep -q fixed code.py"),
        ]
        self.system.set_settings(verification=verification)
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
        self.assertNotEqual(
            (ticket.get("verdict") or "").upper(),
            "PASS",
            "the harness changed the source under test and the evidence says PASS",
        )
        self.assertFalse(any(b.startswith("agent/") for b in remote_branches(self.remote)))


class TestAFailedPullRequestIsNotDone(Base):
    """The push and the pull request are two effects, two receipts."""

    def test_a_failed_pull_request_leaves_the_task_partial(self):
        from orchestra.core.git import GitWorkspace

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
        self.assertEqual(self.ticket(ticket_id)["status"], "awaiting_approval")
        approval = self.approvals()[0]

        original_pr = GitWorkspace.open_pull_request

        def failed_pr(self_git, tid, branch, title, body):
            return {"ok": False, "error": "the provider refused the pull request", "not_applied_proof": "not_dispatched"}

        GitWorkspace.open_pull_request = failed_pr
        try:
            self.system.approvals.decide(approval["id"], True, note="ok")
        finally:
            GitWorkspace.open_pull_request = original_pr

        ticket = self.ticket(ticket_id)
        self.assertNotEqual(ticket["status"], "done", "the ticket is done although the pull request failed")
        self.assertEqual(ticket["status"], "partial")
        receipt = json.loads(ticket["effect_receipt"] or "{}")
        self.assertTrue(receipt.get("push", {}).get("verified"), "the push was not verified")
        self.assertFalse(receipt.get("pull_request", {}).get("ok"), "the pull request was not recorded")
        self.assertIn("pull request", (ticket["error"] or "").lower())
        # The push did happen: the branch is on the remote.
        self.assertTrue(any(b.startswith("agent/") for b in remote_branches(self.remote)))
        self.assertEqual(remote_sha(self.remote, ticket["branch_name"]), ticket["candidate_sha"])


if __name__ == "__main__":
    unittest.main()
