"""Acceptance tests of the contract A: the Git tree is the only truth.

    tests/test_tree.py
"""

from __future__ import annotations

import os
import subprocess
import unittest

from orchestra.core import tree
from tests.helpers import Base, make_remote, remote_sha


def git(repo: str, *args: str) -> str:
    res = subprocess.run(
        ["git", "-C", repo] + list(args), capture_output=True, text=True, check=False
    )
    if res.returncode != 0:
        raise RuntimeError("git " + " ".join(args) + ": " + res.stderr[-300:])
    return res.stdout.strip()


def build_fixture(root: str) -> str:
    """A repository with everything the contract talks about."""
    repo = os.path.join(root, "fixture")
    os.makedirs(repo, exist_ok=True)
    git(repo, "init", "-q", "-b", "main")
    os.makedirs(os.path.join(repo, "nested", "deep"), exist_ok=True)
    with open(os.path.join(repo, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# fixture\n")
    with open(os.path.join(repo, "nested", "code.txt"), "w", encoding="utf-8") as fh:
        fh.write("print('nested')\n")
    with open(os.path.join(repo, "nested", "deep", "other.txt"), "w", encoding="utf-8") as fh:
        fh.write("print('deep')\n")
    script = os.path.join(repo, "run.sh")
    with open(script, "w", encoding="utf-8") as fh:
        fh.write("#!/bin/sh\necho hi\n")
    os.chmod(script, 0o755)
    os.symlink("nested/code.txt", os.path.join(repo, "link.txt"))
    # An attribute that an archive would obey and a tree would not.
    with open(os.path.join(repo, ".gitattributes"), "w", encoding="utf-8") as fh:
        fh.write("exported.txt export-ignore\n")
    with open(os.path.join(repo, "exported.txt"), "w", encoding="utf-8") as fh:
        fh.write("hidden from an archive\n")
    git(repo, "add", "-A")
    git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "fixture")
    return repo


def stage_from_manifest(repo: str, manifest: dict) -> str:
    """The tree the manifest describes, written the way the core does."""
    git(repo, "read-tree", "--empty")
    res = subprocess.run(
        ["git", "-C", repo, "update-index", "-z", "--index-info"],
        input=tree.index_info(manifest),
        capture_output=True,
    )
    if res.returncode != 0:
        raise RuntimeError("update-index: " + res.stderr.decode()[-300:])
    return git(repo, "write-tree")


class TestManifest(unittest.TestCase):
    """The manifest is read from the Git object tree."""

    def setUp(self):
        import tempfile

        self.tmp = tempfile.mkdtemp(prefix="orchestra-tree-")
        self.repo = build_fixture(self.tmp)
        self.tree_sha = git(self.repo, "rev-parse", "HEAD^{tree}")

    def test_the_manifest_holds_the_path_the_mode_and_the_blob(self):
        manifest = tree.read_manifest(self.repo, self.tree_sha)
        self.assertIn("nested/code.txt", manifest)
        self.assertEqual(manifest["nested/code.txt"]["mode"], tree.MODE_REGULAR)
        self.assertEqual(manifest["run.sh"]["mode"], tree.MODE_EXEC)
        self.assertEqual(manifest["link.txt"]["mode"], tree.MODE_LINK)
        self.assertEqual(
            manifest["nested/code.txt"]["hash"],
            git(self.repo, "rev-parse", "HEAD:nested/code.txt"),
        )

    def test_the_digest_changes_when_the_content_changes(self):
        manifest = tree.read_manifest(self.repo, self.tree_sha)
        first = tree.digest(manifest)
        changed = dict(manifest)
        changed["nested/code.txt"] = dict(manifest["nested/code.txt"])
        changed["nested/code.txt"]["hash"] = "0" * 40
        self.assertNotEqual(first, tree.digest(changed))

    def test_an_archive_is_not_the_tree(self):
        # The attribute hides a file from an archive.  The manifest does
        # not care about attributes: the tree is the truth.
        manifest = tree.read_manifest(self.repo, self.tree_sha)
        self.assertIn("exported.txt", manifest)
        archive = subprocess.run(
            ["git", "-C", self.repo, "archive", "--format=tar", self.tree_sha],
            capture_output=True,
        )
        self.assertEqual(archive.returncode, 0)
        self.assertIn(b"exported.txt", archive.stdout)
        # And an archive of the same tree is not what the index holds.
        self.assertEqual(stage_from_manifest(self.repo, manifest), self.tree_sha)


class TestRoundTrip(unittest.TestCase):
    """Copy in and copy back without a change gives the same tree."""

    def setUp(self):
        import tempfile

        self.tmp = tempfile.mkdtemp(prefix="orchestra-tree-")
        self.repo = build_fixture(self.tmp)
        self.tree_sha = git(self.repo, "rev-parse", "HEAD^{tree}")

    def test_the_materialised_directory_is_the_tree(self):
        dest = os.path.join(self.tmp, "materialised")
        manifest = tree.materialize(self.repo, self.tree_sha, dest)
        scanned = tree.scan(self.repo, dest)
        self.assertEqual(tree.diff(manifest, scanned), {"added": [], "removed": [], "changed": []})
        self.assertEqual(stage_from_manifest(self.repo, scanned), self.tree_sha)

    def test_the_executable_bit_and_the_symlink_survive(self):
        dest = os.path.join(self.tmp, "materialised")
        tree.materialize(self.repo, self.tree_sha, dest)
        self.assertTrue(os.access(os.path.join(dest, "run.sh"), os.X_OK))
        link = os.path.join(dest, "link.txt")
        self.assertTrue(os.path.islink(link))
        self.assertEqual(os.readlink(link), "nested/code.txt")
        self.assertTrue(os.path.isdir(os.path.join(dest, "nested", "deep")))

    def test_a_rename_and_a_delete_change_the_tree_as_they_should(self):
        dest = os.path.join(self.tmp, "materialised")
        manifest = tree.materialize(self.repo, self.tree_sha, dest)
        os.rename(os.path.join(dest, "README.md"), os.path.join(dest, "README2.md"))
        os.remove(os.path.join(dest, "nested", "code.txt"))
        scanned = tree.scan(self.repo, dest)
        delta = tree.diff(manifest, scanned)
        self.assertIn("README2.md", delta["added"])
        self.assertIn("README.md", delta["removed"])
        self.assertIn("nested/code.txt", delta["removed"])
        self.assertNotEqual(stage_from_manifest(self.repo, scanned), self.tree_sha)


class TestUnsupported(unittest.TestCase):
    """An object that cannot be part of a tree holds the whole result."""

    def setUp(self):
        import tempfile

        self.tmp = tempfile.mkdtemp(prefix="orchestra-tree-")
        self.repo = build_fixture(self.tmp)

    def test_a_submodule_is_refused(self):
        # A gitlink in the tree: a submodule.
        other = os.path.join(self.tmp, "other")
        git(other, "init", "-q", "-b", "main") if os.path.isdir(other) else None
        os.makedirs(other, exist_ok=True)
        git(other, "init", "-q", "-b", "main")
        with open(os.path.join(other, "a.txt"), "w", encoding="utf-8") as fh:
            fh.write("a\n")
        git(other, "add", "-A")
        git(other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "a")
        sub = os.path.join(self.repo, "sub")
        subprocess.run(
            ["git", "-c", "protocol.file.allow=always", "-C", self.repo, "submodule", "add", "-q", other, "sub"],
            capture_output=True,
        )
        git(self.repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "submodule")
        tree_sha = git(self.repo, "rev-parse", "HEAD^{tree}")
        with self.assertRaises(tree.UnsupportedObject):
            tree.read_manifest(self.repo, tree_sha)

    def test_a_special_file_is_refused(self):
        dest = os.path.join(self.tmp, "materialised")
        tree.materialize(self.repo, git(self.repo, "rev-parse", "HEAD^{tree}"), dest)
        os.mkfifo(os.path.join(dest, "pipe"))
        with self.assertRaises(tree.UnsupportedObject):
            tree.scan(self.repo, dest)

    def test_a_symlink_out_of_the_tree_is_refused(self):
        dest = os.path.join(self.tmp, "materialised")
        tree.materialize(self.repo, git(self.repo, "rev-parse", "HEAD^{tree}"), dest)
        os.symlink("/etc/passwd", os.path.join(dest, "escape"))
        with self.assertRaises(tree.SymlinkEscape):
            tree.scan(self.repo, dest)

    def test_a_relative_symlink_that_escapes_is_refused(self):
        dest = os.path.join(self.tmp, "materialised")
        tree.materialize(self.repo, git(self.repo, "rev-parse", "HEAD^{tree}"), dest)
        os.symlink("../../outside", os.path.join(dest, "nested", "escape"))
        with self.assertRaises(tree.SymlinkEscape):
            tree.scan(self.repo, dest)


class TestTheTreeOfTheTaskIsStable(Base):
    """The task that changes nothing gives the tree of the base."""

    def test_a_task_without_a_change_keeps_the_tree_of_the_base(self):
        self.add_repo()
        self.harness("true")
        self.use_model([{"text": "I looked at the code and changed nothing."}])
        result = self.create(goal="look at the code")
        ticket = self.ticket(result["ticket_id"])
        repo = self.system.repos.get("demo")
        git_workspace = self.system.repos.workspace(repo, ticket["id"])
        base_tree = git(
            git_workspace.workspace_dir(ticket["id"]), "rev-parse", "origin/main^{tree}"
        )
        self.assertEqual(ticket["tree_sha"], base_tree)


if __name__ == "__main__":
    unittest.main()
