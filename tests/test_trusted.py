"""Control-plane oracle regressions. Actual sandbox, no remote effects."""
import json
import os
import shutil
import subprocess
import sys
import time
import unittest

from tests.helpers import configure_trusted_fixture
from tests.test_verification import VerificationBase, report_command

class TestTrustedOracle(VerificationBase):
    def configure(self, command, expected, timeout=30):
        return configure_trusted_fixture(self.system, self.tmp, "demo", [
            {"id": "observe", "argv": command, "expected_stdout": expected, "timeout_s": timeout}
        ])

    def test_a_forged_report_does_not_certify_a_wrong_observation(self):
        self.configure(["/bin/cat", "/work/README.md"], "different behavior\n")
        evidence = self.verify(report_command())
        self.assertEqual(evidence["verdict"], "FAIL", evidence)
        self.assertEqual(evidence["report"]["trusted"]["verdict"], "FAIL")

    def test_control_positive_actual_observation(self):
        self.configure(["/bin/cat", "/work/README.md"], "# demo\n")
        e = self.verify(report_command())
        self.assertEqual(e["verdict"], "PASS", e)
        self.assertTrue(e["report"]["trusted"]["cases"][0]["matched"])
        self.assertEqual(len(e["report"]["trusted"]["suite_sha256"]), 64)

    def test_verified_tree_is_not_the_stale_ticket_tree(self):
        # A restarted task can carry the previous tree in its ticket while
        # the verifier receives a different, newly staged tree.
        workspace = self.git.workspace_dir(self.ticket_id)
        with open(os.path.join(workspace, "other.txt"), "w", encoding="utf-8") as fh:
            fh.write("not part of the verified tree")
        stale_tree = self.git.stage_tree(self.ticket_id)
        self.assertNotEqual(stale_tree, self.tree_sha)
        cfg = self.system.settings()["verification"]
        cfg["commands"] = [report_command()]
        self.system.set_settings(verification=cfg)
        e = self.system.verifier.verify(
            {"id": self.ticket_id, "tree_sha": stale_tree},
            self.git, self.tree_sha, self.git.base_sha(self.ticket_id),
            "agent/verify", self.run_root, 1, 1, repo_name="demo",
        )
        self.assertEqual(e["verdict"], "PASS", e)
        self.assertEqual(e["tree_sha"], self.tree_sha)
        self.assertEqual(self.system.verifier.get(e["id"])["tree_sha"], self.tree_sha)
        self.assertEqual(e["reviewer_verdict"], "pending")

    def test_commit_input_labels_actual_tree_not_commit(self):
        cfg = self.system.settings()["verification"]
        cfg["commands"] = [report_command()]
        self.system.set_settings(verification=cfg)
        commit = self.git.head_sha(self.ticket_id)
        self.assertNotEqual(commit, self.tree_sha)
        e = self.system.verifier.verify(
            {"id": self.ticket_id}, self.git, commit,
            self.git.base_sha(self.ticket_id), "agent/verify", self.run_root,
            1, 1, repo_name="demo",
        )
        self.assertEqual(e["verdict"], "PASS", e)
        self.assertEqual(e["candidate_sha"], commit)
        self.assertEqual(e["tree_sha"], self.tree_sha)
        self.assertEqual(e["reviewer_verdict"], "pending")

    def test_commit_binding_rejects_wrong_tree_base_and_rebinding(self):
        e = self.verify(report_command())
        self.assertEqual(e["verdict"], "PASS")
        workspace = self.git.workspace_dir(self.ticket_id)
        base = self.git.base_sha(self.ticket_id)
        bind = self.system.verifier.bind_commit
        args = {"git": self.git, "ticket_id": self.ticket_id}

        with open(os.path.join(workspace, "changed.txt"), "w", encoding="utf-8") as fh:
            fh.write("untested")
        wrong_tree = self.git.stage_tree(self.ticket_id)
        untested = self.git.commit_tree(self.ticket_id, wrong_tree, base, "untested")["sha"]
        self.assertFalse(bind(e["id"], untested, **args))
        wrong_base = self.git.commit_tree(self.ticket_id, self.tree_sha, untested, "wrong base")["sha"]
        self.assertFalse(bind(e["id"], wrong_base, **args))
        self.assertEqual(self.system.verifier.get(e["id"])["candidate_sha"], self.tree_sha)

        correct = self.git.commit_tree(self.ticket_id, self.tree_sha, base, "correct")["sha"]
        other = self.git.commit_tree(self.ticket_id, self.tree_sha, base, "another commit")["sha"]
        self.assertTrue(bind(e["id"], correct, **args))
        self.assertTrue(bind(e["id"], correct, **args)) # idempotent only for the same exact commit
        self.assertFalse(bind(e["id"], other, **args))
        bound = self.system.verifier.get(e["id"])
        self.assertEqual(bound["candidate_sha"], correct)
        self.assertEqual(bound["tree_sha"], self.tree_sha)
        self.assertEqual(bound["reviewer_verdict"], "pending")

    def test_git_replacement_ref_cannot_substitute_verified_bytes(self):
        workspace = self.git.workspace_dir(self.ticket_id)
        with open(os.path.join(workspace, "README.md"), "w", encoding="utf-8") as fh:
            fh.write("substituted content\n")
        substitute = self.git.stage_tree(self.ticket_id)
        self.assertNotEqual(substitute, self.tree_sha)
        subprocess.run(["git", "-C", workspace, "replace", self.tree_sha, substitute], check=True)
        try:
            e = self.verify(report_command())
            self.assertEqual(e["verdict"], "PASS", e)
            self.assertEqual(e["tree_sha"], self.tree_sha)
        finally:
            subprocess.run(["git", "-C", workspace, "replace", "-d", self.tree_sha], check=True,
                           capture_output=True)

    def test_moving_ref_cannot_be_verification_identity(self):
        cfg = self.system.settings()["verification"]
        cfg["commands"] = [report_command()]
        self.system.set_settings(verification=cfg)
        e = self.system.verifier.verify(
            {"id": self.ticket_id}, self.git, "HEAD",
            self.git.base_sha(self.ticket_id), "agent/verify", self.run_root,
            1, 1, repo_name="demo",
        )
        self.assertEqual(e["verdict"], "HOLD", e)
        self.assertEqual(e["tree_sha"], "")
        self.assertFalse(e["source_read_only"])
        self.assertFalse(e["exit_codes"])

    def test_no_suite_cannot_pass_even_with_report_disabled(self):
        verification = dict(self.system.settings()["verification"])
        verification.update(trusted_suites={}, require_report=False)
        self.system.set_settings(verification=verification)
        self.assertEqual(self.verify("true")["verdict"], "HOLD")

    def test_suite_changed_after_pin_holds(self):
        path = self.configure(["/bin/cat", "/work/README.md"], "# demo\n")
        with open(path, "a") as fh:
            fh.write(" ")
        self.assertEqual(self.verify(report_command())["verdict"], "HOLD")

    def test_suite_symlink_not_allowed(self):
        path = self.configure(["/bin/cat", "/work/README.md"], "# demo\n")
        os.rename(path, path + ".real")
        os.symlink(path + ".real", path)
        self.assertEqual(self.verify(report_command())["verdict"], "HOLD")

    def test_proc_and_expectations_are_not_exposed(self):
        self.configure(["/bin/sh", "-c",
                        'test ! -e /proc/1/fd && test ! -e /trusted/expected.json && '
                        'test -z "${ORCHESTRA_RESULT_FD:-}" && cat /work/README.md'], "# demo\n")
        self.assertEqual(self.verify(report_command())["verdict"], "PASS")

    def test_stdout_report_not_a_verdict(self):
        self.configure(["/bin/echo", '{"verdict":"PASS","tests":100}'], "actual expected value\n")
        self.assertEqual(self.verify(report_command())["verdict"], "FAIL")

    def test_case_cannot_rewrite_source(self):
        self.configure(["/bin/sh", "-c", 'echo bad > /work/README.md && cat /work/README.md'], "bad\n")
        self.assertNotEqual(self.verify(report_command())["verdict"], "PASS")

    def test_case_timeout_is_not_pass(self):
        self.configure(["/bin/sleep", "5"], "", timeout=1)
        self.assertEqual(self.verify(report_command())["verdict"], "TIMEOUT")

    def test_missing_trusted_case_executable_is_not_pass(self):
        self.configure(["/usr/bin/orchestra-nonexistent-test-executable"], "")
        e = self.verify(report_command())
        self.assertEqual(e["verdict"], "FAIL", e)
        case = e["report"]["trusted"]["cases"][0]
        self.assertNotEqual(case["exit"], 0)
        with open(case["log"], encoding="utf-8") as log:
            self.assertIn("FileNotFoundError", log.read())

    def test_descendant_cannot_outlive_case(self):
        # The official python:slim image installs its interpreter below
        # /usr/local/bin, while Debian's system package uses /usr/bin.
        # Resolve only through the read-only system directories in the sandbox;
        # never use the candidate's PATH or silently skip if unavailable.
        executable = shutil.which("python3", path="/usr/local/bin:/usr/bin:/bin")
        self.assertIsNotNone(executable, "the trusted image must provide Python 3")
        print("trusted descendant fixture: python=" + executable
              + "; previous /usr/bin/python3 executable="
              + str(os.access("/usr/bin/python3", os.X_OK)), file=sys.stderr)
        self.configure([executable, "-I", "-S", "-c",
                        "import os,time\n"
                        "read_fd,write_fd=os.pipe()\n"
                        "pid=os.fork()\n"
                        "if pid==0:\n"
                        " os.close(read_fd); os.setsid()\n"
                        " with open('/out/armed','w') as f: f.write('ready')\n"
                        " os.write(write_fd,b'1'); os.close(write_fd)\n"
                        " time.sleep(0.7)\n"
                        " with open('/out/leak','w') as f: f.write('alive')\n"
                        "else:\n"
                        " os.close(write_fd)\n"
                        " assert os.read(read_fd,1)==b'1'\n"
                        " os.close(read_fd); print('done')"],
                        "done\n")
        e = self.verify(report_command())
        port = os.path.join(self.run_root, "verify", "trusted-0", "port")
        # The witness proves the descendant had detached and written to its
        # output area before PID 1 exited; absence of leak is not a permissions
        # failure, fork race, or an interpreter that never started.
        case = e["report"]["trusted"]["cases"][0]
        with open(case["log"], encoding="utf-8") as log:
            self.assertEqual(e["verdict"], "PASS", (e, log.read(4000)))
        with open(os.path.join(port, "armed"), encoding="utf-8") as armed:
            self.assertEqual(armed.read(), "ready")
        time.sleep(1)
        self.assertFalse(os.path.exists(os.path.join(port, "leak")))

    def test_untrusted_fifo_report_does_not_hang(self):
        e = self.verify('mkfifo "$ORCHESTRA_REPORT"')
        self.assertEqual(e["verdict"], "HOLD")
