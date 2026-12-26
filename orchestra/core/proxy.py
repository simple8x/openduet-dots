"""Model and search proxy.

The worker runs in its own process with a sanitised environment.  It must
not hold an API key, a search key or a database path.  So the worker does not
call the model provider directly: it calls this proxy, which lives in the
core process and holds the credentials.

The proxy listens on 127.0.0.1 on an ephemeral port and requires a random
token on every call.  It exposes exactly three endpoints:

    POST /complete   the model turn (messages + tools)
    POST /search     web search
    POST /fetch      page fetch
"""

from __future__ import annotations

import json
import os
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

from .models import ToolSpec


class ProxyHandler(BaseHTTPRequestHandler):
    server_version = "OrchestraProxy/1.0"
    proxy: Any = None
    token: str = ""

    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _send(self, code: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> Dict[str, Any]:
        length = int(self.headers.get("Content-Length") or 0)
        if not length:
            return {}
        try:
            return json.loads(self.rfile.read(length).decode("utf-8", "replace"))
        except Exception:
            return {}

    def _authorised(self) -> bool:
        supplied = self.headers.get("X-Orchestra-Token") or ""
        return secrets.compare_digest(supplied, self.token)

    def do_POST(self) -> None:
        if not self._authorised():
            return self._send(401, {"error": "unauthorised"})
        path = urlparse(self.path).path.rstrip("/")
        body = self._body()
        try:
            if path == "/complete":
                tools = [ToolSpec(**t) if isinstance(t, dict) else t for t in body.get("tools", [])]
                turn = self.proxy.model.complete(body.get("messages", []), tools)
                return self._send(
                    200,
                    {
                        "text": turn.text,
                        "tool_calls": [
                            {"id": c.id, "name": c.name, "arguments": c.arguments} for c in turn.tool_calls
                        ],
                        "input_tokens": turn.input_tokens,
                        "output_tokens": turn.output_tokens,
                    },
                )
            if path == "/search":
                results = self.proxy.researcher.search(
                    body.get("query", ""), body.get("max_results")
                )
                return self._send(200, {"ok": True, "results": results})
            if path == "/fetch":
                result = self.proxy.researcher.fetch(body.get("url", ""))
                return self._send(200, {"ok": bool(result.get("ok")), **result})
        except Exception as exc:
            return self._send(500, {"error": str(exc)[:400]})
        return self._send(404, {"error": "not found"})


class ModelProxy:
    """Holds the credentials, lends them to worker processes through localhost."""

    def __init__(self, model: Any, researcher: Any):
        self.model = model
        self.researcher = researcher
        self.token = secrets.token_urlsafe(32)
        self.httpd: Optional[ThreadingHTTPServer] = None
        self.thread: Optional[threading.Thread] = None

    def start(self) -> str:
        handler = type("BoundProxyHandler", (ProxyHandler,), {"proxy": self, "token": self.token})
        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True, name="proxy")
        self.thread.start()
        return "http://127.0.0.1:%d" % self.httpd.server_address[1]

    def stop(self) -> None:
        if self.httpd:
            self.httpd.shutdown()
