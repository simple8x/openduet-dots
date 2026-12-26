"""Worker process: the agent loop, outside the core.

This module is the entry point of a worker process.  It receives a task
specification (no credentials, no database path) and returns a result file.

    python -m orchestra.core.workerproc <spec.json> <result.json>

The worker can talk to the model only through the proxy of the core, so no
API key ever exists in this process.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional

from .models import ToolSpec
from .sandbox import WorkerSandbox
from .tools import ToolExecutor


class ProxyClient:
    def __init__(self, url: str, token: str):
        self.url = url.rstrip("/")
        self.token = token

    def _post(self, path: str, payload: Dict[str, Any]) -> Dict[str, Any]:
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            self.url + path,
            data=data,
            headers={"Content-Type": "application/json", "X-Orchestra-Token": self.token},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=300) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def complete(self, messages: List[Dict[str, Any]], tools: List[ToolSpec]) -> Dict[str, Any]:
        return self._post(
            "/complete",
            {
                "messages": messages,
                "tools": [
                    {"name": t.name, "description": t.description, "parameters": t.parameters}
                    for t in tools
                ],
            },
        )

    def search(self, kind: str, args: Dict[str, Any]) -> Dict[str, Any]:
        if kind == "search":
            return self._post("/search", {"query": args.get("query", ""), "max_results": args.get("max_results")})
        return self._post("/fetch", {"url": args.get("url", "")})


def run(spec: Dict[str, Any]) -> Dict[str, Any]:
    settings = spec.get("settings", {})
    kind = spec.get("kind", "code")
    workspace = spec["workspace"]
    sandbox = WorkerSandbox(workspace)
    git = None
    if spec.get("git_workspace"):
        from .git import LocalGitReader

        git = LocalGitReader(workspace)
    client = ProxyClient(spec["proxy_url"], spec["proxy_token"])
    executor = ToolExecutor(
        settings,
        kind,
        sandbox,
        git,
        search=client.search,
        ticket_id=spec.get("ticket_id", ""),
        goal=spec.get("goal", ""),
    )
    messages = spec.get("messages") or [
        {"role": "system", "content": spec.get("system_prompt", "")},
        {"role": "user", "content": spec.get("task_prompt", "")},
    ]
    specs = executor.specs()
    max_turns = int(settings.get("worker", {}).get("max_turns", 24))
    summary = ""
    status = "done"
    for turn in range(max_turns):
        result = client.complete(messages, specs)
        messages.append(
            {
                "role": "assistant",
                "content": result.get("text", ""),
                "tool_calls": [
                    {"id": c["id"], "name": c["name"], "arguments": c.get("arguments", {})}
                    for c in result.get("tool_calls", [])
                ],
            }
        )
        if not result.get("tool_calls"):
            summary = result.get("text", "")
            break
        for call in result.get("tool_calls", []):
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
        summary = summary or "agent exceeded the turn limit"
    return {
        "status": status,
        "summary": summary,
        "messages": messages,
        "failed_commands": executor.failed_commands,
        "tool_log": executor.tool_log,
        "allowed_tools": executor.allowed_names(),
    }


def main(argv: List[str]) -> int:
    if len(argv) < 3:
        print("usage: workerproc <spec.json> <result.json>", file=sys.stderr)
        return 2
    with open(argv[1], "r", encoding="utf-8") as fh:
        spec = json.load(fh)
    result = run(spec)
    with open(argv[2], "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
