import unittest
from orchestra.core.git import pr_identity

class TestPRIdentity(unittest.TestCase):
    def test_every_identity_field_required(self):
        repo={"url":"https://github.com/acme/project.git","provider":"github",
              "project":"acme/project","base_ref":"main"}
        pr={"ok":True,"url":"https://github.com/acme/project/pull/42","number":42,
            "head_project":"acme/project","base_project":"acme/project",
            "head_ref":"agent/branch","base_ref":"main","head_sha":"c"*40,"base_sha":"b"*40}
        self.assertTrue(pr_identity(repo,"agent/branch","b"*40,"c"*40,pr))
        for k in pr:
            reduced=dict(pr); reduced.pop(k)
            self.assertFalse(pr_identity(repo,"agent/branch","b"*40,"c"*40,reduced),k)
        for k,v in (("head_sha","d"*40),("base_sha","d"*40),("head_ref","another"),
                    ("base_project","wrong/repo"),("url","https://evil.invalid/acme/project/pull/42"),
                    ("number",43)):
            self.assertFalse(pr_identity(repo,"agent/branch","b"*40,"c"*40,dict(pr,**{k:v})),k)
