"""Model-free, non-authorizing host diagnostics for Orchestra."""
from __future__ import annotations

import os
from pathlib import Path
import platform
import socket
import shutil
import tempfile
from typing import Callable

from .isolation import SandboxRunner, kernel_sandbox_available

SCHEMA = "aios.environment.role.v1"


def _outer_zero_caps() -> bool | None:
    try:
        for line in Path("/proc/self/status").read_text().splitlines():
            if line.startswith("CapEff:"):
                return int(line.split(":", 1)[1].strip(), 16) == 0
    except (OSError, ValueError):
        pass
    return None


def diagnose() -> dict:
    """Run bounded synthetic probes in disposable storage, never grant authority."""
    checks = {"kernel_sandbox": "UNKNOWN", "privilege_drop": "UNKNOWN", "readonly_oracle": "UNKNOWN"}
    def check(name: str, probe: Callable):
        try:
            value = probe()
            checks[name] = "PASS" if value is True else "FAIL" if value is False else "UNKNOWN"
        except Exception:
            checks[name] = "FAIL"
    def report(profile, status):
        return {"schema": SCHEMA, "component": "orchestra", "profile": profile,
                "status": status, "checks": dict(checks), "authority": "NONE"}

    check("linux", lambda: platform.system() == "Linux")
    if checks["linux"] != "PASS":
        return report("unsupported", "FAIL")
    mode = os.environ.get("ORCHESTRA_ISOLATION", "strict").lower()
    check("strict_mode", lambda: mode in ("auto", "strict"))
    if mode == "local":
        return report("development", "FAIL")
    if checks["strict_mode"] != "PASS":
        return report("unsupported", "FAIL")
    check("outer_unprivileged", lambda: os.geteuid() != 0)
    check("outer_zero_caps", _outer_zero_caps)
    # Root or an effectively privileged caller may have useful lab evidence,
    # but cannot qualify the native unprivileged profile.
    lab = checks["outer_unprivileged"] == "FAIL" or checks["outer_zero_caps"] == "FAIL"
    if checks["outer_zero_caps"] == "UNKNOWN":
        return report("unsupported", "UNKNOWN")
    if lab:
        return report("lab", "UNKNOWN")
    check("kernel_sandbox", kernel_sandbox_available)
    try:
        with tempfile.TemporaryDirectory(prefix="orch-env-") as td:
            root = Path(td)
            def unix():
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
                    server.settimeout(2)
                    server.bind(str(root / "broker.sock"))
                    server.listen(1)
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
                        client.settimeout(2)
                        client.connect(str(root / "broker.sock"))
                    conn, _ = server.accept()
                    conn.close()
                return True
            check("af_unix", unix)
            if checks["kernel_sandbox"] == "PASS":
                workspace = root / "work"
                workspace.mkdir()
                (workspace / "seed").write_text("synthetic\n")
                hidden = root / "private"
                hidden.write_text("host-only\n")
                runner = SandboxRunner({"isolation": {"mode": "strict"}}, bundle_dir=str(root / "bundle"))
                def readonly():
                    result = runner.run("ro", str(workspace),
                        ["/bin/sh", "-c", 'test ! -e "$1" && test ! -e /proc/1/fd && ! (printf bad > /work/seed) && cat /work/seed', "sh", str(hidden)],
                        str(root / "runs"), workspace_mode="ro", oracle_case=True, timeout=10)
                    return (result.ok and result.sandboxed and result.output_complete
                            and result.stdout == "synthetic\n"
                            and (workspace / "seed").read_text() == "synthetic\n")
                check("readonly_oracle", readonly)
                def writable():
                    result = runner.run("rw", str(workspace), ["/bin/sh", "-c",
                        "printf done > /work/writable; printf ok > /out/marker"],
                        str(root / "runs"), timeout=10)
                    return (result.ok and result.sandboxed
                            and (workspace / "writable").read_text() == "done"
                            and (Path(result.out_dir) / "marker").read_text() == "ok")
                check("runner_writable", writable)
                interpreter = shutil.which("python3", path="/usr/local/bin:/usr/bin:/bin")
                if interpreter:
                    def privileges():
                        # Direct kernel readback inside the actual sandbox;
                        # no /proc dependency nor a claim based on launcher intent.
                        code = """import ctypes
l=ctypes.CDLL('libc.so.6',use_errno=True)
class H(ctypes.Structure):
 _fields_=[('v',ctypes.c_uint32),('p',ctypes.c_int)]
class D(ctypes.Structure):
 _fields_=[('eff',ctypes.c_uint32),('prm',ctypes.c_uint32),('inh',ctypes.c_uint32)]
h=H(0x20080522,0); d=(D*2)()
assert l.capget(ctypes.byref(h),d)==0
assert not any(x.eff or x.prm or x.inh for x in d)
assert l.prctl(39,0,0,0,0)==1
for i in range(64):
 r=l.prctl(23,i,0,0,0)
 if r==-1 and ctypes.get_errno()==22: break
 assert r==0
else: raise RuntimeError('unsupported capability set')
print('privilege-drop-ok')
"""
                        result = runner.run("privileges", str(workspace),
                            [interpreter,"-I","-S","-c",code], str(root / "runs"),
                            workspace_mode="ro", oracle_case=True, timeout=10)
                        return (result.ok and result.sandboxed and result.output_complete
                                and result.stdout == "privilege-drop-ok\n")
                    check("privilege_drop", privileges)
            else:
                checks["runner_writable"] = "UNKNOWN"
    except OSError:
        checks["temporary_storage"] = "FAIL"
    if any(value == "FAIL" for value in checks.values()):
        return report("unsupported", "FAIL")
    if any(value == "UNKNOWN" for value in checks.values()):
        return report("unsupported", "UNKNOWN")
    return report("native-strict", "PASS")
