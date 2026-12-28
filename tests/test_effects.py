"""Acceptance tests of the contract C: the effect ledger.

    tests/test_effects.py
"""

from __future__ import annotations

import json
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
                "remote": self.intent["remote"], "provider": "git", "project": "",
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
        self.system.effects.confirm(begun["id"], {"sha": "c" * 40, "verified": True}, fencing=begun["fencing"])
        view = self.system.effects.view(self.ticket_id)
        self.assertEqual(view["status"], effects.CONFIRMED)

    def test_an_effect_that_did_not_happen_is_not_applied(self):
        begun = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.system.effects.not_applied(begun["id"], "the push failed", {"not_applied_proof": "remote_rejected"}, fencing=begun["fencing"])
        self.assertEqual(
            self.system.effects.view(self.ticket_id)["status"], effects.NOT_APPLIED
        )

    def test_an_effect_without_an_answer_is_unknown(self):
        begun = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.system.effects.mark_unknown(begun["id"], "no answer", fencing=begun["fencing"])
        self.assertEqual(self.system.effects.view(self.ticket_id)["status"], effects.UNKNOWN)

    def test_one_confirmed_and_one_failed_is_partial(self):
        first = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.system.effects.confirm(first["id"], {"sha": "c" * 40, "verified": True}, fencing=first["fencing"])
        pr_intent = dict(self.intent)
        pr_intent["action"] = "pr"
        second = self.system.effects.begin(self.ticket_id, "pr", pr_intent, owner="wrk_1")
        self.system.effects.not_applied(second["id"], "the pull request failed", {"not_applied_proof": "not_dispatched"}, fencing=second["fencing"])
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
        first = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.assertTrue(self.system.effects.not_applied(first["id"], "rejected",
            {"not_applied_proof": "remote_rejected"}, fencing=first["fencing"]))
        self.assertTrue(self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_2")["ok"])
        rows = self.effects_of()
        self.assertEqual(len(rows), 2)
        self.assertNotEqual(rows[0]["fencing"], rows[1]["fencing"])
        self.assertEqual(rows[0]["attempt"], 1)
        self.assertEqual(rows[1]["attempt"], 2)


class TestResumeScope(LedgerBase):
    """Only the part that did not happen is asked for again.

    A task whose outcome is unknown or partial is never replayed as a
    whole: the missing effect alone is asked for again and the new
    approval is bound to exactly that scope - the same candidate, the
    same evidence, the same branch.
    """

    def setUp(self):
        LedgerBase.setUp(self)
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE tickets SET status=?, candidate_sha=?, evidence_id=? WHERE id=?",
                ("unknown", "c" * 40, "ev_1", self.ticket_id),
            )
        )

    def _effect(self, kind, action, status):
        intent = dict(self.intent)
        intent["action"] = action
        begun = self.system.effects.begin(
            self.ticket_id, kind, intent, owner="wrk_1", consume_approval=False
        )
        self.assertTrue(begun["ok"], begun)
        eid = begun["id"]
        if status == effects.CONFIRMED:
            self.system.effects.confirm(eid, {"sha": "c" * 40}, fencing=begun["fencing"])
        elif status == effects.UNKNOWN:
            self.system.effects.mark_unknown(eid, "the remote did not answer", fencing=begun["fencing"])
        elif status == effects.NOT_APPLIED:
            self.system.effects.not_applied(eid, "the push failed", {"not_applied_proof": "remote_rejected"}, fencing=begun["fencing"])
        return eid

    def test_only_the_missing_effect_is_asked_for_again(self):
        push = self._effect("push", "push", effects.CONFIRMED)
        self._effect("pr", "pr", effects.NOT_APPLIED)
        res = self.system.workers.resume_effects(self.ticket_id)
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["kind"], "pr")
        pending = self.system.approvals.pending()
        self.assertEqual(len(pending), 1)
        scope = json.loads(pending[0]["scope"])
        self.assertEqual(scope["action"], "pr")
        self.assertEqual(scope["candidate_sha"], "c" * 40)
        self.assertEqual(scope["evidence_id"], "ev_1")
        self.assertEqual(scope["branch"], "agent/ledger")
        # nothing ran again: the ledger still holds the same two effects
        rows = self.effects_of()
        self.assertEqual(len(rows), 2)
        kept = [r for r in rows if r["id"] == push]
        self.assertEqual(kept[0]["status"], effects.CONFIRMED)

    def test_a_task_whose_effects_are_all_confirmed_is_never_resumed(self):
        self._effect("push", "push", effects.CONFIRMED)
        res = self.system.workers.resume_effects(self.ticket_id)
        self.assertFalse(res["ok"])
        self.assertEqual(self.system.approvals.pending(), [])

    def test_the_resume_is_bound_to_the_candidate_of_the_task(self):
        self._effect("push", "push", effects.NOT_APPLIED)
        self.system.engine.write(
            lambda conn: conn.execute(
                "UPDATE tickets SET candidate_sha=? WHERE id=?", ("e" * 40, self.ticket_id)
            )
        )
        res = self.system.workers.resume_effects(self.ticket_id)
        self.assertFalse(res["ok"])
        self.assertIn("candidate", res["error"])
        self.assertEqual(self.system.approvals.pending(), [])

    def test_the_resume_never_executes_the_effect_itself(self):
        self._effect("push", "push", effects.UNKNOWN)
        before = len(self.effects_of())
        self.system.workers.resume_effects(self.ticket_id)
        self.assertEqual(len(self.effects_of()), before)
        self.assertEqual(self.effects_of()[0]["status"], effects.UNKNOWN)


class TestTheLedgerIsTheTruth(LedgerBase):
    """What the ledger says decides the task, not the other way round."""

    class SilentRemote:
        """A remote that does not answer."""

        def __init__(self, sha: str = "", answered: bool = True):
            self.sha = sha
            self.answered = answered

        def remote_ref(self, ticket_id: str, branch: str) -> dict:
            return {
                "answered": self.answered,
                "sha": self.sha,
                "error": "" if self.answered else "the remote could not be reached",
            }

    def _unknown_push(self):
        begun = self.system.effects.begin(
            self.ticket_id, "push", self.intent, owner="wrk_1", consume_approval=False
        )
        self.assertTrue(begun["ok"], begun)
        self.system.effects.mark_unknown(
            begun["id"], "the remote did not answer", fencing=begun["fencing"]
        )
        return begun

    def test_a_silent_remote_leaves_the_effect_unknown(self):
        begun = self._unknown_push()
        remote = self.SilentRemote(answered=False)
        self.system.effects.reconcile(self.ticket_id, remote)
        rows = self.effects_of()
        self.assertEqual(rows[0]["status"], effects.UNKNOWN)
        self.assertNotEqual(rows[0]["status"], effects.NOT_APPLIED)
        # the effect is not executed again
        self.assertEqual(len(rows), 1)

    def test_a_remote_that_answers_without_the_sha_stays_unknown(self):
        begun = self._unknown_push()
        remote = self.SilentRemote(sha="d" * 40, answered=True)
        self.system.effects.reconcile(self.ticket_id, remote)
        rows = self.effects_of()
        self.assertEqual(rows[0]["status"], effects.UNKNOWN)

    def test_a_remote_that_answers_with_the_sha_confirms_the_effect(self):
        begun = self._unknown_push()
        remote = self.SilentRemote(sha="c" * 40, answered=True)
        self.system.effects.reconcile(self.ticket_id, remote)
        rows = self.effects_of()
        self.assertEqual(rows[0]["status"], effects.CONFIRMED)

    def test_a_new_attempt_cannot_take_the_old_one_over(self):
        first = self._unknown_push()
        second = self.system.effects.begin(
            self.ticket_id, "push", self.intent, owner="wrk_2", consume_approval=False
        )
        self.assertFalse(second["ok"], second)
        self.assertEqual(len(self.effects_of()), 1)
        self.assertEqual(self.effects_of()[0]["status"], effects.UNKNOWN)
        self.assertFalse(self.system.effects.confirm(
            first["id"], {"sha": "c" * 40}, fencing=first["fencing"]))

    def test_a_task_that_needs_a_pull_request_is_not_done_without_one(self):
        intent = dict(self.intent)
        intent["action"] = "push_and_pull_request"
        begun = self.system.effects.begin(
            self.ticket_id, "push", intent, owner="wrk_1", consume_approval=False
        )
        self.assertTrue(begun["ok"], begun)
        self.system.effects.confirm(begun["id"], {"sha": "c" * 40}, fencing=begun["fencing"])
        view = self.system.effects.view(self.ticket_id)
        self.assertNotEqual(view["status"], effects.CONFIRMED)
        kinds = [m.get("kind") for m in view["missing"]]
        self.assertIn("pr", kinds)


if __name__ == "__main__":
    unittest.main()
