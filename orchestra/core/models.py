"""Model adapters with tool calling.

The harness is separable from the model.  A router runs on a small, cheap
model; a worker needs the strongest model for the job.  Nothing requires
both models to come from one vendor.

Internal message format (neutral, used by the agent loop):

    {"role": "system",  "content": str}
    {"role": "user",    "content": str}
    {"role": "assistant", "content": str, "tool_calls": [{"id","name","arguments"}]}
    {"role": "tool",    "content": str, "tool_call_id": id, "name": name}

Adapters:

    MockAdapter          - offline, deterministic, used by tests and the demo
    AnthropicAdapter     - Claude Messages API
    OpenAICompatAdapter  - any OpenAI-compatible endpoint (MiniMax, vLLM, ...)
"""

from __future__ import annotations

import json
import os
import re
import unicodedata
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional

ACTION_VERBS = [
    "đổi", "sửa", "thêm", "bỏ", "xoá", "xóa", "đặt", "gán", "chuyển", "làm",
    "rename", "change", "fix", "update", "add", "remove", "set", "make",
    "doi", "sua", "them", "xoa", "dat", "gan", "chuyen", "lam",
]
TARGET_MARKERS = [
    "thành", "->", "→", "thay bằng", "should be", "to ",
    "thanh", "thay bang", "luon la", "voi ",
]


def fold(text: str) -> str:
    text = (text or "").lower().replace("đ", "d")
    decomposed = unicodedata.normalize("NFD", text)
    return "".join(ch for ch in decomposed if unicodedata.category(ch) != "Mn")


def split_sentences(text: str) -> List[str]:
    parts = re.split(r"(?<=[.!?\u2026\n])\s+|\n+", text or "")
    return [p.strip() for p in parts if p and p.strip()]


def find_quote(text: str, markers: List[str]) -> str:
    for sentence in split_sentences(text):
        low = fold(sentence)
        if any(fold(m) in low for m in markers):
            return sentence
    return ""


# --------------------------------------------------------------- data types
@dataclass
class ToolSpec:
    name: str
    description: str
    parameters: Dict[str, Any] = field(default_factory=dict)

    def schema(self) -> Dict[str, Any]:
        return {
            "type": "object",
            "properties": self.parameters.get("properties", {}),
            "required": self.parameters.get("required", []),
        }


@dataclass
class ToolCall:
    id: str
    name: str
    arguments: Dict[str, Any] = field(default_factory=dict)


@dataclass
class ModelTurn:
    text: str = ""
    tool_calls: List[ToolCall] = field(default_factory=list)
    input_tokens: int = 0
    output_tokens: int = 0

    @property
    def is_final(self) -> bool:
        return not self.tool_calls


@dataclass
class AdmissionContext:
    event: Dict[str, Any]
    thread: Dict[str, Any]
    history: List[Dict[str, Any]]
    rules: List[Dict[str, Any]]
    mode: str


@dataclass
class Decision:
    action: str                      # accept | ignore | defer
    reason: str = ""
    goal: str = ""
    quotes: Dict[str, str] = field(default_factory=dict)
    rules_applied: List[str] = field(default_factory=list)
    questions: List[str] = field(default_factory=list)
    kind: str = "code"               # code | research | ops
    repo: str = ""

    def to_json(self) -> Dict[str, Any]:
        return {
            "action": self.action,
            "reason": self.reason,
            "goal": self.goal,
            "quotes": self.quotes,
            "rules_applied": self.rules_applied,
            "questions": self.questions,
            "kind": self.kind,
            "repo": self.repo,
        }


@dataclass
class ReplyContext:
    thread: Dict[str, Any]
    result: Dict[str, Any]
    word_limit: int
    questions: List[str] = field(default_factory=list)


@dataclass
class WorkContext:
    goal: str
    mandate: Dict[str, Any]
    thread: Dict[str, Any]
    history: List[Dict[str, Any]]
    sandbox: Any
    on_progress: Any


@dataclass
class WorkResult:
    status: str                      # done | failed | needs_approval
    summary: str = ""
    artifacts: List[Dict[str, Any]] = field(default_factory=list)
    risky_actions: List[Dict[str, Any]] = field(default_factory=list)
    error: str = ""


# ------------------------------------------------------------------ adapters
class ModelAdapter:
    name = "base"

    def admit(self, ctx: AdmissionContext) -> Decision:
        raise NotImplementedError

    def reply(self, ctx: ReplyContext) -> str:
        raise NotImplementedError

    def complete(self, messages: List[Dict[str, Any]], tools: List[ToolSpec]) -> ModelTurn:
        """One turn of the agent loop."""
        raise NotImplementedError

    def work(self, ctx: WorkContext) -> WorkResult:
        raise NotImplementedError


class MockAdapter(ModelAdapter):
    """Offline deterministic adapter.

    It plays a small but honest coding agent: it writes a note into the
    workspace, then reports.  The tests use it to exercise the loop, the
    tool executor and the git plumbing without any network.
    """

    name = "mock"

    def admit(self, ctx: AdmissionContext) -> Decision:
        body = ctx.event["body"]
        rules = ctx.rules
        if not ctx.event.get("author_listed"):
            rule = self._match(rules, {"author_listed": 0})
            return Decision(
                action="ignore",
                reason="Sender is not on the team list.",
                rules_applied=[rule["name"]] if rule else [],
            )
        change = find_quote(body, ACTION_VERBS)
        target = find_quote(body, TARGET_MARKERS)
        discussion = ctx.thread.get("title") or ""
        if not discussion:
            first = ctx.history[0]["body"] if ctx.history else ""
            discussion = split_sentences(first)[0] if first else ""
        if change and target:
            rule = self._match(rules, {"author_listed": 1})
            name = rule["name"] if rule else "explicit-request-from-listed-author"
            if ctx.event.get("mentions_agent") and any(
                r.get("name") == "explicit-request-from-listed-author" for r in rules
            ):
                name = "explicit-request-from-listed-author"
            kind = "research" if any(w in fold(body) for w in ("nghien cuu", "research", "so lieu", "tong hop")) else "code"
            return Decision(
                action="accept",
                reason="Specific change with a settled target from a listed author.",
                goal=change,
                quotes={
                    "discussion": discussion,
                    "specific_change": change,
                    "settled_direction": target,
                },
                rules_applied=[name],
                kind=kind,
            )
        rule = self._match(rules, {"author_listed": 1}, ignore_only=True)
        return Decision(
            action="ignore",
            reason="Preference or opinion without a settled target: no work starts.",
            rules_applied=[rule["name"]] if rule else [],
        )

    def _match(
        self,
        rules: List[Dict[str, Any]],
        cond: Dict[str, int],
        ignore_only: bool = False,
    ) -> Optional[Dict[str, Any]]:
        for rule in rules:
            if not rule.get("enabled"):
                continue
            if ignore_only and not rule.get("is_ignore"):
                continue
            table = rule.get("fast_table", {})
            if all(
                _event_matches(key, value, table.get(key))
                for key, value in cond.items()
            ):
                return rule
        return None

    def reply(self, ctx: ReplyContext) -> str:
        summary = ctx.result.get("summary") or "Done."
        words = summary.split()
        if len(words) > ctx.word_limit:
            summary = " ".join(words[: ctx.word_limit]) + " ..."
        questions = ctx.questions[:1]
        if questions:
            summary = summary + " " + questions[0]
        return summary

    def complete(self, messages: List[Dict[str, Any]], tools: List[ToolSpec]) -> ModelTurn:
        goal = ""
        for message in messages:
            if message.get("role") == "user":
                content = message.get("content", "")
                if content.startswith("Task: "):
                    goal = content[6:].split("\n")[0]
                else:
                    goal = content
                break
        already_wrote = any(
            message.get("role") == "tool" and message.get("name") == "write_file"
            for message in messages
        )
        if not already_wrote:
            names = {t.name for t in tools}
            if "write_file" in names:
                return ModelTurn(
                    text="",
                    tool_calls=[
                        ToolCall(
                            id="mock_1",
                            name="write_file",
                            arguments={
                                "path": "AGENT_NOTES.md",
                                "content": "# Agent notes\n\nGoal: " + goal + "\n",
                            },
                        )
                    ],
                )
        return ModelTurn(text="Done: " + goal)

    def work(self, ctx: WorkContext) -> WorkResult:
        goal = ctx.goal
        sandbox = ctx.sandbox
        artifacts: List[Dict[str, Any]] = []
        if ctx.on_progress:
            ctx.on_progress("reading the request")
        path = sandbox.write_text("result.txt", f"goal: {goal}\n")
        artifacts.append({"path": path, "kind": "file"})
        if ctx.on_progress:
            ctx.on_progress("writing the change")
        risky: List[Dict[str, Any]] = []
        low = fold(goal)
        if any(k in low for k in ("merge", "gui email", "send email", "delete", "xoa", "thanh toan")):
            risky.append({"action": goal, "risk": "irreversible"})
            return WorkResult(
                status="needs_approval",
                summary="Can not finish without approval.",
                artifacts=artifacts,
                risky_actions=risky,
            )
        return WorkResult(status="done", summary="Done: " + goal, artifacts=artifacts)


def _event_matches(key: str, value: Any, expected: Any) -> bool:
    if expected is None:
        return True
    if key == "mentions_agent":
        return bool(value) == bool(expected)
    return value == expected


def _http_json(url: str, headers: Dict[str, str], payload: Dict[str, Any], timeout: int = 120) -> Dict[str, Any]:
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


class AnthropicAdapter(ModelAdapter):
    name = "anthropic"

    def __init__(self, api_key: str, model: str, prompts_dir: str = ""):
        self.api_key = api_key
        self.model = model
        self.prompts_dir = prompts_dir

    def _prompt(self, name: str) -> str:
        path = os.path.join(self.prompts_dir, name)
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as fh:
                return fh.read()
        return ""

    def _call(self, system: str, user: str, max_tokens: int = 1500) -> str:
        body = {
            "model": self.model,
            "max_tokens": max_tokens,
            "system": system,
            "messages": [{"role": "user", "content": user}],
        }
        headers = {
            "x-api-key": self.api_key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        out = _http_json("https://api.anthropic.com/v1/messages", headers, body)
        parts = []
        for block in out.get("content", []):
            if block.get("type") == "text":
                parts.append(block.get("text", ""))
        return "\n".join(parts)

    # ------------------------------------------------------------- tool loop
    def complete(self, messages: List[Dict[str, Any]], tools: List[ToolSpec]) -> ModelTurn:
        system = ""
        blocks: List[Dict[str, Any]] = []
        pending_tool_results: List[Dict[str, Any]] = []
        anthropic_messages: List[Dict[str, Any]] = []
        for message in messages:
            role = message.get("role")
            if role == "system":
                system = message.get("content", "")
                continue
            if role == "assistant":
                content: List[Dict[str, Any]] = []
                if message.get("content"):
                    content.append({"type": "text", "text": message["content"]})
                for call in message.get("tool_calls", []) or []:
                    content.append(
                        {
                            "type": "tool_use",
                            "id": call["id"],
                            "name": call["name"],
                            "input": call.get("arguments", {}),
                        }
                    )
                anthropic_messages.append({"role": "assistant", "content": content or [{"type": "text", "text": ""}]})
            elif role == "tool":
                pending_tool_results.append(
                    {
                        "type": "tool_result",
                        "tool_use_id": message.get("tool_call_id", ""),
                        "content": message.get("content", "")[:8000],
                    }
                )
            else:
                if pending_tool_results:
                    anthropic_messages.append({"role": "user", "content": pending_tool_results})
                    pending_tool_results = []
                anthropic_messages.append(
                    {"role": "user", "content": [{"type": "text", "text": message.get("content", "")}]}
                )
        if pending_tool_results:
            anthropic_messages.append({"role": "user", "content": pending_tool_results})

        payload: Dict[str, Any] = {
            "model": self.model,
            "max_tokens": 8000,
            "system": system,
            "messages": anthropic_messages,
        }
        if tools:
            payload["tools"] = [
                {
                    "name": t.name,
                    "description": t.description,
                    "input_schema": t.schema(),
                }
                for t in tools
            ]
        headers = {
            "x-api-key": self.api_key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        out = _http_json("https://api.anthropic.com/v1/messages", headers, payload)
        text_parts: List[str] = []
        calls: List[ToolCall] = []
        for block in out.get("content", []):
            if block.get("type") == "text":
                text_parts.append(block.get("text", ""))
            elif block.get("type") == "tool_use":
                calls.append(
                    ToolCall(
                        id=block.get("id", ""),
                        name=block.get("name", ""),
                        arguments=block.get("input", {}) or {},
                    )
                )
        usage = out.get("usage", {}) or {}
        return ModelTurn(
            text="\n".join(text_parts),
            tool_calls=calls,
            input_tokens=int(usage.get("input_tokens", 0)),
            output_tokens=int(usage.get("output_tokens", 0)),
        )

    def admit(self, ctx: AdmissionContext) -> Decision:
        system = self._prompt("admission.md")
        user = json.dumps(
            {
                "thread": ctx.thread,
                "recent_events": ctx.history[-6:],
                "event": ctx.event,
                "rules": ctx.rules,
            },
            ensure_ascii=False,
        )
        raw = self._call(system, user)
        return _decision_from_json(raw)

    def reply(self, ctx: ReplyContext) -> str:
        system = self._prompt("reply.md")
        user = json.dumps(
            {
                "thread": ctx.thread,
                "result": ctx.result,
                "word_limit": ctx.word_limit,
                "questions": ctx.questions,
            },
            ensure_ascii=False,
        )
        return self._call(system, user, max_tokens=400).strip()

    def work(self, ctx: WorkContext) -> WorkResult:
        system = self._prompt("worker.md")
        user = json.dumps(
            {
                "goal": ctx.goal,
                "mandate": ctx.mandate,
                "thread": ctx.thread,
                "history": ctx.history[-10:],
            },
            ensure_ascii=False,
        )
        raw = self._call(system, user, max_tokens=4000)
        return WorkResult(status="done", summary=raw.strip()[:1500])


class OpenAICompatAdapter(ModelAdapter):
    """Any OpenAI compatible chat completions endpoint (MiniMax, vLLM, ...)."""

    name = "openai_compat"

    def __init__(self, api_key: str, base_url: str, model: str, prompts_dir: str = ""):
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.model = model
        self.prompts_dir = prompts_dir

    def _prompt(self, name: str) -> str:
        path = os.path.join(self.prompts_dir, name)
        if os.path.exists(path):
            with open(path, "r", encoding="utf-8") as fh:
                return fh.read()
        return ""

    def _call(self, system: str, user: str, max_tokens: int = 1500) -> str:
        body = {
            "model": self.model,
            "max_tokens": max_tokens,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
        }
        headers = {"Authorization": "Bearer " + self.api_key, "content-type": "application/json"}
        out = _http_json(self.base_url + "/chat/completions", headers, body)
        return out["choices"][0]["message"]["content"]

    def complete(self, messages: List[Dict[str, Any]], tools: List[ToolSpec]) -> ModelTurn:
        payload_messages = []
        for message in messages:
            role = message.get("role")
            if role == "system":
                payload_messages.append({"role": "system", "content": message.get("content", "")})
            elif role == "assistant":
                item: Dict[str, Any] = {"role": "assistant", "content": message.get("content", "")}
                calls = message.get("tool_calls") or []
                if calls:
                    item["tool_calls"] = [
                        {
                            "id": call["id"],
                            "type": "function",
                            "function": {
                                "name": call["name"],
                                "arguments": json.dumps(call.get("arguments", {}), ensure_ascii=False),
                            },
                        }
                        for call in calls
                    ]
                    item["content"] = message.get("content", "") or None
                payload_messages.append(item)
            elif role == "tool":
                payload_messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": message.get("tool_call_id", ""),
                        "content": message.get("content", "")[:8000],
                    }
                )
            else:
                payload_messages.append({"role": "user", "content": message.get("content", "")})

        body: Dict[str, Any] = {
            "model": self.model,
            "max_tokens": 8000,
            "messages": payload_messages,
        }
        if tools:
            body["tools"] = [
                {
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.schema(),
                    },
                }
                for t in tools
            ]
        headers = {"Authorization": "Bearer " + self.api_key, "content-type": "application/json"}
        out = _http_json(self.base_url + "/chat/completions", headers, body)
        choice = out["choices"][0]["message"]
        calls: List[ToolCall] = []
        for raw_call in choice.get("tool_calls") or []:
            function = raw_call.get("function", {})
            try:
                arguments = json.loads(function.get("arguments") or "{}")
            except json.JSONDecodeError:
                arguments = {}
            calls.append(
                ToolCall(id=raw_call.get("id", ""), name=function.get("name", ""), arguments=arguments)
            )
        usage = out.get("usage", {}) or {}
        return ModelTurn(
            text=choice.get("content") or "",
            tool_calls=calls,
            input_tokens=int(usage.get("prompt_tokens", 0)),
            output_tokens=int(usage.get("completion_tokens", 0)),
        )

    def admit(self, ctx: AdmissionContext) -> Decision:
        system = self._prompt("admission.md")
        user = json.dumps(
            {
                "thread": ctx.thread,
                "event": ctx.event,
                "rules": ctx.rules,
            },
            ensure_ascii=False,
        )
        raw = self._call(system, user)
        return _decision_from_json(raw)

    def reply(self, ctx: ReplyContext) -> str:
        system = self._prompt("reply.md")
        user = json.dumps({"thread": ctx.thread, "result": ctx.result}, ensure_ascii=False)
        return self._call(system, user, max_tokens=400).strip()

    def work(self, ctx: WorkContext) -> WorkResult:
        system = self._prompt("worker.md")
        user = json.dumps({"goal": ctx.goal, "mandate": ctx.mandate}, ensure_ascii=False)
        raw = self._call(system, user, max_tokens=4000)
        return WorkResult(status="done", summary=raw.strip()[:1500])


def _decision_from_json(raw: str) -> Decision:
    try:
        data = json.loads(raw[raw.index("{"): raw.rindex("}") + 1])
    except Exception:
        return Decision(action="defer", reason="Unparsable admission answer: " + raw[:200])
    return Decision(
        action=data.get("action", "defer"),
        reason=data.get("reason", ""),
        goal=data.get("goal", ""),
        quotes=data.get("quotes", {}) or {},
        rules_applied=data.get("rules_applied", []) or [],
        questions=data.get("questions", []) or [],
        kind=data.get("kind", "code"),
        repo=data.get("repo", ""),
    )


def build_adapter(settings: Dict[str, Any], prompts_dir: str = "") -> ModelAdapter:
    """Pick an adapter from the environment.  Falls back to the offline mock."""
    provider = os.environ.get("ORCHESTRA_PROVIDER", "").lower()
    if provider in ("anthropic", "claude"):
        key = os.environ.get("ANTHROPIC_API_KEY", "")
        if key:
            model = os.environ.get("ORCHESTRA_MODEL", "claude-sonnet-4-5")
            return AnthropicAdapter(key, model, prompts_dir)
    if provider in ("openai", "minimax", "openai_compat"):
        key = os.environ.get("OPENAI_API_KEY", "")
        if key:
            base = os.environ.get("OPENAI_BASE_URL", "https://api.minimax.io/v1")
            model = os.environ.get("ORCHESTRA_MODEL", "MiniMax-M3.1-Flash")
            return OpenAICompatAdapter(key, base, model, prompts_dir)
    if not provider:
        key = os.environ.get("ANTHROPIC_API_KEY", "")
        if key and os.environ.get("ORCHESTRA_USE_ANTHROPIC"):
            model = os.environ.get("ORCHESTRA_MODEL", "claude-sonnet-4-5")
            return AnthropicAdapter(key, model, prompts_dir)
    return MockAdapter()
