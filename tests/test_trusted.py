"""Control-plane oracle regressions. Actual sandbox, no remote effects."""
import json
import os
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

    def test_descendant_cannot_outlive_case(self):
        self.configure(["/usr/bin/python3", "-I", "-S", "-c",
                        "import os,time; pid=os.fork();\nif pid==0:\n os.setsid(); time.sleep(0.7); open('/out/leak','w').write('alive')\nelse:\n print('done')"],
                        "done\n")
        e = self.verify(report_command())
        self.assertEqual(e["verdict"], "PASS", e)
        time.sleep(1)
        self.assertFalse(os.path.exists(os.path.join(self.run_root, "verify", "trusted-0", "port", "leak")))

    def test_untrusted_fifo_report_does_not_hang(self):
        e = self.verify('mkfifo "$ORCHESTRA_REPORT"')
        self.assertEqual(e["verdict"], "HOLD")
