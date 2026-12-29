"""B24 diagnostics carry no effect authority; privilege setup must fail closed."""
import ctypes
import os
import unittest
from unittest.mock import MagicMock, patch
from orchestra.core.environment import diagnose
from orchestra.core import sandbox_init


class TestEnvironmentRole(unittest.TestCase):
    def test_non_linux_fails_without_probe(self):
        with patch("orchestra.core.environment.platform.system", return_value="Windows"), \
             patch("orchestra.core.environment.kernel_sandbox_available") as probe:
            report = diagnose()
        self.assertEqual(report, {"schema":"aios.environment.role.v1", "component":"orchestra",
                    "profile":"unsupported", "status":"FAIL", "checks":{"linux":"FAIL", "kernel_sandbox":"UNKNOWN",
                    "privilege_drop":"UNKNOWN","readonly_oracle":"UNKNOWN"}, "authority":"NONE"})
        probe.assert_not_called()

    def test_development_never_passes(self):
        with patch("orchestra.core.environment.platform.system", return_value="Linux"), \
             patch.dict(os.environ, {"ORCHESTRA_ISOLATION":"local"}):
            report = diagnose()
        self.assertEqual((report["profile"],report["status"],report["authority"]),
                         ("development","FAIL","NONE"))

    def test_unknown_outer_caps_is_unknown_not_pass(self):
        with patch("orchestra.core.environment.platform.system", return_value="Linux"), \
             patch.dict(os.environ, {"ORCHESTRA_ISOLATION":"strict"}), \
             patch("orchestra.core.environment._outer_zero_caps", return_value=None):
            report = diagnose()
        self.assertEqual((report["profile"],report["status"],report["authority"]),
                         ("unsupported","UNKNOWN","NONE"))

    def test_kernel_failure_does_not_launch(self):
        with patch("orchestra.core.environment.platform.system", return_value="Linux"), \
             patch.dict(os.environ, {"ORCHESTRA_ISOLATION":"strict"}), \
             patch("orchestra.core.environment.os.geteuid", return_value=1000), \
             patch("orchestra.core.environment._outer_zero_caps", return_value=True), \
             patch("orchestra.core.environment.kernel_sandbox_available", return_value=False), \
             patch("orchestra.core.environment.SandboxRunner") as runner:
            report = diagnose()
        self.assertEqual(report["status"], "FAIL")
        self.assertEqual(report["checks"]["readonly_oracle"], "UNKNOWN")
        runner.assert_not_called()

    def test_lab_never_qualifies(self):
        with patch("orchestra.core.environment.platform.system", return_value="Linux"), \
             patch.dict(os.environ, {"ORCHESTRA_ISOLATION":"strict"}), \
             patch("orchestra.core.environment.os.geteuid", return_value=0), \
             patch("orchestra.core.environment._outer_zero_caps", return_value=False), \
             patch("orchestra.core.environment.kernel_sandbox_available", return_value=False):
            report = diagnose()
        self.assertEqual((report["profile"],report["status"],report["authority"]),
                         ("lab","UNKNOWN","NONE"))


class TestPrivilegeBoundary(unittest.TestCase):
    def test_failed_bounding_drop_raises(self):
        libc = MagicMock()
        libc.prctl.side_effect = [1, -1]
        with patch.object(sandbox_init, "_libc", return_value=libc), \
             self.assertRaisesRegex(RuntimeError, "cannot drop"):
            sandbox_init.drop_capabilities()

    def test_failed_no_new_privs_raises(self):
        libc = MagicMock()
        libc.prctl.side_effect = [0, -1, -1]
        with patch.object(sandbox_init, "_libc", return_value=libc), \
             patch.object(ctypes, "get_errno", return_value=22), \
             self.assertRaisesRegex(RuntimeError, "no_new_privs"):
            sandbox_init.drop_capabilities()

    def test_failed_capset_even_eperm_raises(self):
        libc = MagicMock()
        libc.capset.return_value = -1
        with patch.object(sandbox_init, "_libc", return_value=libc), \
             patch.object(ctypes, "get_errno", return_value=1), \
             self.assertRaisesRegex(RuntimeError, "could not be cleared"):
            sandbox_init.clear_capabilities()

    def test_failed_capget_raises(self):
        libc = MagicMock()
        libc.capset.return_value = 0
        libc.capget.return_value = -1
        with patch.object(sandbox_init, "_libc", return_value=libc), \
             self.assertRaisesRegex(RuntimeError, "could not be verified"):
            sandbox_init.clear_capabilities()
