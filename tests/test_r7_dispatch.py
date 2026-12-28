"""Real local Git effect plus mocked PR transport; no AF_UNIX worker required."""
import json
import os
import pathlib
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from orchestra.core.system import System
from orchestra.core.git import GitWorkspace
from orchestra.core.store import now
from tests.helpers import make_remote, remote_sha, configure_trusted_fixture
from tests.test_verification import report_command

class TestR7Dispatch(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.TemporaryDirectory(prefix="orch-r7-dispatch-")
        tmp = self.work.name
        self.s = System(data_dir=tmp+"/data")
        self.remote = make_remote(tmp)
        repo = self.s.repos.add(name="demo", url=self.remote, provider="git")
        self.repo = repo
        self.tid = "fixture"
        self.g = self.s.repos.workspace(repo, self.tid)
        info = self.g.create_branch_with_base(self.tid, "fixture")
        self.branch = info["branch"]
        self.base = info["base_sha"]
        pathlib.Path(info["path"],"code.txt").write_text("fixture")
        tree = self.g.stage_tree(self.tid)
        configure_trusted_fixture(self.s, tmp)
        cfg = self.s.settings()["verification"]
        cfg["commands"] = [report_command()]
        self.s.set_settings(verification=cfg)
        rev = self.s.policy_revision()
        run = pathlib.Path(tmp,"data","runs",self.tid)
        run.mkdir(parents=True)
        self.s.engine.write(lambda c:c.execute(
            "INSERT INTO tickets(id,goal,mandate,status,repo_id,branch_name,base_sha,tree_sha,policy_revision,epoch,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (self.tid,"fixture","fixture","awaiting_approval",repo["id"],self.branch,self.base,tree,rev,1,now(),now())))
        ev = self.s.verifier.verify({"id":self.tid,"tree_sha":tree},self.g,tree,self.base,self.branch,str(run),1,rev,repo_name="demo")
        self.assertEqual(ev["verdict"],"PASS",ev)
        self.commit = self.g.commit_tree(self.tid,tree,self.base,"fixture")["sha"]
        self.assertTrue(self.s.verifier.bind_commit(ev["id"], self.commit, git=self.g, ticket_id=self.tid))
        self.g.point_branch(self.tid,self.branch,self.commit)
        self.s.engine.write(lambda c:c.execute(
            "UPDATE tickets SET candidate_sha=?,evidence_id=? WHERE id=?",(self.commit,ev["id"],self.tid)))
        self.approval = self.s.approvals.request(self.tid,"push and PR","fixture",bindings={
            "repo":"demo","remote":repo["url"],"provider":repo["provider"],"project":repo.get("project",""),"api_url":repo.get("api_url",""),
            "branch":self.branch,"base_sha":self.base,"candidate_sha":self.commit,
            "evidence_id":ev["id"],"policy_revision":rev,"epoch":1,"action":"push_and_pull_request"})
    def tearDown(self):
        self.s.close()
        self.work.cleanup()

    def test_push_applied_then_disappeared_is_unknown_and_not_replayed(self):
        original=GitWorkspace.push_exact
        def lost(g,*args,**kw):
            self.assertTrue(original(g,*args,**kw)["ok"])
            self.assertEqual(remote_sha(self.remote,self.branch),self.commit)
            raise RuntimeError("crash after actual push")
        with patch.object(GitWorkspace,"push_exact",lost):
            self.s.approvals.decide(self.approval,True)
        self.assertEqual(self.s.effects.for_ticket(self.tid)[0]["status"],"dispatched")
        subprocess.run(["git","--git-dir",self.remote,"update-ref","-d","refs/heads/"+self.branch],check=True)
        self.s.engine.write(lambda c:c.execute("UPDATE effects SET lease_expires=0 WHERE ticket_id=?",(self.tid,)))
        self.s.effects.recover()
        self.s.workers.reconcile_effects(self.tid)
        self.assertEqual(self.s.effects.for_ticket(self.tid)[0]["status"],"unknown")
        self.assertFalse(self.s.workers.resume_effects(self.tid)["ok"])

    def test_pr_missing_identity_does_not_confirm(self):
        with patch.object(GitWorkspace,"open_pull_request",return_value={"ok":True,"url":"https://example.invalid/demo/pull/1"}) as pr:
            self.s.approvals.decide(self.approval,True)
            self.assertEqual(pr.call_count,1)
        rows=self.s.effects.for_ticket(self.tid)
        self.assertEqual([x["status"] for x in rows],["confirmed","unknown"])
        self.assertFalse(self.s.workers.resume_effects(self.tid)["ok"])

    def test_pr_only_consumes_approval_and_never_replays_unknown(self):
        with patch.object(GitWorkspace,"open_pull_request",return_value={"ok":False,"error":"not sent","not_applied_proof":"not_dispatched"}):
            self.s.approvals.decide(self.approval,True)
        self.assertEqual(self.s.effects.view(self.tid)["status"],"partial")
        rows = self.s.effects.for_ticket(self.tid)
        self.assertEqual([row["status"] for row in rows], ["confirmed", "not_applied"])
        ticket = self.s.engine.row("SELECT * FROM tickets WHERE id=?", (self.tid,))
        receipt = json.loads(ticket["effect_receipt"])
        self.assertTrue(receipt["push"]["verified"])
        self.assertEqual(receipt["push"]["sha"], self.commit)
        self.assertFalse(receipt["pull_request"]["ok"])
        self.assertEqual(receipt["pull_request"]["status"], "not_applied")
        self.assertIn("pull request", receipt["pull_request"]["error"].lower())
        self.assertIn("pull request", ticket["error"].lower())
        retry=self.s.workers.resume_effects(self.tid)
        self.assertTrue(retry["ok"],retry)
        self.assertEqual(retry["kind"],"pr")
        with patch.object(GitWorkspace,"open_pull_request",return_value={"ok":False,"error":"timeout after request"}) as pr:
            self.s.approvals.decide(retry["approval_id"],True)
            self.assertEqual(pr.call_count,1)
        self.assertEqual(self.s.approvals.get(retry["approval_id"])["status"],"consumed")
        self.assertEqual(self.s.effects.view(self.tid)["status"],"unknown")
        self.assertFalse(self.s.workers.resume_effects(self.tid)["ok"])
