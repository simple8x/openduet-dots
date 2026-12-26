"""Core behaviour: admission, modes, outbox, pass-through, watchdog."""

from __future__ import annotations

import json
import os
import tempfile
import unittest

from orchestra.core.models import Decision
from orchestra.core.store import Engine, dumps, now
from orchestra.core.system import System


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orchestra-test-")
        self.system = System(data_dir=self.tmp)
        settings = self.system.settings()
        settings["daemon"]["async_workers"] = False
        self.system.set_settings(daemon=settings["daemon"])
        self.source = self.system.ensure_source("chat")

    def tearDown(self):
        self.system.close()

    def send(self, body, author="ana", listed=True, mentions=False, thread="settings"):
        return self.system.router.ingest(
            source_id=self.source,
            thread_key=thread,
            author=author,
            body=body,
            author_listed=listed,
            mentions_agent=mentions,
            title="Settings page",
        )

    def replies(self):
        path = os.path.join(self.system.data_dir, "replies.jsonl")
        if not os.path.exists(path):
            return []
        with open(path, "r", encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def tickets(self):
        return self.system.engine.rows("SELECT * FROM tickets")


class TestToolSurfaces(Base):
    def test_router_has_no_execution_tools(self):
        from orchestra.core.tools import RouterTools, WorkerTools

        router_tools = RouterTools(self.system.router)
        self.assertTrue(hasattr(router_tools, "route_task"))
        for forbidden in ("run_command", "read_file", "write_file", "report_result"):
            self.assertFalse(hasattr(router_tools, forbidden))
        worker_tools = WorkerTools("wrk_x", self.system)
        self.assertTrue(hasattr(worker_tools, "run_command"))
        self.assertFalse(hasattr(worker_tools, "reply_to_human"))
        self.assertFalse(hasattr(worker_tools, "route_task"))


class TestAdmission(Base):
    def test_unlisted_author_is_ignored_without_a_model_call(self):
        class Boom:
            def admit(self, ctx):
                raise AssertionError("model must not be called for an unlisted sender")

        self.system.admission.model = Boom()
        self.send("hãy đổi nút lưu thành Save", author="dac", listed=False, mentions=True)
        self.system.tick()
        events = self.system.engine.rows("SELECT * FROM events")
        self.assertEqual(events[0]["decision"], "ignore")
        self.assertEqual(self.tickets(), [])

    def test_preference_is_ignored(self):
        self.send("Có thể app hiện số chưa đọc như app khác không")
        self.system.tick()
        self.assertEqual(self.system.engine.rows("SELECT * FROM events")[0]["decision"], "ignore")
        self.assertEqual(self.tickets(), [])

    def test_opinion_does_not_authorise_a_restyle(self):
        self.send("Banner này trông khác các card khác")
        self.system.tick()
        self.assertEqual(self.tickets(), [])

    def test_accept_requires_three_quotes(self):
        class Weak:
            def admit(self, ctx):
                return Decision(action="accept", goal="x", quotes={"discussion": "d", "specific_change": "y"})

        self.system.admission.model = Weak()
        self.send("hãy đổi nút lưu thành Save")
        self.system.tick()
        events = self.system.engine.rows("SELECT * FROM events")
        self.assertEqual(events[0]["decision"], "ignore")
        self.assertIn("Evidence missing", events[0]["decision_json"])

    def test_quotes_must_come_from_the_source(self):
        class Liar:
            def admit(self, ctx):
                return Decision(
                    action="accept",
                    goal="x",
                    quotes={
                        "discussion": "d",
                        "specific_change": "not in the body",
                        "settled_direction": "also not in the body",
                    },
                )

        self.system.admission.model = Liar()
        self.send("hãy đổi nút lưu thành Save")
        self.system.tick()
        self.assertEqual(self.system.engine.rows("SELECT * FROM events")[0]["decision"], "ignore")
        self.assertEqual(self.tickets(), [])


class TestModes(Base):
    def test_observe_mode_records_but_does_not_act(self):
        self.send("hãy đổi nút lưu thành Save")
        self.system.tick()
        self.assertEqual(self.tickets(), [])
        self.assertTrue(any("Would accept" in row["content"] for row in self.system.space.read("review")))
        self.assertIn("observe.would_accept", [r["action"] for r in self.system.engine.audit_rows(200)])

    def test_auto_mode_creates_ticket_mandate_and_worker(self):
        self.system.set_mode("auto")
        self.send("hãy đổi nút lưu thành Save")
        self.system.tick()
        tickets = self.tickets()
        self.assertEqual(len(tickets), 1)
        mandate = json.loads(tickets[0]["mandate"])
        self.assertEqual(
            sorted(mandate["quotes"].keys()), ["discussion", "settled_direction", "specific_change"]
        )
        self.assertTrue(mandate["rules_applied"])
        workers = self.system.engine.rows("SELECT * FROM workers")
        self.assertEqual(len(workers), 1)
        self.assertEqual(workers[0]["status"], "done")
        self.assertEqual(tickets[0]["status"], "done")

    def test_reply_is_short_and_only_one_question(self):
        self.system.set_mode("auto")
        self.send("hãy đổi nút lưu thành Save")
        self.system.tick()
        messages = self.replies()
        self.assertTrue(messages)
        for message in messages:
            self.assertLessEqual(len(message["text"].split()), self.system.settings()["reply_word_limit"] + 1)
            self.assertLessEqual(message["text"].count("?"), 1)

    def test_switching_to_auto_reopens_observed_events(self):
        self.send("hãy đổi nút lưu thành Save")
        self.system.tick()
        self.assertEqual(self.tickets(), [])
        self.system.set_mode("auto")
        self.system.tick()
        self.assertEqual(len(self.tickets()), 1)


class TestOutbox(Base):
    def test_rolled_back_decision_never_sends_a_message(self):
        def boom(conn):
            self.system.engine.enqueue(conn, "router.report", {"ticket_id": "nope"})
            raise RuntimeError("rolled back")

        with self.assertRaises(RuntimeError):
            self.system.engine.write(boom)
        self.assertEqual(self.system.engine.rows("SELECT * FROM outbox"), [])
        self.assertEqual(self.replies(), [])

    def test_side_effects_run_after_commit(self):
        self.send("hãy đổi nút lưu thành Save")
        self.system.set_mode("auto")
        self.system.tick()
        rows = self.system.engine.rows("SELECT * FROM outbox ORDER BY created_at")
        self.assertTrue(rows)
        for row in rows:
            self.assertEqual(row["status"], "sent")


class TestPassThrough(Base):
    def test_follow_up_goes_straight_to_the_owning_worker(self):
        self.system.set_mode("auto")
        self.send("hãy đổi nút lưu thành Save")
        self.system.tick()
        worker = self.system.engine.rows("SELECT * FROM workers")[0]
        ticket = self.tickets()[0]
        self.system.engine.write(
            lambda conn: conn.execute("UPDATE workers SET status='running' WHERE id=?", (worker["id"],))
        )
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE threads SET state='open' WHERE id=?", (ticket["thread_id"],)
            )
        )
        self.send("à khoan, dùng 'Lưu' thay vì 'Save'")
        self.system.tick()
        event = self.system.engine.rows("SELECT * FROM events WHERE body LIKE '%khoan%'")[0]
        self.assertEqual(event["decision"], "pass")
        self.assertTrue(event["delivered_to"].startswith("worker:"))
        context = json.loads(
            self.system.engine.row("SELECT context FROM workers WHERE id=?", (worker["id"],))["context"]
        )
        self.assertTrue(any("khoan" in e["body"] for e in context.get("events", [])))


class TestWatchdog(Base):
    def _make_stuck_worker(self):
        self.system.set_mode("auto")
        self.send("hãy đổi nút lưu thành Save")
        self.system.tick()
        worker = self.system.engine.rows("SELECT * FROM workers")[0]
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE workers SET status='running', last_progress=?, heartbeat_at=? WHERE id=?",
                (now() - 100000, now() - 100000, worker["id"]),
            )
        )
        return worker

    def test_stalled_work_is_retried_first(self):
        self._make_stuck_worker()
        report = self.system.watchdog.sweep()
        self.assertTrue(report["retried"])
        self.assertFalse(report["escalated"])

    def test_no_progress_escalates_to_a_human(self):
        worker = self._make_stuck_worker()
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE workers SET attempts=?, last_progress=?, heartbeat_at=? WHERE id=?",
                (self.system.settings()["max_attempts"], now() - 100000, now() - 100000, worker["id"]),
            )
        )
        report = self.system.watchdog.sweep()
        self.assertTrue(report["escalated"])
        self.assertEqual(self.tickets()[0]["status"], "failed")
        self.assertTrue(any("Stopped" in r["text"] for r in self.replies()))

    def test_kill_switch_stops_auto_work(self):
        worker = self._make_stuck_worker()
        self.system.set_mode("observe")
        report = self.system.watchdog.sweep()
        self.assertTrue(report["stopped"])
        status = self.system.engine.row("SELECT status FROM workers WHERE id=?", (worker["id"],))["status"]
        self.assertEqual(status, "stopped")


class TestSpace(Base):
    def test_accepted_decisions_are_separate_from_proposals(self):
        self.system.space.write("decisions", "Decision", "ship on Friday")
        self.system.space.write("review", "Proposal", "maybe ship on Monday")
        sections = {row["section"] for row in self.system.space.read()}
        self.assertIn("decisions", sections)
        self.assertIn("review", sections)
