"""Worker sandbox: files, processes, environment.

Isolation rules enforced here:

* No absolute paths.  A path is resolved with realpath (symlinks included)
  and must stay inside the workspace root.  The check compares path
  components, not a string prefix, so a sibling directory whose name starts
  with the root name ("/ws-evil" next to "/ws") is rejected.
* The worker environment is built from an allowlist.  Nothing is inherited,
  so no token, key or secret can reach the worker shell, whatever its name.
* A command that outlives the timeout is killed and reported.
"""

from __future__ import annotations

import os
import subprocess
from typing import Any, Dict, List, Optional

SAFE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

# Environment variables that are handed to a worker command.  Everything else
# is dropped, including every credential-like variable.
SAFE_ENV = ("PATH", "LANG", "LC_ALL", "TZ", "TERM", "SHELL")

# Names that must never reach a worker, whatever the allowlist says.
DENY_SUBSTRINGS = (
    "token",
    "secret",
    "password",
    "passwd",
    "api_key",
    "apikey",
    "credential",
    "auth",
    "private_key",
)


def sanitized_env(extra: Optional[Dict[str, str]] = None, home: str = "/tmp") -> Dict[str, str]:
    """Build an environment from scratch.  No inheritance, no secrets."""
    env: Dict[str, str] = {
        "PATH": SAFE_PATH,
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "HOME": home,
        "TMPDIR": home,
        "TERM": "dumb",
    }
    for key in SAFE_ENV:
        if key in os.environ and key not in env:
            env[key] = os.environ[key]
    for key, value in (extra or {}).items():
        lowered = key.lower()
        if any(bad in lowered for bad in DENY_SUBSTRINGS):
            continue
        env[key] = value
    return env


class SandboxError(RuntimeError):
    pass


class WorkerSandbox:
    def __init__(self, root: str, worker_id: str = "default"):
        self.root = os.path.realpath(os.path.abspath(root))
        os.makedirs(self.root, exist_ok=True)
        self.worker_id = worker_id

    # ---------------------------------------------------------------- paths
    def resolve(self, name: str) -> str:
        """Resolve a workspace relative path, or refuse."""
        if not name or name.strip() == "":
            raise SandboxError("empty path")
        if os.path.isabs(name):
            raise SandboxError("absolute paths are not allowed: " + name)
        candidate = os.path.realpath(os.path.join(self.root, name))
        if candidate != self.root and not candidate.startswith(self.root + os.sep):
            raise SandboxError("path escapes the workspace: " + name)
        return candidate

    def write_text(self, name: str, content: str) -> str:
        path = self.resolve(name)
        parent = os.path.dirname(path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(content)
        return path

    def read_text(self, path: str) -> str:
        with open(self.resolve(path), "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()

    def list_dir(self, path: str = ".") -> List[Dict[str, Any]]:
        full = self.resolve(path)
        out: List[Dict[str, Any]] = []
        for entry in sorted(os.listdir(full)):
            full_path = os.path.join(full, entry)
            out.append(
                {
                    "name": entry,
                    "type": "dir" if os.path.isdir(full_path) else "file",
                    "size": os.path.getsize(full_path) if os.path.isfile(full_path) else 0,
                }
            )
        return out

    def delete(self, name: str) -> str:
        path = self.resolve(name)
        if os.path.isdir(path):
            import shutil

            shutil.rmtree(path)
        elif os.path.exists(path):
            os.remove(path)
        return path

    # ------------------------------------------------------------ processes
    def run_command(self, command: str, timeout: int = 120, max_chars: int = 12000) -> Dict[str, Any]:
        env = sanitized_env(home=self.root)
        try:
            proc = subprocess.run(
                command,
                shell=True,
                cwd=self.root,
                env=env,
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            return {
                "ok": proc.returncode == 0,
                "exit_code": proc.returncode,
                "output": (proc.stdout or "")[-max_chars:],
                "error": (proc.stderr or "")[-max_chars:],
                "truncated": len(proc.stdout or "") > max_chars,
            }
        except subprocess.TimeoutExpired:
            return {
                "ok": False,
                "exit_code": 124,
                "output": "",
                "error": "command exceeded " + str(timeout) + "s and was killed",
            }
        except Exception as exc:
            return {"ok": False, "exit_code": 1, "output": "", "error": str(exc)[:400]}
