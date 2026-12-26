"""Worker runtime.  This file is mounted read only into the sandbox.

The worker has no credentials and no network.  It reaches the model, the web
search and the page fetch through the broker socket of its run, and it can
only touch the workspace of its task.

    python3 -m orchestra_worker.worker_main --spec /out/spec.json
"""

from __future__ import annotations

import json
import os
import socket
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from gitread import LocalGitReader  # noqa: E402
from sandbox import WorkerSandbox  # noqa: E402
from tools import ToolExecutor  # noqa: E402
from tool_types import ToolSpec  # noqa: E402


class BrokerClient:
    def __init__(self, path: str, token: str, timeout: int = 300):
        self.path = path
        self.token = token
        self.timeout = timeout
        self.sock = None
        self.buffer = b""

    def connect(self) -> None:
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)

    def _read_line(self) -> dict:
        while b"\n" not in self.buffer:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError("the broker closed the connection")
            self.buffer += chunk
        line, self.buffer = self.buffer.split(b"\n", 1)
        return json.loads(line.decode("utf-8"))

    def call(self, op: str, payload: dict) -> dict:
        request = {"token": self.token, "op": op, "payload": payload}
        data = (json.dumps(request, ensure_ascii=False) + "\n").encode("utf-8")
        self.sock.sendall(data)
        return self._read_line()

    # ---------------------------------------------------------------- ops
    def complete(self, messages, tools):
        result = self.call(
            "complete",
            {
                "messages": messages,
                "tools": [
                    {"name": t.name, "description": t.description, "parameters": t.parameters}
                    for t in tools
                ],
            },
        )
        if not result.get("ok"):
            raise RuntimeError(result.get("error", "the broker refused the model call"))
        return result

    def search(self, kind: str, args: dict) -> dict:
        result = self.call(kind, args)
        if not result.get("ok"):
            return {"ok": False, "output": "", "error": result.get("error", "refused")}
        if kind == "search":
            items = result.get("results", [])
            lines = []
            for item in items:
                lines.append(
                    "- " + item.get("title", "") + "\n  " + item.get("url", "") + "\n  " + item.get("snippet", "")
                )
            return {"ok": True, "output": "\n".join(lines)}
        return {
            "ok": True,
            "output": (result.get("title") or "") + "\n" + (result.get("text") or "")[:20000],
        }


def main() -> int:
    spec_path = None
    args = sys.argv[1:]
    for index, value in enumerate(args):
        if value == "--spec" and index + 1 < len(args):
            spec_path = args[index + 1]
    if not spec_path:
        print("usage: worker_main --spec <file>", file=sys.stderr)
        return 2
    with open(spec_path, "r", encoding="utf-8") as fh:
        spec = json.load(fh)

    client = BrokerClient(spec["socket"], spec["token"])
    client.connect()

    workspace = spec.get("workspace", "/work")
    settings = spec.get("settings", {})
    kind = spec.get("kind", "code")
    executor = ToolExecutor(
        settings,
        kind,
        WorkerSandbox(workspace),
        LocalGitReader(workspace) if spec.get("git_workspace") else None,
        search=client.search,
        ticket_id=spec.get("ticket_id", ""),
        goal=spec.get("goal", ""),
    )
    messages = spec.get("messages") or [
        {"role": "system", "content": spec.get("system_prompt", "")},
        {"role": "user", "content": spec.get("task_prompt", "")},
    ]
    tools = executor.specs()
    max_turns = int(settings.get("worker", {}).get("max_turns", 24))
    summary = ""
    status = "done"
    turns = 0
    for _ in range(max_turns):
        turns += 1
        try:
            turn = client.complete(messages, tools)
        except Exception as exc:
            status = "failed"
            summary = "the model call failed: " + str(exc)[:300]
            break
        messages.append(
            {
                "role": "assistant",
                "content": turn.get("text", ""),
                "tool_calls": [
                    {"id": c["id"], "name": c["name"], "arguments": c.get("arguments", {})}
                    for c in turn.get("tool_calls", [])
                ],
            }
        )
        if not turn.get("tool_calls"):
            summary = turn.get("text", "")
            break
        for call in turn.get("tool_calls", []):
            outcome = executor.execute(call["name"], call.get("arguments", {}))
            messages.append(
                {
                    "role": "tool",
                    "name": call["name"],
                    "tool_call_id": call.get("id", ""),
                    "content": (outcome.get("output", "") or "")[:8000]
                    + (("\n[error] " + outcome["error"]) if outcome.get("error") else ""),
                }
            )
    else:
        status = "failed"
        summary = summary or ("the agent exceeded the turn limit of " + str(max_turns))

    result = {
        "status": status,
        "summary": summary,
        "messages": messages,
        "turns": turns,
        "failed_commands": executor.failed_commands,
        "tool_log": executor.tool_log,
        "allowed_tools": executor.allowed_names(),
    }
    with open(spec["result"], "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False)
    return 0 if status == "done" else 1


if __name__ == "__main__":
    sys.exit(main())
