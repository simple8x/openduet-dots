"""New invariant-focused fail-closed ledger tests."""
from tests.test_effects import LedgerBase
from orchestra.core import effects

class TestR7Ledger(LedgerBase):
    def begin(self):
        e = self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_1")
        self.assertTrue(e["ok"], e)
        return e

    def test_missing_fencing_token_and_missing_rejection_proof_refused(self):
        e = self.begin()
        self.assertFalse(self.system.effects.confirm(e["id"], {"verified": True}))
        self.assertFalse(self.system.effects.not_applied(e["id"], "network failure", fencing=e["fencing"]))
        self.assertEqual(self.effects_of()[0]["status"], effects.DISPATCHED)

    def test_live_attempt_cannot_be_superseded(self):
        e = self.begin()
        self.assertFalse(self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_2")["ok"])
        self.assertEqual(len(self.effects_of()), 1)
        self.assertTrue(self.system.effects.confirm(e["id"], {"verified": True}, fencing=e["fencing"]))

    def test_proven_absent_retry_must_keep_identity(self):
        e = self.begin()
        self.assertTrue(self.system.effects.not_applied(e["id"], "remote refused",
             {"not_applied_proof": "remote_rejected"}, fencing=e["fencing"]))
        for field in ("remote","base_sha","head_sha","branch","tree_sha","evidence_id"):
            self.assertFalse(self.system.effects.begin(self.ticket_id, "push",
                dict(self.intent, **{field:"different"}), owner="wrk_2")["ok"], field)
        self.assertTrue(self.system.effects.begin(self.ticket_id, "push", self.intent, owner="wrk_2")["ok"])
