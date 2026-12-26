"""Read only git access for a worker process.

No credentials, no token, sanitised environment: the worker can look at the
status and the diff of its own workspace, nothing else.
"""

from __future__ import annotations

import os
import subprocess
from typing import Any, Dict, List

try:
    from .sandbox import sanitized_env
except ImportError:  # the worker bundle runs without the core package
    from sandbox import sanitized_env


class LocalGitReader:
    def __init__(self, workspace: str):
        self.workspace = os.path.abspath(workspace)

    def _git(self, args: List[str], timeout: int = 60) -> Dict[str, Any]:
        env = sanitized_env(home=self.workspace)
        try:
            proc = subprocess.run(
                ["git"] + args,
                cwd=self.workspace,
                env=env,
                capture_output=True,
                text=True,
                timeout=timeout,
            )
        except Exception as exc:
            return {"ok": False, "stdout": "", "stderr": str(exc)[:200], "code": 1}
        return {
            "ok": proc.returncode == 0,
            "code": proc.returncode,
            "stdout": proc.stdout,
            "stderr": proc.stderr,
        }

    def status(self) -> Dict[str, Any]:
        res = self._git(["status", "--porcelain"])
        branch = self._git(["rev-parse", "--abbrev-ref", "HEAD"])
        return {
            "ok": res["ok"],
            "changed": [line[3:] for line in res["stdout"].splitlines() if line.strip()],
            "branch": branch["stdout"].strip(),
        }

    def diff(self, max_chars: int = 12000) -> str:
        res = self._git(["diff", "HEAD"])
        return (res["stdout"] or res["stderr"])[:max_chars]
