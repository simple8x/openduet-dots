"""Acceptance tests of the contract B: the evidence binds the candidate.

    tests/test_verification.py
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import unittest

from orchestra.core import tree
from orchestra.core.isolation import SandboxRunner
from tests.helpers import Base, make_remote

def report_command(tests: int = 1, failed: int = 0, skipped: int = 0) -> str:
    """A harness command that reports what it ran.

    The report is bound to the tree and to the command: the core gives
    both in the environment of the harness.
    """
    return (
        "printf '{\"tree\": \"%s\", \"command\": \"%s\", \"index\": %s, "
        "\"tests\": %s, \"failed\": %s, \"skipped\": %s}\\n' "
        '"$ORCHESTRA_TREE" "$ORCHESTRA_COMMAND" "$ORCHESTRA_INDEX" '
        + str(tests) + " " + str(failed) + " " + str(skipped)
        + ' > "$ORCHESTRA_REPORT"'
    )


def report_of_another_tree() -> str:
    """A harness command that reports a tree that is not the one tested."""
    return (
        "printf '{\"tree\": \"0000000000000000000000000000000000000000\", "
        "\"command\": \"%s\", \"index\": %s, \"tests\": 1, \"failed\": 0, "
        "\"skipped\": 0}\\n' "
        '"$ORCHESTRA_COMMAND" "$ORCHESTRA_INDEX" > "$ORCHESTRA_REPORT"'
    )


class VerificationBase(Base):
    def setUp(self):
        Base.setUp(self)
        self.add_repo()
        self.repo = self.system.repos.get("demo")
        self.ticket_id = "tkt_verification"
        self.system.engine.write(
            lambda conn: conn.execute(
                "INSERT INTO tickets(id, thread_id, goal, mandate, status, kind, repo_id, "
                "created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (self.ticket_id, "thr_v", "verify", "{}", "running", "code",
                 self.repo["id"], 0, 0),
            )
        )
        self.git = self.system.repos.workspace(self.repo, self.ticket_id)
        self.git.ensure_clone(self.ticket_id)
        self.git.create_branch_with_base(self.ticket_id, "verify")
        self.tree_sha = self.git.tree_sha(self.ticket_id)
        self.run_root = os.path.join(self.system.workers.runs_root, self.ticket_id)

    def verify(self, command: str):
        settings = self.system.settings()
        verification = dict(settings.get("verification", {}))
        verification["commands"] = [command]
        self.system.set_settings(verification=verification)
        ticket = {"id": self.ticket_id, "tree_sha": self.tree_sha}
        return self.system.verifier.verify(
            ticket,
            self.git,
            self.tree_sha,
            self.git.base_sha(self.ticket_id),
            "agent/verify",
            self.run_root,
            1,
            1,
            repo_name=self.repo["name"],
        )


class TestManifestBeforeTest(unittest.TestCase):
    """The candidate is materialized from the tree and compared with it."""

    def setUp(self):
        import tempfile

        self.tmp = tempfile.mkdtemp(prefix="orchestra-ver-")
        self.repo = os.path.join(self.tmp, "r")
        os.makedirs(self.repo)
        subprocess_init = ["git", "-C", self.repo, "init", "-q", "-b", "main"]
        import subprocess

        subprocess.run(subprocess_init, capture_output=True)
        with open(os.path.join(self.repo, "a.txt"), "w", encoding="utf-8") as fh:
            fh.write("a\n")
        subprocess.run(["git", "-C", self.repo, "add", "-A"], capture_output=True)
        subprocess.run(
            ["git", "-C", self.repo, "-c", "user.email=t@t", "-c", "user.name=t",
             "commit", "-qm", "a"],
            capture_output=True,
        )
        self.tree_sha = subprocess.run(
            ["git", "-C", self.repo, "rev-parse", "HEAD^{tree}"],
            capture_output=True, text=True,
        ).stdout.strip()

    def test_the_manifest_of_the_candidate_is_the_manifest_of_the_tree(self):
        dest = os.path.join(self.tmp, "cand")
        manifest = tree.materialize(self.repo, self.tree_sha, dest)
        scanned = tree.scan(self.repo, dest)
        self.assertEqual(tree.diff(manifest, scanned), {"added": [], "removed": [], "changed": []})


class TestAcceptance(VerificationBase):
    """A pass needs the report of a real test run."""

    def test_a_report_with_tests_that_passed_is_a_pass(self):
        evidence = self.verify(report_command())
        self.assertEqual(evidence["verdict"], "PASS")
        self.assertTrue(evidence["source_read_only"])
        self.assertEqual(evidence["report"]["tests"], 1)

    def test_exit_zero_without_a_report_holds(self):
        evidence = self.verify("true")
        self.assertEqual(evidence["verdict"], "HOLD")
        self.assertIn("report", evidence["detail"])

    def test_zero_tests_is_not_a_pass(self):
        evidence = self.verify(report_command(tests=0))
        self.assertEqual(evidence["verdict"], "HOLD")

    def test_a_skipped_test_is_not_a_pass(self):
        evidence = self.verify(report_command(tests=1, skipped=1))
        self.assertEqual(evidence["verdict"], "SKIP")

    def test_a_failing_test_is_a_fail(self):
        evidence = self.verify(report_command(tests=1, failed=1))
        self.assertEqual(evidence["verdict"], "FAIL")

    def test_a_report_of_another_tree_holds(self):
        evidence = self.verify(report_of_another_tree())
        self.assertEqual(evidence["verdict"], "HOLD")

    def test_a_failing_command_is_a_fail(self):
        evidence = self.verify("exit 3")
        self.assertEqual(evidence["verdict"], "FAIL")


class TestTheSourceIsReadOnly(VerificationBase):
    """The source under test cannot be written, at the kernel level."""

    def test_the_harness_cannot_write_into_the_source(self):
        settings = self.system.settings()
        verification = dict(settings.get("verification", {}))
        verification["commands"] = ["echo tampered > README.md"]
        self.system.set_settings(verification=verification)
        ticket = {"id": self.ticket_id, "tree_sha": self.tree_sha}
        evidence = self.system.verifier.verify(
            ticket,
            self.git,
            self.tree_sha,
            self.git.base_sha(self.ticket_id),
            "agent/verify",
            self.run_root,
            1,
            1,
            repo_name=self.repo["name"],
        )
        self.assertNotEqual(evidence["verdict"], "PASS")
        # The tree of the candidate is untouched.
        candidate = os.path.join(
            os.path.dirname(os.path.dirname(self.run_root)), "candidates", self.ticket_id
        )
        manifest = tree.read_manifest(self.git.workspace_dir(self.ticket_id), self.tree_sha)
        scanned = tree.scan(self.git.workspace_dir(self.ticket_id), candidate)
        self.assertEqual(tree.diff(manifest, scanned), {"added": [], "removed": [], "changed": []})


class TestCommitExactTree(VerificationBase):
    """The commit carries the tree that was tested."""

    def test_the_commit_is_created_from_the_verified_tree(self):
        evidence = self.verify(report_command())
        self.assertEqual(evidence["verdict"], "PASS")
        commit = self.git.commit_tree(
            self.ticket_id, self.tree_sha, self.git.base_sha(self.ticket_id), "candidate"
        )
        self.assertTrue(commit["ok"])
        tree_of_commit = self.git._git(
            self.git.workspace_dir(self.ticket_id), ["rev-parse", commit["sha"] + "^{tree}"]
        )["stdout"].strip()
        self.assertEqual(tree_of_commit, self.tree_sha)


class TestTheOutputArea(VerificationBase):
    """The output area belongs to the uid the worker runs as.

    With a real uid range mapping the worker is not root inside the
    namespace.  If the output area belonged to root the harness could
    never write its report, every run would end in a hold and nothing
    would ever be pushed.  The area is only an output area, so it is
    given to the worker.
    """

    def test_the_worker_can_write_in_the_output_area(self):
        runner = self.system.runner
        outer = runner.outer_uid()
        workspace = tempfile.mkdtemp(prefix="orchestra-area-ws-")
        out = tempfile.mkdtemp(prefix="orchestra-area-out-")
        os.chmod(workspace, 0o755)
        os.chmod(out, 0o755)
        try:
            run = runner.run(
                phase="probe",
                workspace=workspace,
                command=["/bin/sh", "-lc", "printf {} > /out/verdict.json"],
                out_dir=out,
                timeout=60,
            )
            self.assertEqual(run.exit_code, 0, run.stdout[-400:])
            written = os.path.join(run.out_dir, "verdict.json")
            self.assertTrue(
                os.path.exists(written),
                "the worker could not write in the output area",
            )
            if os.geteuid() == 0:
                self.assertEqual(os.stat(written).st_uid, outer)
        finally:
            shutil.rmtree(workspace, ignore_errors=True)
            shutil.rmtree(out, ignore_errors=True)

    def test_the_worker_cannot_write_the_report_of_the_control_plane(self):
        """The report of a harness belongs to the control plane.

        The output area of a run is a directory of its own.  The report
        of the verification, the log of the run and the plan of the
        worker stay outside of it, so a worker that outlives its run
        cannot rewrite the evidence of the task.
        """
        runner = self.system.runner
        control = tempfile.mkdtemp(prefix="orchestra-control-")
        verify_dir = os.path.join(control, "verify")
        os.makedirs(verify_dir, exist_ok=True)
        report = os.path.join(verify_dir, "verdict.json")
        with open(report, "w", encoding="utf-8") as fh:
            fh.write('{"tree": "ORIGINAL"}')
        workspace = tempfile.mkdtemp(prefix="orchestra-control-ws-")
        os.chmod(workspace, 0o755)
        try:
            run = runner.run(
                phase="agent",
                workspace=workspace,
                command=[
                    "/bin/sh",
                    "-lc",
                    "cp /etc/hostname /out/verify/verdict.json 2>/dev/null || true",
                ],
                out_dir=control,
                timeout=60,
            )
            self.assertEqual(run.exit_code, 0, run.stdout[-400:])
            with open(report, "r", encoding="utf-8") as fh:
                self.assertEqual(fh.read().strip(), '{"tree": "ORIGINAL"}')
        finally:
            shutil.rmtree(workspace, ignore_errors=True)
            shutil.rmtree(control, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
