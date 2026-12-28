import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from orchestra.core.isolation import SandboxRunner, IsolationError

class TestDeploymentPosture(unittest.TestCase):
    def test_default_is_unprivileged_and_lab_is_explicit(self):
        root = Path(__file__).resolve().parents[1]
        text = (root/"deploy"/"docker-compose.yml").read_text()
        for expected in ('user: "10001:10001"', "privileged: false",
                         "cap_drop:", "- ALL", "no-new-privileges:true",
                         "read_only: true", "ORCHESTRA_ISOLATION: strict"):
            self.assertIn(expected,text)
        self.assertNotIn("privileged: true",text)
        lab = (root/"deploy"/"docker-compose.lab.yml").read_text()
        self.assertIn("DEDICATED DISPOSABLE VM",lab)
        self.assertIn("Not a production qualification",lab)

    def test_default_strict_cannot_fall_back_even_if_db_requests_local(self):
        with tempfile.TemporaryDirectory() as d, patch.dict(os.environ, {
                "ORCHESTRA_ISOLATION":"strict","ORCHESTRA_ALLOW_UNSANDBOXED":"1"}), \
                patch("orchestra.core.isolation.kernel_sandbox_available",return_value=False):
            r=SandboxRunner({"isolation":{"mode":"local"}},bundle_dir=d+"/bundle")
            self.assertEqual(r.mode,"strict")
            with self.assertRaises(IsolationError):
                r.run("probe",d,["/bin/true"],d+"/out",timeout=2)
