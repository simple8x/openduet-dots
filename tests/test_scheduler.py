"""Scheduler: cron parsing, budget and concurrency."""

from __future__ import annotations

import os
import tempfile
import time
import unittest

from orchestra.core.scheduler import cron_next
from orchestra.core.system import System


class TestCron(unittest.TestCase):
    def test_every_15_minutes(self):
        after = time.time() - 60
        nxt = cron_next("*/15 * * * *", after=after)
        self.assertEqual(int(time.localtime(nxt).tm_min) % 15, 0)
        self.assertGreater(nxt, after)

    def test_daily_at_two(self):
        after = time.time()
        nxt = cron_next("0 2 * * *", after=after)
        moment = time.localtime(nxt)
        self.assertEqual(moment.tm_hour, 2)
        self.assertEqual(moment.tm_min, 0)

    def test_alias(self):
        self.assertGreater(cron_next("@daily", after=time.time()), time.time())

    def test_invalid_expression(self):
        with self.assertRaises(ValueError):
            cron_next("not a cron")


class TestSchedulerBudget(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="orchestra-sched-")
        self.system = System(data_dir=self.tmp)
        settings = self.system.settings()
        settings["daemon"]["async_workers"] = False
        self.system.set_settings(daemon=settings["daemon"])

    def tearDown(self):
        self.system.close()

    def test_due_schedule_creates_a_task(self):
        sid = self.system.scheduler.add(
            name="nightly check", cron="0 2 * * *", goal="check upstream releases", kind="research"
        )
        self.system.engine.write(
            lambda conn: conn.execute("UPDATE schedules SET next_run=? WHERE id=?", (0, sid))
        )
        fired = self.system.scheduler.run_due()
        self.assertEqual(len(fired), 1)
        tickets = self.system.engine.rows("SELECT * FROM tickets")
        self.assertEqual(len(tickets), 1)
        self.assertEqual(tickets[0]["kind"], "research")
        self.assertEqual(tickets[0]["goal"], "check upstream releases")

    def test_budget_blocks_new_tasks(self):
        self.system.set_settings(max_tasks_per_hour=0)
        self.assertFalse(self.system.scheduler.can_start())
        sid = self.system.scheduler.add(name="nightly", cron="0 2 * * *", goal="x")
        self.system.engine.write(
            lambda conn: conn.execute("UPDATE schedules SET next_run=? WHERE id=?", (0, sid))
        )
        fired = self.system.scheduler.run_due()
        self.assertEqual(fired, [])
        self.assertEqual(self.system.engine.rows("SELECT * FROM tickets"), [])
        actions = [r["action"] for r in self.system.engine.audit_rows(50)]
        self.assertIn("schedule.skipped", actions)

    def test_concurrency_limit(self):
        self.system.set_settings(max_workers=0)
        self.assertFalse(self.system.scheduler.can_start())
