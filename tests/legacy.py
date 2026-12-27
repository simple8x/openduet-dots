"""The behaviour before the execution boundary was fixed.

This module is TEST ONLY.  The production core has no bypass at all: the
old flow lives here and the test helpers install it when
ORCHESTRA_LEGACY=1 is set.  That is how the regression tests prove that
they really catch the old behaviour (red before the fix, green after it)
without leaving a switch in the code that runs in production.
"""

from __future__ import annotations

import os
from typing import Any, Dict

from orchestra.core import state as st
from orchestra.core.worker import WorkerRuntime, _commit_message

_ORIGINAL = WorkerRuntime._stage_verify_dispatch


def _legacy_stage_verify_dispatch(
    self: Any,
    ticket: Dict[str, Any],
    worker_id: str,
    result: Dict[str, Any],
    git: Any,
    branch: str,
    base_sha: str,
    agent_workspace: str,
    repo: Dict[str, Any],
) -> Dict[str, Any]:
    """The old flow: no harness verification, no approval, push by branch
    name."""
    summary = result.get("summary", "")
    copied = self._copy_back(git, ticket["id"], agent_workspace)
    if not copied.get("ok"):
        return {"ok": False, "error": copied.get("error", "the result was refused")}
    tree_sha = copied["tree_sha"]
    commit = git.commit_tree(ticket["id"], tree_sha, base_sha, _commit_message(summary))
    candidate_sha = commit.get("sha", "")
    git.point_branch(ticket["id"], branch, candidate_sha)
    git.push(ticket["id"], branch)
    self.report_result(worker_id, summary, [{"path": candidate_sha, "kind": "commit"}])
    return {"ok": True, "status": st.DONE, "summary": summary}


def enable() -> None:
    """Install the old behaviour."""
    os.environ["ORCHESTRA_ALLOW_UNSANDBOXED"] = "1"
    WorkerRuntime._stage_verify_dispatch = _legacy_stage_verify_dispatch


def disable() -> None:
    """Put the fixed behaviour back."""
    WorkerRuntime._stage_verify_dispatch = _ORIGINAL
    os.environ.pop("ORCHESTRA_ALLOW_UNSANDBOXED", None)
