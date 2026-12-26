"""Broker: the only door from a worker to the outside world.

A worker runs inside a kernel sandbox with no network.  It talks to the
broker over a unix socket that is mounted into its namespace.  The broker
lives in the core process and holds the credentials.

Per run the broker issues a capability:

    token       a secret the worker must present
    capabilities  which operations are allowed (model, search, fetch)
    budget      max model calls, max tool calls, max tokens, deadline
    expires     when the capability dies

The capability is revoked when the run ends.  When the budget is used up,
the broker refuses further calls and says so.
"""

from __future__ import annotations

import json
import os
import socket
import threading
import time
from typing import Any, Dict, List, Optional

from .store import Engine, dumps, loads, now, uid

MAX_MESSAGE = 4 * 1024 * 1024


class Capability:
    def __init__(
        self,
        run_id: str,
        token: str,
        capabilities: Dict[str, bool],
        budget: Dict[str, Any],
        socket_path: str,
    ):
        self.run_id = run_id
        self.token = token
        self.capabilities = dict(capabilities)
        self.budget = dict(budget)
        self.socket_path = socket_path
        self.model_calls = 0
        self.tool_calls = 0
        self.tokens = 0
        self.deadline = now() + float(budget.get("deadline_s", 900))
        self.revoked = False

    def expired(self) -> bool:
        return self.revoked or now() > self.deadline

    def summary(self) -> Dict[str, Any]:
        return {
            "run_id": self.run_id,
            "capabilities": self.capabilities,
            "budget": self.budget,
            "model_calls": self.model_calls,
            "tool_calls": self.tool_calls,
            "tokens": self.tokens,
            "expired": self.expired(),
        }


class Broker:
    def __init__(self, engine: Engine, model: Any, researcher: Any):
        self.engine = engine
        self.model = model
        self.researcher = researcher
        self.capabilities: Dict[str, Capability] = {}
        self.lock = threading.Lock()

    # ------------------------------------------------------------- lifecycle
    def open_run(
        self,
        run_id: str,
        root: str,
        capabilities: Optional[Dict[str, bool]] = None,
        budget: Optional[Dict[str, Any]] = None,
    ) -> Capability:
        """Create the socket and the capability for one run."""
        os.makedirs(root, mode=0o755, exist_ok=True)
        socket_path = os.path.join(root, "broker.sock")
        if os.path.exists(socket_path):
            os.remove(socket_path)
        import secrets

        capability = Capability(
            run_id=run_id,
            token=secrets.token_urlsafe(32),
            capabilities=capabilities or {"model": True, "search": True, "fetch": True},
            budget=budget or {},
            socket_path=socket_path,
        )
        with self.lock:
            self.capabilities[run_id] = capability
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(socket_path)
        os.chmod(socket_path, 0o666)
        server.listen(8)
        thread = threading.Thread(target=self._serve, args=(server, capability), daemon=True)
        thread.start()
        capability.server = server  # type: ignore[attr-defined]
        return capability

    def close_run(self, run_id: str) -> None:
        """Revoke the capability and tear the socket down."""
        with self.lock:
            capability = self.capabilities.pop(run_id, None)
        if capability is None:
            return
        capability.revoked = True
        server = getattr(capability, "server", None)
        if server is not None:
            try:
                server.close()
            except OSError:
                pass
        try:
            os.remove(capability.socket_path)
        except OSError:
            pass

    # ---------------------------------------------------------------- server
    def _serve(self, server: socket.socket, capability: Capability) -> None:
        while True:
            try:
                client, _ = server.accept()
            except OSError:
                return
            threading.Thread(target=self._handle, args=(client, capability), daemon=True).start()

    def _handle(self, client: socket.socket, capability: Capability) -> None:
        try:
            client.settimeout(120)
            buffer = b""
            while True:
                chunk = client.recv(65536)
                if not chunk:
                    break
                buffer += chunk
                while b"\n" in buffer:
                    line, buffer = buffer.split(b"\n", 1)
                    if not line.strip():
                        continue
                    try:
                        request = json.loads(line.decode("utf-8"))
                    except Exception:
                        response = {"ok": False, "error": "bad request"}
                    else:
                        response = self.handle(capability, request)
                    client.sendall((json.dumps(response, ensure_ascii=False) + "\n").encode("utf-8"))
        except Exception:
            pass
        finally:
            try:
                client.close()
            except OSError:
                pass

    # -------------------------------------------------------------- dispatch
    def handle(self, capability: Capability, request: Dict[str, Any]) -> Dict[str, Any]:
        if capability.expired():
            return {"ok": False, "error": "the capability of this run is expired or revoked"}
        if request.get("token") != capability.token:
            return {"ok": False, "error": "invalid capability token"}
        op = request.get("op", "")
        if op == "complete":
            return self._complete(capability, request)
        if op == "search":
            return self._search(capability, request)
        if op == "fetch":
            return self._fetch(capability, request)
        return {"ok": False, "error": "unknown operation: " + str(op)}

    def _complete(self, capability: Capability, request: Dict[str, Any]) -> Dict[str, Any]:
        if not capability.capabilities.get("model", True):
            return {"ok": False, "error": "this run may not call the model"}
        budget = capability.budget
        max_calls = int(budget.get("max_model_calls", 200))
        if capability.model_calls >= max_calls:
            return {"ok": False, "error": "budget exhausted: too many model calls"}
        max_tokens = int(budget.get("max_tokens", 500000))
        if capability.tokens >= max_tokens:
            return {"ok": False, "error": "budget exhausted: token budget reached"}
        from .models import ToolSpec

        tools = []
        for raw in request.get("tools", []):
            try:
                tools.append(ToolSpec(**raw))
            except Exception:
                continue
        try:
            turn = self.model.complete(request.get("messages", []), tools)
        except Exception as exc:
            return {"ok": False, "error": "model error: " + str(exc)[:300]}
        capability.model_calls += 1
        capability.tokens += int(turn.input_tokens) + int(turn.output_tokens)
        return {
            "ok": True,
            "text": turn.text,
            "tool_calls": [
                {"id": c.id, "name": c.name, "arguments": c.arguments} for c in turn.tool_calls
            ],
            "input_tokens": turn.input_tokens,
            "output_tokens": turn.output_tokens,
            "tokens_used": capability.tokens,
        }

    def _search(self, capability: Capability, request: Dict[str, Any]) -> Dict[str, Any]:
        if not capability.capabilities.get("search", True):
            return {"ok": False, "error": "this run may not search the web"}
        max_calls = int(capability.budget.get("max_search_calls", 50))
        if capability.tool_calls >= max_calls:
            return {"ok": False, "error": "budget exhausted: too many searches"}
        capability.tool_calls += 1
        try:
            results = self.researcher.search(request.get("query", ""), request.get("max_results"))
        except Exception as exc:
            return {"ok": False, "error": str(exc)[:200]}
        return {"ok": True, "results": results}

    def _fetch(self, capability: Capability, request: Dict[str, Any]) -> Dict[str, Any]:
        if not capability.capabilities.get("fetch", True):
            return {"ok": False, "error": "this run may not fetch pages"}
        max_calls = int(capability.budget.get("max_fetch_calls", 100))
        if capability.tool_calls >= max_calls:
            return {"ok": False, "error": "budget exhausted: too many fetches"}
        capability.tool_calls += 1
        url = str(request.get("url", ""))
        if not url.startswith(("http://", "https://")):
            return {"ok": False, "error": "only http(s) urls are allowed"}
        try:
            result = self.researcher.fetch(url)
        except Exception as exc:
            return {"ok": False, "error": str(exc)[:200]}
        return {"ok": bool(result.get("ok")), **result}
