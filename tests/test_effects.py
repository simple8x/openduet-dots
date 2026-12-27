"""Acceptance tests of the contract C: the effect ledger.

    tests/test_effects.py
"""

from __future__ import annotations

import os
import time
import unittest

from orchestra.core import effects
from tests.helpers import Base


class LedgerBase(Base):
    def setUp(self):
        Base.setUp(self)
        self.ticket_id = "tkt_ledger"
        self.system.engine.write(
            lambda conn: conn.execute(
                "INSERT INTO tickets(id, thread_id, goal, mandate, status, kind, repo_id, "
                "created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (self.ticket_id, "thr_l", "ledger", "{}", "dispatching", "code", "", 0, 0),
            )
        )
        self.intent = {
            "repo": "demo",
            "remote": "file:///tmp/remote.git",
            "provider": "git",
            "project": "",
            "branch": "agent/ledger",
            "base_sha": "b" * 40,
            "head_sha": "c" * 40,
            "tree_sha": "d" * 40,
            "evidence_id": "ev_1",
            "policy_revision": 1,
            "epoch": 1,
            "action": "push",
        }

    def approval(self, epoch: int = 1, candidate: str = "c" * 40, policy: int = 1) -> str:
        return self._requested(epoch, candidate, policy)

    def approved(self, epoch: int = 1, candidate: str = "c" * 40, policy: int = 1) -> str:
        aid = self._requested(epoch, candidate, policy)
        self.system.approvals.decide(aid, True, note="ok")
        return aid

    def _requested(self, epoch: int = 1, candidate: str = "c" * 40, policy: int = 1) -> str:
        return self.system.approvals.request(
            self.ticket_id,
            "push the candidate",
            "the harness passed",
            "medium",
            bindings={
                "repo": "demo",
                "branch": "agent/ledger",
                "base_sha": "b" * 40,
                "candidate_sha": candidate,
                "evidence_id": "ev_1",
                "action": "push",
                "policy_revision": policy,
                "epoch": epoch,
            },
        )

    def effects_of(self):
        return self.system.effects.for_ticket(self.ticket_id)


class TestAtomicConsumeIntent(LedgerBase):
    """The approval is spent and the intent is written in one transaction."""

    def test_the_approval_and_the_intent_appear_together(self):
        approval_id = self.approved()
        begun = self.system.effects.begin(
            self.ticket_id, "push", self.intent, owner="wrk_1", approval_id=approval_id
        )
        self.assertTrue(begun["ok"])
        approval = self.system.approvals.get(approval_id)
        self.assertEqual(approval["status"], "consumed")
        rows = self.effects_of()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["status"], effects.DISPATCHED)
        self.assertEqual(rows[0]["intent"]["head_sha"], "c" * 40)

    def test_the_approval_cannot_be_spent_twice(self):
        approval_id = self.approved()
        first = self.system.effects.begin(
            self.ticket_id, "push", self.intent, owner="wrk_1", approval_id=approval_id
        )
        second = self.system.effects.begin(
            self.ticket_id, "push", self.intent, owner="wrk_2", approval_id=approval_id
        )
        self.assertTrue(first["ok"])
        self.assertFalse(second["ok"])
        self.assertEqual(len(self.effects_of()), 1)

    def test_a_refused_consume_leaves_no_intent_and_no_spent_approval(self):
        approval_id = self.approval(epoch=9)
        begun = self.system.effects.begin(
            self.ticket_id, "push", self.intent, owner="wrk_1", approval_id=approval_id
        )
        self.assertFalse(begun["ok"])
        self.assertEqual(self.effects_of(), [])
        self.assertEqual(self.system.approvals.get(approval_id)["status"], "pending")

    def test_a_policy_change_after_the_approval_leaves_the_approval_alone(self):
        approval_id = self.approval(policy=3)
        begun = self.system.effects.begin(
            self.ticket_id, "push", self.intent, owner="wrk_1", approval_id=approval_id
        )
        self.assertFalse(begun["ok"])
        self.assertEqual(self.effects_of(), [])
        self.assertEqual(self.system.approvals.get(approval_id)["status"], "pending")


class TestStatusSemantics(LedgerBase):
    """Four states, four meanings."""

    def test_a_confirmed_effect_confirms_the_task(self):
        begun = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.system.effects.confirm(begun["id"], {"sha": "c" * 40, "verified": True})
        view = self.system.effects.view(self.ticket_id)
        self.assertEqual(view["status"], effects.CONFIRMED)

    def test_an_effect_that_did_not_happen_is_not_applied(self):
        begun = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.system.effects.not_applied(begun["id"], "the push failed")
        self.assertEqual(
            self.system.effects.view(self.ticket_id)["status"], effects.NOT_APPLIED
        )

    def test_an_effect_without_an_answer_is_unknown(self):
        begun = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.system.effects.mark_unknown(begun["id"], "no answer")
        self.assertEqual(self.system.effects.view(self.ticket_id)["status"], effects.UNKNOWN)

    def test_one_confirmed_and_one_failed_is_partial(self):
        first = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.system.effects.confirm(first["id"], {"sha": "c" * 40, "verified": True})
        pr_intent = dict(self.intent)
        pr_intent["action"] = "pr"
        second = self.system.effects.begin(self.ticket_id, "pr", pr_intent, owner="wrk_1")
        self.system.effects.not_applied(second["id"], "the pull request failed")
        self.assertEqual(self.system.effects.view(self.ticket_id)["status"], effects.PARTIAL)


class TestRecovery(LedgerBase):
    """Recovery has ownership, a lease and a token."""

    def test_an_effect_of_a_dead_owner_becomes_unknown(self):
        begun = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_gone")
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE effects SET lease_expires=? WHERE id=?", (time.time() - 10, begun["id"])
            )
        )
        recovered = self.system.effects.recover()
        self.assertEqual(len(recovered), 1)
        row = self.effects_of()[0]
        self.assertEqual(row["status"], effects.UNKNOWN)
        # The task follows the ledger: unknown, never failed.
        self.assertEqual(self.ticket(self.ticket_id)["status"], "unknown")

    def test_an_effect_of_a_live_owner_is_left_alone(self):
        self.system.engine.write(
            lambda conn: conn.execute(
                "INSERT INTO workers(id, ticket_id, status, attempts, context, created_at, heartbeat_at) "
                "VALUES (?,?,?,?,?,?,?)",
                ("wrk_alive", self.ticket_id, "running", 0, "{}", 0, time.time()),
            )
        )
        begun = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_alive")
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE effects SET lease_expires=? WHERE id=?", (time.time() - 10, begun["id"])
            )
        )
        recovered = self.system.effects.recover()
        self.assertEqual(recovered, [])
        self.assertEqual(self.effects_of()[0]["status"], effects.DISPATCHED)

    def test_the_lease_of_a_live_effect_can_be_renewed(self):
        begun = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.assertTrue(self.system.effects.renew(begun["id"], "wrk_1"))
        row = self.effects_of()[0]
        self.assertGreater(row["lease_expires"], time.time())

    def test_a_late_attempt_may_not_settle_a_settled_effect(self):
        begun = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        row = self.effects_of()[0]
        old_fencing = row["fencing"]
        self.assertTrue(
            self.system.effects._settle(
                begun["id"], effects.CONFIRMED, {"sha": "x"}, "", old_fencing
            )
        )
        # The effect is settled: a late attempt may not change it.
        self.assertFalse(
            self.system.effects._settle(
                begun["id"], effects.NOT_APPLIED, {}, "too late", old_fencing
            )
        )
        self.assertEqual(self.effects_of()[0]["status"], effects.CONFIRMED)

    def test_a_second_attempt_has_its_own_row_and_token(self):
        self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_2")
        rows = self.effects_of()
        self.assertEqual(len(rows), 2)
        self.assertNotEqual(rows[0]["fencing"], rows[1]["fencing"])
        self.assertEqual(rows[0]["attempt"], 1)
        self.assertEqual(rows[1]["attempt"], 2)


if __name__ == "__main__":
    unittest.main()
