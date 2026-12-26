"""HTTP API: intake, status, approvals, auth."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
import urllib.error
import urllib.request

from orchestra.core.api import ApiServer
from orchestra.core.system import System


class TestApi(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orchestra-api-")
        self.system = System(data_dir=self.tmp)
        settings = self.system.settings()
        settings["daemon"]["async_workers"] = False
        self.system.set_settings(daemon=settings["daemon"])
        self.api = ApiServer(self.system, host="127.0.0.1", port=0, token="secret")
        self.api.start()
        self.base = "http://127.0.0.1:%d" % self.api.port

    def tearDown(self):
        self.api.stop()
        self.system.close()

    def _request(self, method: str, path: str, payload=None, token=None):
        data = json.dumps(payload).encode("utf-8") if payload is not None else None
        headers = {"Content-Type": "application/json"}
        # reads need the token too: task data is not public
        headers["X-Orchestra-Token"] = token or "secret"
        request = urllib.request.Request(self.base + path, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=10) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_health(self):
        status, body = self._request("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "ok")
        self.assertIn("mode", body)

    def test_write_requires_the_token(self):
        import urllib.error
        import urllib.request

        request = urllib.request.Request(
            self.base + "/tasks",
            data=json.dumps({"goal": "do something"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(request, timeout=10)
        self.assertEqual(caught.exception.code, 401)

    def test_reads_require_the_token(self):
        import urllib.error
        import urllib.request

        request = urllib.request.Request(self.base + "/tasks")
        with self.assertRaises(urllib.error.HTTPError) as caught:
            urllib.request.urlopen(request, timeout=10)
        self.assertEqual(caught.exception.code, 401)

    def test_create_task_through_the_api(self):
        status, body = self._request("POST", "/tasks", {"goal": "fix the label"}, token="secret")
        self.assertEqual(status, 201)
        self.assertIn("ticket_id", body)
        tickets = self.system.engine.rows("SELECT * FROM tickets")
        self.assertEqual(len(tickets), 1)
        self.assertEqual(tickets[0]["goal"], "fix the label")

    def test_list_and_show_tasks(self):
        self._request("POST", "/tasks", {"goal": "fix the label"}, token="secret")
        status, body = self._request("GET", "/tasks")
        self.assertEqual(status, 200)
        self.assertEqual(len(body["tasks"]), 1)
        ticket_id = body["tasks"][0]["id"]
        status, detail = self._request("GET", "/tasks/" + ticket_id)
        self.assertEqual(status, 200)
        self.assertIn("mandate", detail["ticket"])

    def test_metrics_and_budget(self):
        status, body = self._request("GET", "/metrics")
        self.assertEqual(status, 200)
        self.assertIn("budget", body)
        self.assertIn("max_workers", body["budget"])

    def test_mode_switch(self):
        status, body = self._request("POST", "/mode", {"mode": "auto"}, token="secret")
        self.assertEqual(status, 200)
        self.assertEqual(body["mode"], "auto")
        self.assertEqual(self.system.mode(), "auto")

    def test_webhook_intake(self):
        status, body = self._request(
            "POST",
            "/webhooks/slack",
            {"author": "ana", "body": "hãy đổi nút lưu thành Save", "mentions": True},
            token="secret",
        )
        self.assertEqual(status, 201)
        self.assertIn("event_id", body)
        events = self.system.engine.rows("SELECT * FROM events")
        self.assertEqual(len(events), 1)
