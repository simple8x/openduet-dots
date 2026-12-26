"""Worker tool surface and executor.

The tool set depends on the kind of task:

    code      read, write, edit, delete, search, run commands, git read
    research  read, search, web search and fetch, write a report file only
    ops       read, search, run commands (no file writes)

A research task therefore cannot edit files and cannot run shell commands.

Every failing command is recorded.  The core refuses to commit, push or open
a pull request for a task whose verification failed.
"""

from __future__ import annotations

import fnmatch
import os
import re
from typing import Any, Callable, Dict, List, Optional

try:
    from .tool_types import ToolSpec
    from .sandbox import WorkerSandbox
except ImportError:  # the worker bundle runs without the core package
    from tool_types import ToolSpec
    from sandbox import WorkerSandbox

CODE_TOOLS = [
    "list_dir",
    "read_file",
    "write_file",
    "edit_file",
    "delete_file",
    "search_repo",
    "run_command",
    "git_status",
    "git_diff",
    "write_report",
]
RESEARCH_TOOLS = [
    "list_dir",
    "read_file",
    "search_repo",
    "web_search",
    "web_fetch",
    "write_report",
]
OPS_TOOLS = [
    "list_dir",
    "read_file",
    "search_repo",
    "run_command",
    "write_report",
]

TOOL_SPECS: List[ToolSpec] = [
    ToolSpec(
        name="list_dir",
        description="List the files and directories of the workspace.",
        parameters={"properties": {"path": {"type": "string"}}, "required": []},
    ),
    ToolSpec(
        name="read_file",
        description="Read a UTF-8 text file from the workspace.",
        parameters={
            "properties": {"path": {"type": "string"}, "max_chars": {"type": "integer"}},
            "required": ["path"],
        },
    ),
    ToolSpec(
        name="write_file",
        description="Create or overwrite a text file in the workspace.",
        parameters={
            "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
            "required": ["path", "content"],
        },
    ),
    ToolSpec(
        name="edit_file",
        description="Replace an exact string in a file. Fails when the string is not found.",
        parameters={
            "properties": {
                "path": {"type": "string"},
                "old": {"type": "string"},
                "new": {"type": "string"},
            },
            "required": ["path", "old", "new"],
        },
    ),
    ToolSpec(
        name="delete_file",
        description="Delete a file or directory inside the workspace.",
        parameters={"properties": {"path": {"type": "string"}}, "required": ["path"]},
    ),
    ToolSpec(
        name="search_repo",
        description="Search the workspace for a regular expression or literal string.",
        parameters={
            "properties": {
                "pattern": {"type": "string"},
                "glob": {"type": "string"},
                "max_results": {"type": "integer"},
            },
            "required": ["pattern"],
        },
    ),
    ToolSpec(
        name="run_command",
        description="Run a shell command in the workspace. Use for tests, builds and linters.",
        parameters={
            "properties": {"command": {"type": "string"}, "timeout": {"type": "integer"}},
            "required": ["command"],
        },
    ),
    ToolSpec(
        name="git_status",
        description="Show the git status of the workspace.",
        parameters={"properties": {}, "required": []},
    ),
    ToolSpec(
        name="git_diff",
        description="Show the current diff of the workspace.",
        parameters={"properties": {"max_chars": {"type": "integer"}}, "required": []},
    ),
    ToolSpec(
        name="web_search",
        description="Search the web. Returns titles, urls and snippets.",
        parameters={
            "properties": {"query": {"type": "string"}, "max_results": {"type": "integer"}},
            "required": ["query"],
        },
    ),
    ToolSpec(
        name="web_fetch",
        description="Fetch a URL and return its readable text.",
        parameters={"properties": {"url": {"type": "string"}}, "required": ["url"]},
    ),
    ToolSpec(
        name="write_report",
        description="Write a report file into the reports directory of the workspace.",
        parameters={
            "properties": {"name": {"type": "string"}, "content": {"type": "string"}},
            "required": ["name", "content"],
        },
    ),
]

TEXT_SUFFIXES = (
    ".py", ".js", ".ts", ".tsx", ".jsx", ".go", ".rs", ".java", ".kt", ".c", ".h",
    ".cpp", ".hpp", ".rb", ".php", ".sh", ".md", ".txt", ".json", ".yaml", ".yml",
    ".toml", ".ini", ".cfg", ".html", ".css", ".scss", ".sql", ".vue", ".svelte",
)

TOOLS_BY_KIND = {
    "code": CODE_TOOLS,
    "research": RESEARCH_TOOLS,
    "ops": OPS_TOOLS,
}


class ToolExecutor:
    """Executes the agent tool calls inside the ticket workspace.

    It receives only what it needs: settings, the ticket kind, a sandbox and
    (optionally) a git reader and a search backend.  It never gets the engine,
    the database or any credential.
    """

    def __init__(
        self,
        settings: Dict[str, Any],
        kind: str,
        sandbox: WorkerSandbox,
        git: Any = None,
        search: Optional[Callable[[str, Dict[str, Any]], Dict[str, Any]]] = None,
        ticket_id: str = "",
        goal: str = "",
    ):
        self.settings = settings
        self.kind = kind if kind in TOOLS_BY_KIND else "code"
        self.sandbox = sandbox
        self.git = git
        self.search = search
        self.ticket_id = ticket_id
        self.goal = goal
        self.worker_settings = settings.get("worker", {})
        self.failed_commands: List[Dict[str, Any]] = []
        self.tool_log: List[Dict[str, Any]] = []

    # ------------------------------------------------------------- the list
    def specs(self) -> List[ToolSpec]:
        allowed = set(TOOLS_BY_KIND[self.kind])
        if self.git is None:
            allowed -= {"git_status", "git_diff"}
        if self.search is None:
            allowed -= {"web_search", "web_fetch"}
        return [spec for spec in TOOL_SPECS if spec.name in allowed]

    def allowed_names(self) -> List[str]:
        return [spec.name for spec in self.specs()]

    # ------------------------------------------------------------- dispatch
    def execute(self, name: str, arguments: Dict[str, Any]) -> Dict[str, Any]:
        arguments = arguments or {}
        if name not in self.allowed_names():
            result = {
                "ok": False,
                "output": "",
                "error": "tool not available for a " + self.kind + " task: " + name,
            }
            self.tool_log.append({"tool": name, "ok": False, "error": result["error"]})
            return result
        handler = getattr(self, "_tool_" + name, None)
        if handler is None:
            return {"ok": False, "output": "", "error": "unknown tool: " + name}
        try:
            result = handler(arguments)
        except Exception as exc:
            result = {"ok": False, "output": "", "error": str(exc)[:500]}
        if not isinstance(result, dict):
            result = {"ok": True, "output": str(result)}
        result.setdefault("ok", True)
        result.setdefault("output", "")
        result.setdefault("error", "")
        self.tool_log.append(
            {"tool": name, "ok": bool(result.get("ok")), "error": result.get("error", "")[:200]}
        )
        return result

    # --------------------------------------------------------------- tools
    def _tool_list_dir(self, args: Dict[str, Any]) -> Dict[str, Any]:
        entries = self.sandbox.list_dir(args.get("path", "."))
        return {"ok": True, "output": "\n".join(f"{e['type']:4} {e['name']}" for e in entries)}

    def _tool_read_file(self, args: Dict[str, Any]) -> Dict[str, Any]:
        max_chars = int(args.get("max_chars", 40000))
        text = self.sandbox.read_text(args["path"])
        return {"ok": True, "output": text[:max_chars]}

    def _tool_write_file(self, args: Dict[str, Any]) -> Dict[str, Any]:
        path = self.sandbox.write_text(args["path"], args.get("content", ""))
        return {"ok": True, "output": "wrote " + path}

    def _tool_edit_file(self, args: Dict[str, Any]) -> Dict[str, Any]:
        path = self.sandbox.resolve(args["path"])
        with open(path, "r", encoding="utf-8") as fh:
            text = fh.read()
        old = args.get("old", "")
        if old not in text:
            return {"ok": False, "output": "", "error": "text to replace not found in " + args["path"]}
        count = text.count(old)
        text = text.replace(old, args.get("new", ""))
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
        return {"ok": True, "output": f"replaced {count} occurrence(s) in {args['path']}"}

    def _tool_delete_file(self, args: Dict[str, Any]) -> Dict[str, Any]:
        path = self.sandbox.delete(args["path"])
        return {"ok": True, "output": "deleted " + path}

    def _tool_search_repo(self, args: Dict[str, Any]) -> Dict[str, Any]:
        pattern = args.get("pattern", "")
        glob = args.get("glob", "*")
        limit = int(args.get("max_results", 80))
        hits: List[str] = []
        regex = None
        try:
            regex = re.compile(pattern)
        except re.error:
            regex = None
        for root, dirs, files in os.walk(self.sandbox.root):
            dirs[:] = [d for d in dirs if d not in (".git", "node_modules", "__pycache__", ".venv")]
            for name in files:
                if not fnmatch.fnmatch(name, glob):
                    continue
                if not (name.endswith(TEXT_SUFFIXES) or name in ("Dockerfile", "Makefile")):
                    continue
                full = os.path.join(root, name)
                try:
                    with open(full, "r", encoding="utf-8", errors="replace") as fh:
                        for number, line in enumerate(fh, 1):
                            found = (regex.search(line) if regex else pattern in line)
                            if found:
                                rel = os.path.relpath(full, self.sandbox.root)
                                hits.append(f"{rel}:{number}: {line.strip()[:240]}")
                                if len(hits) >= limit:
                                    return {"ok": True, "output": "\n".join(hits)}
                except Exception:
                    continue
        if not hits:
            return {"ok": True, "output": "no match"}
        return {"ok": True, "output": "\n".join(hits)}

    def _tool_run_command(self, args: Dict[str, Any]) -> Dict[str, Any]:
        timeout = int(args.get("timeout") or self.worker_settings.get("command_timeout_s", 120))
        max_chars = int(self.worker_settings.get("max_output_chars", 12000))
        result = self.sandbox.run_command(args["command"], timeout=timeout, max_chars=max_chars)
        combined = result.get("output", "")
        if result.get("error"):
            combined += ("\n[stderr] " + result["error"])
        result["output"] = combined
        if not result.get("ok"):
            # A failing command is recorded: verification failure blocks the
            # automatic commit, push and pull request.
            self.failed_commands.append(
                {
                    "command": args.get("command", "")[:400],
                    "exit_code": result.get("exit_code"),
                    "error": (result.get("error") or "")[:400],
                }
            )
        return result

    def _tool_git_status(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if self.git is None:
            return {"ok": False, "output": "", "error": "no git workspace"}
        status = self.git.status()
        return {"ok": bool(status.get("ok")), "output": str(status)}

    def _tool_git_diff(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if self.git is None:
            return {"ok": False, "output": "", "error": "no git workspace"}
        text = self.git.diff(int(args.get("max_chars", 12000)))
        return {"ok": True, "output": text}

    def _tool_web_search(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if self.search is None:
            return {"ok": False, "output": "", "error": "no search backend"}
        result = self.search("search", args)
        if not result.get("ok"):
            return {"ok": False, "output": "", "error": result.get("error", "search failed")}
        results = result.get("results", [])
        if not results:
            return {"ok": True, "output": "no results (no search provider key configured?)"}
        lines = []
        for item in results:
            lines.append(f"- {item.get('title','')}\n  {item.get('url','')}\n  {item.get('snippet','')}")
        return {"ok": True, "output": "\n".join(lines)}

    def _tool_web_fetch(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if self.search is None:
            return {"ok": False, "output": "", "error": "no fetch backend"}
        result = self.search("fetch", args)
        if not result.get("ok"):
            return {"ok": False, "output": "", "error": result.get("error", "fetch failed")}
        return {"ok": True, "output": result.get("title", "") + "\n" + result.get("text", "")[:20000]}

    def _tool_write_report(self, args: Dict[str, Any]) -> Dict[str, Any]:
        folder = self.settings.get("research", {}).get("output_dir", "research")
        name = args.get("name", "report.md")
        if not name.endswith(".md"):
            name = name + ".md"
        path = self.sandbox.write_text(os.path.join(folder, name), args.get("content", ""))
        return {"ok": True, "output": "report written to " + path}

class ToolSurfaceError(RuntimeError):
    pass


class RouterTools:
    """The complete tool surface of a router session.

    There is no execution method here on purpose: the router cannot read
    files, run commands or do the work itself.  That is enforced by the
    structure of the class, not by a prompt.
    """

    surface = ["route_task", "reply_to_human", "read_space", "write_space"]

    def __init__(self, system: Any):
        self._system = system

    def route_task(self, thread_id: str, goal: str, quotes: Dict[str, str], rules: List[str]) -> str:
        return self._system.route_task(thread_id, goal, quotes, rules)

    def reply_to_human(self, thread_id: str, text: str) -> Dict[str, Any]:
        return self._system.reply_to_human(thread_id, text)

    def read_space(self, section: Optional[str] = None) -> List[Dict[str, Any]]:
        return self._system.space.read(section)

    def write_space(self, section: str, title: str, content: str) -> str:
        return self._system.space.write(section, title, content, actor="router")


class WorkerTools:
    """The complete tool surface of a worker session.

    It has no method that talks to a human: only the router can.
    """

    surface = [
        "read_file",
        "write_file",
        "run_command",
        "report_result",
        "subscribe_thread",
        "request_approval",
    ]

    def __init__(self, worker_id: str, system: Any):
        self.worker_id = worker_id
        self._system = system

    def read_file(self, path: str) -> str:
        return self._system.sandbox(worker_id=self.worker_id).read_text(path)

    def write_file(self, name: str, content: str) -> str:
        return self._system.sandbox(worker_id=self.worker_id).write_text(name, content)

    def run_command(self, command: str, timeout: int = 5) -> Dict[str, Any]:
        return self._system.sandbox(worker_id=self.worker_id).run_command(command, timeout)

    def report_result(self, summary: str, artifacts: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
        return self._system.report_result(self.worker_id, summary, artifacts or [])

    def subscribe_thread(self, thread_id: str) -> Dict[str, Any]:
        return self._system.subscribe_thread(self.worker_id, thread_id)

    def request_approval(self, action: str, reason: str, risk: str = "medium") -> Dict[str, Any]:
        return self._system.request_approval(self.worker_id, action, reason, risk)

