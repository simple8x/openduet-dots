"""Shared helpers for the tests: a local git remote and a scripted model."""

from __future__ import annotations

import os
import json
import hashlib
import socket
import subprocess
import tempfile
import unittest
import uuid
from typing import Any, Dict, List, Optional

from orchestra.core.models import ModelTurn, ToolCall
from orchestra.core.system import System

_AF_UNIX: Optional[bool] = None


def af_unix_available() -> bool:
    """Can this host create and use a unix socket?

    The broker between the core and the worker speaks over a unix socket.
    A host that blocks AF_UNIX cannot run the worker path at all: the
    tests that need it are skipped with that reason, not failed.
    """
    global _AF_UNIX
    if _AF_UNIX is not None:
        return _AF_UNIX
    path = os.path.join(tempfile.gettempdir(), "orchestra-probe-" + uuid.uuid4().hex[:8])
    server = None
    client = None
    try:
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(path)
        server.listen(1)
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        client.connect(path)
        _AF_UNIX = True
    except OSError:
        _AF_UNIX = False
    finally:
        for handle in (client, server):
            try:
                if handle is not None:
                    handle.close()
            except OSError:
                pass
        try:
            os.unlink(path)
        except OSError:
            pass
    return _AF_UNIX


def make_remote(root: str) -> str:
    """A local bare repository: the remote of the tests, no network."""
    remote = os.path.join(root, "remote.git")
    subprocess.run(["git", "init", "--bare", "-b", "main", remote], check=True, capture_output=True)
    seed = os.path.join(root, "seed")
    subprocess.run(["git", "clone", remote, seed], check=True, capture_output=True)
    with open(os.path.join(seed, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# demo\n")
    subprocess.run(["git", "-C", seed, "add", "-A"], check=True, capture_output=True)
    subprocess.run(
        ["git", "-C", seed, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init"],
        check=True,
        capture_output=True,
    )
    subprocess.run(["git", "-C", seed, "push", "origin", "main"], check=True, capture_output=True)
    return remote


def remote_branches(remote: str) -> List[str]:
    out = subprocess.run(
        ["git", "--git-dir", remote, "branch", "--list"], capture_output=True, text=True
    ).stdout
    return [line.strip().lstrip("* ").strip() for line in out.splitlines() if line.strip()]


def remote_sha(remote: str, branch: str) -> str:
    out = subprocess.run(
        ["git", "--git-dir", remote, "rev-parse", branch], capture_output=True, text=True
    ).stdout
    return out.strip()


class ScriptedAdapter:
    """A model whose turns are scripted, so a test can drive the agent."""

    name = "scripted"

    def __init__(self, turns: List[Dict[str, Any]]):
        self.turns = list(turns)
        self.index = 0

    def complete(self, messages, tools):
        turn = self.turns[min(self.index, len(self.turns) - 1)]
        self.index += 1
        return ModelTurn(
            text=turn.get("text", ""),
            tool_calls=[ToolCall(**c) for c in turn.get("tool_calls", [])],
        )

    def admit(self, ctx):
        from orchestra.core.models import Decision

        return Decision(action="ignore")

    def reply(self, ctx):
        return ctx.result.get("summary", "")



def harness_script(command: str) -> str:
    """A harness command that also writes the report of the test.

    The report is what makes the acceptance more than an exit code: it
    says how many tests ran, how many failed and how many were skipped,
    and it is bound to the tree and to the command that produced it.
    """
    return (
        "__code=0\n"
        + command
        + " || __code=$?\n"
        + "__tests=1; __failed=0; __skipped=0\n"
        + 'if [ "$__code" = "77" ]; then __skipped=1; __tests=0; fi\n'
        + 'if [ "$__code" != "0" ] && [ "$__code" != "77" ]; then __failed=1; fi\n'
        + 'printf \'{"tree": "%s", "command": "%s", "index": %s, "tests": %s, '
        + '"failed": %s, "skipped": %s}\\n\' '
        + '"${ORCHESTRA_TREE:-}" "${ORCHESTRA_COMMAND:-}" "${ORCHESTRA_INDEX:-0}" '
        + '"$__tests" "$__failed" "$__skipped" '
        + '> "${ORCHESTRA_REPORT:-/out/verdict.json}"\n'
        + "exit $__code\n"
    )

def configure_trusted_fixture(system, root, name="demo", cases=None):
    """A control-plane fixture owned by the test, never the candidate."""
    path = os.path.join(root, "trusted-" + name + ".json")
    cases = cases if cases is not None else [
        {"id": "seed-content", "argv": ["/bin/cat", "/work/README.md"],
         "expected_stdout": "# demo\n"},
    ]
    data = json.dumps({"cases": cases}).encode()
    with open(path, "wb") as f:
        f.write(data)
    verification = dict(system.settings().get("verification", {}))
    suites = dict(verification.get("trusted_suites") or {})
    suites[name] = {"path": path, "sha256": hashlib.sha256(data).hexdigest()}
    verification["trusted_suites"] = suites
    system.set_settings(verification=verification)
    return path

class Base(unittest.TestCase):
    """A system in a temporary directory with synchronous workers."""

    legacy = False

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orchestra-test-")
        self.system = System(data_dir=os.path.join(self.tmp, "data"))
        settings = self.system.settings()
        settings["daemon"]["async_workers"] = False
        self.legacy_on = self.legacy or os.environ.get('ORCHESTRA_LEGACY') == '1'
        if self.legacy_on:
            # The old behaviour lives in the test code, never in the core.
            from tests import legacy as legacy_behaviour

            legacy_behaviour.enable()
            settings["isolation"]["mode"] = "local"
        self.system.set_settings(
            daemon=settings["daemon"],
            isolation=settings["isolation"],
        )
        self.system.set_settings(verification=dict(settings.get("verification", {})))
        self.remote = ""
        self.repo = None

    def tearDown(self):
        if getattr(self, "legacy_on", False):
            from tests import legacy as legacy_behaviour

            legacy_behaviour.disable()
        self.system.close()

    # ------------------------------------------------------------- helpers
    def add_repo(self, name: str = "demo", provider: str = "git") -> str:
        self.remote = make_remote(self.tmp)
        self.repo = self.system.repos.add(
            name=name, url=self.remote, provider=provider, default_branch="main"
        )
        configure_trusted_fixture(self.system, self.tmp, name)
        return self.remote

    def use_model(self, turns: List[Dict[str, Any]]) -> None:
        self.system.model = ScriptedAdapter(turns)
        self.system.broker.model = self.system.model

    def harness(self, command: str) -> None:
        """One harness command that reports what it ran."""
        self.harness_many([command])

    def harness_many(self, commands: List[str]) -> None:
        settings = self.system.settings()
        verification = dict(settings.get("verification", {}))
        verification["commands"] = [harness_script(command) for command in commands]
        self.system.set_settings(verification=verification)

    def create(self, goal: str = "change something", repo: str = "demo", kind: str = "code"):
        if not af_unix_available():
            self.skipTest(
                "this host blocks AF_UNIX: the broker cannot open its unix socket, "
                "so the worker path cannot run here"
            )
        return self.system.router.create_task(
            goal=goal, kind=kind, repo=repo, source="test", thread="t-" + goal[:8]
        )

    def ticket(self, ticket_id: str) -> Dict[str, Any]:
        return self.system.engine.row("SELECT * FROM tickets WHERE id=?", (ticket_id,))

    def approvals(self):
        return self.system.approvals.pending()
