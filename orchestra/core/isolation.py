"""Kernel sandbox launcher.

One run means one process tree in its own namespaces:

    user namespace     a separate uid, only the ids the run needs
    mount namespace    only the workspace, the bundle and the broker socket
    network namespace  no interface at all: the network is denied by default
    pid namespace      killing the sandbox kills every descendant

The launcher never falls back to a local run in strict mode: when the kernel
sandbox is not available the run fails, it does not degrade silently.
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import tempfile
import time
from typing import Any, Dict, List, Optional

from .sandbox import sanitized_env

BUNDLE_MODULES = ("tool_types.py", "sandbox.py", "tools.py", "gitread.py", "worker_main.py", "__init__.py")

# Where each file of the bundle comes from.  The worker runtime only: no
# database code, no provider code, no credentials.
BUNDLE_SOURCES = {
    "tool_types.py": ("core", "tool_types.py"),
    "sandbox.py": ("core", "sandbox.py"),
    "tools.py": ("core", "tools.py"),
    "gitread.py": ("core", "gitread.py"),
    "worker_main.py": ("workerpkg", "worker_main.py"),
    "__init__.py": ("workerpkg", "__init__.py"),
}

SYSTEM_BINDS = (
    ("/usr", "/usr", "ro"),
    ("/bin", "/bin", "ro"),
    ("/sbin", "/sbin", "ro"),
    ("/lib", "/lib", "ro"),
    ("/lib64", "/lib64", "ro"),
    ("/etc/ld.so.cache", "/etc/ld.so.cache", "ro"),
    ("/etc/localtime", "/etc/localtime", "ro"),
    ("/etc/passwd", "/etc/passwd", "ro"),
    ("/etc/group", "/etc/group", "ro"),
    ("/etc/nsswitch.conf", "/etc/nsswitch.conf", "ro"),
)


class IsolationError(RuntimeError):
    pass


class RunResult:
    def __init__(self) -> None:
        self.exit_code: Optional[int] = None
        self.signal: Optional[int] = None
        self.timed_out = False
        self.killed = False
        self.stdout = ""
        self.output_complete = True
        self.stderr = ""
        self.sandboxed = False
        self.duration_s = 0.0
        # where the worker was allowed to write, on the host
        self.out_dir = ""

    @property
    def ok(self) -> bool:
        return self.exit_code == 0 and not self.timed_out and not self.killed

    def to_json(self) -> Dict[str, Any]:
        return {
            "exit_code": self.exit_code,
            "signal": self.signal,
            "timed_out": self.timed_out,
            "killed": self.killed,
            "sandboxed": self.sandboxed,
            "duration_s": self.duration_s,
            "stderr": self.stderr[-4000:],
        }


def kernel_sandbox_available() -> bool:
    """Can we create user, mount, network and pid namespaces here?"""
    if not shutil.which("unshare"):
        return False
    try:
        proc = subprocess.run(
            [
                "unshare",
                "--user",
                "--map-root-user",
                "--mount",
                "--net",
                "--pid",
                "--fork",
                "true",
            ],
            capture_output=True,
            timeout=20,
        )
    except Exception:
        return False
    return proc.returncode == 0


class SandboxRunner:
    def __init__(self, settings: Dict[str, Any], bundle_dir: str = "", worker_uid: int = 1000):
        self.settings = settings
        self.isolation = settings.get("isolation", {}) or {}
        self.mode = str(os.environ.get("ORCHESTRA_ISOLATION") or self.isolation.get("mode", "auto")).lower()
        self.bundle_dir = bundle_dir
        self.worker_uid = int(self.isolation.get("worker_uid", worker_uid))

    def will_sandbox(self) -> bool:
        """Will the next run use the kernel sandbox?

        Only the explicit development mode 'local' runs without it."""
        return self.mode != "local"

    def local_allowed(self) -> bool:
        """Running without the kernel sandbox is a development only mode.

        It needs an environment variable on purpose: a setting in the
        database alone must never be enough to take the boundary away on
        a production machine.
        """
        return os.environ.get("ORCHESTRA_ALLOW_UNSANDBOXED", "") == "1"

    def _chown_to_worker(self, path: str) -> None:
        """Give a directory to the uid the worker runs as.

        With a real uid range mapping the worker is not root inside the
        namespace, so a directory that belongs to root is not writable for
        it: the harness could never write its report and every run would
        end in a hold.  The directory is only an output area, so nothing is
        lost by giving it away.
        """
        if os.geteuid() != 0:
            return
        uid_value = self.outer_uid()
        for root, dirs, files in os.walk(path):
            for name in dirs + files:
                try:
                    os.chown(os.path.join(root, name), uid_value, uid_value)
                except OSError:
                    pass
        try:
            os.chown(path, uid_value, uid_value)
        except OSError:
            pass

    def socket_path(self, real_path: str) -> str:
        """Where the worker finds the broker socket."""
        return "/run/broker.sock" if self.will_sandbox() else real_path

    def out_prefix(self, out_dir: str) -> str:
        """Where the worker finds the spec and writes the result."""
        return "/out/" if self.will_sandbox() else out_dir + "/"

    def outer_uid(self) -> int:
        """The uid on the host that owns the files inside the sandbox."""
        if self.range_mapping():
            return int(self.isolation.get("worker_uid", 1000))
        return os.geteuid()

    def range_mapping(self) -> bool:
        """Can we map a uid range?  It needs the uidmap helper."""
        if not shutil.which("newuidmap") or not shutil.which("newgidmap"):
            return False
        if os.geteuid() != 0:
            return False
        return True

    # -------------------------------------------------------------- bundle
    def build_bundle(self) -> str:
        """Copy the worker runtime into a directory that is mounted read only.

        The bundle contains no core code: no database access, no provider
        code, no credentials.  The worker talks to the broker instead."""
        import hashlib

        package_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        sources = {}
        for name in sorted(BUNDLE_MODULES):
            folder, filename = BUNDLE_SOURCES[name]
            sources[name] = os.path.join(package_root, folder, filename)
        digest = hashlib.sha256()
        for name in sorted(BUNDLE_MODULES):
            with open(sources[name], "rb") as fh:
                digest.update(fh.read())
        # A runner without a bundle directory must not write into the
        # working directory of the core.
        base = self.bundle_dir or os.path.join(tempfile.gettempdir(), "orchestra-bundle")
        target = os.path.join(base, digest.hexdigest()[:16])
        package = os.path.join(target, "orchestra_worker")
        if not os.path.isdir(package):
            os.makedirs(package, exist_ok=True)
            for name in sorted(BUNDLE_MODULES):
                shutil.copy2(sources[name], os.path.join(package, name))
        return target

    # --------------------------------------------------------------- runs
    def run(
        self,
        phase: str,
        workspace: str,
        command: List[str],
        out_dir: str,
        socket_path: str = "",
        env_extra: Optional[Dict[str, str]] = None,
        timeout: int = 900,
        extra_binds: Optional[List[Dict[str, Any]]] = None,
        cwd: str = "",
        workspace_mode: str = "rw",
        oracle_case: bool = False,
    ) -> RunResult:
        """Run one command in the sandbox.  The whole process tree is killed
        when the timeout expires."""
        result = RunResult()
        available = kernel_sandbox_available()
        if self.mode == "local":
            if not self.local_allowed():
                raise IsolationError(
                    "running without the kernel sandbox needs ORCHESTRA_ALLOW_UNSANDBOXED=1"
                )
            use_sandbox = False
        else:
            if not available:
                # Fail closed.  There is no local fallback: when the kernel
                # cannot give us the namespaces, the run does not happen.
                raise IsolationError(
                    "the kernel sandbox is not available and the isolation mode is " + self.mode
                )
            use_sandbox = True

        run_dir = os.path.join(out_dir, phase)
        os.makedirs(run_dir, exist_ok=True)
        root_dir = os.path.join(run_dir, "root")
        os.makedirs(root_dir, exist_ok=True)
        # The output area of the worker is a directory of its own.  The
        # control plane of the task - the log of the run, the report of a
        # harness, the plan of the worker - stays outside of it, so the
        # worker can never write into it.
        port_dir = os.path.join(run_dir, "port")
        shutil.rmtree(port_dir, ignore_errors=True)
        os.makedirs(port_dir, exist_ok=True)
        self._chown_to_worker(port_dir)
        log_path = os.path.join(run_dir, "run.log")
        stdout_path = os.path.join(run_dir, "stdout.log")

        binds: List[Dict[str, Any]] = []
        for src, dst, mode in SYSTEM_BINDS:
            if not os.path.exists(src):
                continue
            binds.append({"src": src, "dst": dst, "mode": mode, "dir": os.path.isdir(src)})
        # The workspace can be mounted read only: the harness that tests a
        # candidate must not be able to change the candidate.
        binds.append({"src": workspace, "dst": "/work", "mode": workspace_mode, "dir": True})
        binds.append({"src": port_dir, "dst": "/out", "mode": "rw", "dir": True})
        # The scratch of the run lives outside of the workspace: the
        # workspace is the tree and nothing else.
        scratch = os.path.join(run_dir, "scratch")
        os.makedirs(scratch, exist_ok=True)
        try:
            os.chown(scratch, self.outer_uid(), self.outer_uid())
        except OSError:
            pass
        binds.append({"src": scratch, "dst": "/tmp", "mode": "rw", "dir": True})
        binds.append({"src": self.build_bundle(), "dst": "/worker", "mode": "ro", "dir": True})
        for extra in extra_binds or []:
            binds.append(extra)
        if socket_path:
            binds.append({"src": socket_path, "dst": "/run/broker.sock", "mode": "rw", "dir": False})

        devices = [
            {"src": "/dev/null", "dst": "/dev/null"},
            {"src": "/dev/zero", "dst": "/dev/zero"},
            {"src": "/dev/urandom", "dst": "/dev/urandom"},
            {"src": "/dev/random", "dst": "/dev/random"},
        ]

        env = {
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
            "HOME": "/tmp",
            "TMPDIR": "/tmp",
            "PYTHONPATH": "/worker",
            "PYTHONDONTWRITEBYTECODE": "1",
        }
        for key, value in (env_extra or {}).items():
            env[key] = value

        # Without the uidmap helper only the calling user can be mapped,
        # so the worker runs as uid 0 inside the namespace (still confined by
        # the mount, network and pid namespaces and by dropped capabilities).
        if use_sandbox and not self.range_mapping():
            self.worker_uid = 0

        if not use_sandbox:
            # No namespaces: the paths of the sandbox do not exist, so the
            # real paths are used.  This is the mode the legacy switch uses.
            command = [str(arg).replace("/out/", out_dir + "/") for arg in command]
            # The environment points at the sandbox paths as well.
            for key, value in list(env.items()):
                env[key] = str(value).replace("/out/", out_dir + "/")
            env["PYTHONPATH"] = self.build_bundle()
            env["HOME"] = workspace
            env["TMPDIR"] = workspace
            if workspace_mode == "ro":
                # Without namespaces a read only mount cannot be enforced.
                # The run refuses instead of pretending.
                raise IsolationError(
                    "a read only workspace needs the kernel sandbox"
                )

        plan = {
            "root": root_dir,
            "binds": binds,
            "devices": devices,
            "proc": not oracle_case,
            "output_limit": 1048576 if oracle_case else None,
            "workdir": cwd or "/work",
            "exec": command,
            "env": env,
            "uid": self.worker_uid if use_sandbox else 0,
            "gid": self.worker_uid if use_sandbox else 0,
            "drop_capabilities": True,
            "chroot": use_sandbox,
            "pythonpath": "/worker",
        }
        plan_path = os.path.join(run_dir, "plan.json")
        with open(plan_path, "w", encoding="utf-8") as fh:
            json.dump(plan, fh)

        init_path = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "core", "sandbox_init.py"
        )
        if use_sandbox:
            cmd = ["unshare", "--user"]
            if self.range_mapping():
                # A real uid range: the worker gets its own uid inside the
                # namespace.  Needs the uidmap helper.
                cmd += ["--map-users=0,0,65536", "--map-groups=0,0,65536"]
                self.worker_uid = int(self.isolation.get("worker_uid", 1000))
            else:
                # Only the calling user can be mapped without the helper.
                # The worker then runs as uid 0 inside the namespace, which
                # is still confined by the mount, network and pid namespaces
                # and by the dropped capabilities.
                cmd += ["--map-root-user"]
                self.worker_uid = 0
            cmd += [
                "--mount",
                "--net",
                "--pid",
                "--fork",
                "--kill-child=SIGKILL",
            ]
        else:
            cmd = []
        cmd += [sys.executable, init_path, plan_path]

        parent_env = sanitized_env(home=workspace)
        started = time.time()
        with open(log_path, "wb") as log, open(stdout_path, "wb") as output:
            proc = subprocess.Popen(
                cmd,
                cwd=workspace,
                env=parent_env,
                stdin=subprocess.DEVNULL,
                stdout=output if oracle_case else log,
                stderr=log if oracle_case else subprocess.STDOUT,
                close_fds=True,
                start_new_session=True,
            )
        result.sandboxed = use_sandbox
        result.out_dir = port_dir if use_sandbox else out_dir
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            result.timed_out = True
            self._kill_tree(proc, result)
        finally:
            result.duration_s = time.time() - started
            if proc.poll() is None:
                self._kill_tree(proc, result)
            result.exit_code = proc.poll()
            if proc.returncode is not None and proc.returncode < 0:
                result.signal = -proc.returncode
        try:
            if oracle_case:
                with open(stdout_path, "rb") as fh:
                    raw = fh.read(1048577)
                result.output_complete = len(raw) < 1048576
                result.stdout = raw.decode("utf-8", "strict")
                with open(log_path, "rb") as fh:
                    result.stderr = fh.read(4000).decode("utf-8", "replace")
            else:
                with open(log_path, "r", encoding="utf-8", errors="replace") as fh:
                    result.stdout = fh.read()[-8000:]
                    result.stderr = result.stdout[-4000:]
        except (OSError, UnicodeError):
            result.output_complete = False
        return result

    def _kill_tree(self, proc: subprocess.Popen, result: "RunResult | None" = None) -> None:
        """Kill the whole process tree, not only the direct child."""
        if result is not None:
            result.killed = True
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except (OSError, ProcessLookupError):
            pass
        try:
            proc.kill()
        except OSError:
            pass
        try:
            proc.wait(timeout=10)
        except Exception:
            pass


import sys  # noqa: E402  (used by run())
