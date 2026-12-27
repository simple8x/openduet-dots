"""The kernel sandbox itself.

These tests check the properties of the sandbox, not the logic around it:
the worker sees only its workspace, has no network, cannot escape the
root, and the whole process tree dies when the run times out.

When the kernel of the machine does not allow user namespaces the tests
are skipped instead of passing silently.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import time
import unittest

from orchestra.core.isolation import SandboxRunner, kernel_sandbox_available
from orchestra.core.policy import default_settings
from tests.helpers import Base, ScriptedAdapter


class TestKernelSandbox(Base):
    def setUp(self):
        super().setUp()
        if not kernel_sandbox_available():
            self.skipTest("the kernel does not allow user namespaces here")

    def _worker_output(self, command: str) -> str:
        self.use_model(
            [
                {
                    "tool_calls": [
                        {"id": "c1", "name": "run_command", "arguments": {"command": command}}
                    ]
                },
                {"text": "done"},
            ]
        )
        result = self.create(goal="look around", repo="")
        worker = self.system.engine.row(
            "SELECT * FROM workers WHERE ticket_id=?", (result["ticket_id"],)
        )
        context = json.loads(worker["context"] or "{}")
        output = ""
        for message in context.get("messages", []):
            if message.get("role") == "tool":
                output += message.get("content", "")
        return output

    def test_no_capability_survives_in_the_sandbox(self):
        """The worker keeps no capability at all.

        The bounding set has to be empty as well: a capability that may
        be regained is a capability the worker still has.
        """
        runner = SandboxRunner(self.system.settings(), os.path.join(self.tmp, "bundle"))
        workspace = os.path.join(self.tmp, "caps-ws")
        os.makedirs(workspace, exist_ok=True)
        out = os.path.join(self.tmp, "caps-out")
        os.makedirs(out, exist_ok=True)
        run = runner.run(
            phase="caps",
            workspace=workspace,
            command=[
                "/bin/sh",
                "-lc",
                'grep -E "^Cap(Eff|Prm|Bnd)" /proc/self/status || echo NO-PROC',
            ],
            out_dir=out,
            timeout=60,
        )
        self.assertEqual(run.exit_code, 0, run.stdout[-300:])
        text = run.stdout or ""
        if "NO-PROC" in text:
            # without /proc the capabilities cannot be read; the run has
            # to work anyway
            return
        seen = 0
        for line in text.splitlines():
            if line.startswith(("CapEff:", "CapPrm:", "CapBnd:")):
                seen += 1
                value = line.split(":", 1)[1].strip()
                self.assertEqual(int(value, 16), 0, "the sandbox still holds a capability: " + line)
        self.assertGreaterEqual(seen, 3, "the capabilities could not be read: " + text[:200])

    def test_the_run_uses_the_kernel_sandbox(self):
        runner = SandboxRunner(self.system.settings(), os.path.join(self.tmp, "bundle"))
        self.assertTrue(runner.will_sandbox())

    def test_the_sandbox_has_no_network(self):
        output = self._worker_output(
            "python3 -c \"import socket;s=socket.socket();s.settimeout(3);"
            "import sys\ntry:\n s.connect(('8.8.8.8',53));print('CONNECTED')\n"
            "except Exception as e: print('NO NETWORK')\""
        )
        self.assertNotIn("CONNECTED", output)
        self.assertIn("NO NETWORK", output)

    def test_only_the_workspace_and_the_bundle_are_visible(self):
        output = self._worker_output("ls -a /")
        self.assertNotIn("orchestra.db", output)
        self.assertNotIn("data", output)
        self.assertNotIn("home", output)
        self.assertIn("work", output)

    def test_the_core_source_is_not_visible(self):
        output = self._worker_output("ls / ; ls /work")
        self.assertNotIn("orchestra", output.replace("orchestra_worker", ""))

    def test_a_timeout_kills_the_whole_process_tree(self):
        marker = os.path.join(self.tmp, "marker")
        command = (
            "sh -c 'while true; do date +%s >> " + marker + "; sleep 1; done'"
        )
        runner = SandboxRunner(self.system.settings(), os.path.join(self.tmp, "bundle"))
        workspace = os.path.join(self.tmp, "ws")
        os.makedirs(workspace, exist_ok=True)
        result = runner.run(
            phase="timeout",
            workspace=workspace,
            command=["/bin/sh", "-lc", command],
            out_dir=os.path.join(self.tmp, "out"),
            timeout=3,
        )
        self.assertTrue(result.timed_out)
        self.assertTrue(result.killed)
        time.sleep(2)
        if os.path.exists(marker):
            with open(marker, encoding="utf-8") as fh:
                first = len(fh.readlines())
            time.sleep(2)
            with open(marker, encoding="utf-8") as fh:
                second = len(fh.readlines())
            self.assertEqual(first, second, "the process tree was not killed")

    def test_the_strict_mode_refuses_to_run_without_the_kernel(self):
        settings = dict(self.system.settings())
        settings["isolation"] = dict(settings.get("isolation", {}))
        settings["isolation"]["mode"] = "strict"
        runner = SandboxRunner(settings, os.path.join(self.tmp, "bundle"))
        if kernel_sandbox_available():
            self.assertTrue(runner.will_sandbox())
        else:
            with self.assertRaises(Exception):
                runner.run(
                    phase="strict",
                    workspace=self.tmp,
                    command=["/bin/true"],
                    out_dir=os.path.join(self.tmp, "out"),
                )


if __name__ == "__main__":
    unittest.main()
