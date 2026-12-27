"""Verification: the evidence that a change is good.

Rules:

* The test command comes from the harness, never from the agent.  The
  agent may run whatever it wants while it works, but only the harness
  command counts as evidence.
* The test runs on an immutable snapshot: the tree of the exact candidate
  commit, extracted with git archive.  Nothing can change under the test.
* The evidence binds the candidate sha, the tree sha, the base sha, the
  branch, the command, the exit codes and the logs.
* Only PASS opens the door.  FAIL, SKIP, TIMEOUT and UNKNOWN all block the
  commit, the push and the pull request.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import tarfile
from typing import Any, Dict, List, Optional

from .store import Engine, dumps, loads, now, uid

PASS = "PASS"
FAIL = "FAIL"
SKIP = "SKIP"
TIMEOUT = "TIMEOUT"
UNKNOWN = "UNKNOWN"


class Verifier:
    def __init__(self, engine: Engine, settings_provider: Any, runner: Any):
        self.engine = engine
        self.settings_provider = settings_provider
        self.runner = runner

    # -------------------------------------------------------------- config
    def commands_for(self, repo_name: str) -> List[str]:
        settings = self.settings_provider()
        verification = settings.get("verification", {}) or {}
        per_repo = verification.get("per_repo", {}) or {}
        commands = per_repo.get(repo_name) or verification.get("commands") or []
        return [str(c) for c in commands]

    # ----------------------------------------------------------- snapshots
    def snapshot(self, git: Any, ticket_id: str, candidate_sha: str, dest: str) -> Dict[str, Any]:
        """Extract the exact tree of the candidate commit.  No .git, no
        history, no other branch: the test sees what the commit contains."""
        os.makedirs(dest, exist_ok=True)
        workspace = git.workspace_dir(ticket_id)
        try:
            archive = subprocess.run(
                ["git", "-C", workspace, "archive", "--format=tar", candidate_sha],
                capture_output=True,
                timeout=300,
            )
        except Exception as exc:
            return {"ok": False, "error": "could not archive the candidate: " + str(exc)[:200]}
        if archive.returncode != 0:
            return {
                "ok": False,
                "error": (archive.stderr or b"").decode("utf-8", "replace")[-300:],
            }
        try:
            with tarfile.open(fileobj=__import__("io").BytesIO(archive.stdout)) as tar:
                tar.extractall(dest)
        except Exception as exc:
            return {"ok": False, "error": "could not extract the snapshot: " + str(exc)[:200]}
        return {"ok": True, "path": dest}

    def manifest_digest(self, path: str) -> str:
        """A digest of the content of a tree.

        It binds the evidence to the exact bytes that were tested: the
        same tree always gives the same digest."""
        import hashlib

        digest = hashlib.sha256()
        for root, dirs, files in os.walk(path):
            dirs[:] = sorted(d for d in dirs if d != ".git")
            for name in sorted(files):
                full = os.path.join(root, name)
                rel = os.path.relpath(full, path)
                digest.update(rel.encode("utf-8", "replace"))
                digest.update(b"\0")
                if os.path.islink(full):
                    digest.update(b"L" + os.readlink(full).encode("utf-8", "replace"))
                else:
                    try:
                        with open(full, "rb") as fh:
                            digest.update(hashlib.sha256(fh.read()).digest())
                    except OSError:
                        digest.update(b"?")
                digest.update(b"\n")
        return digest.hexdigest()

    def _freeze(self, path: str) -> None:
        """The candidate snapshot is read only on the host too: nothing
        may change the reference of the evidence."""
        for root, dirs, files in os.walk(path, topdown=False):
            for name in files:
                try:
                    os.chmod(os.path.join(root, name), 0o444)
                except OSError:
                    pass
            try:
                os.chmod(root, 0o555)
            except OSError:
                pass

    def _chown(self, path: str, uid: int, gid: int) -> None:
        if os.geteuid() != 0:
            return
        for root, dirs, files in os.walk(path):
            for name in dirs + files:
                try:
                    os.chown(os.path.join(root, name), uid, gid)
                except OSError:
                    pass
        try:
            os.chown(path, uid, gid)
        except OSError:
            pass

    # ------------------------------------------------------------- verify
    def verify(
        self,
        ticket: Dict[str, Any],
        git: Any,
        candidate_sha: str,
        base_sha: str,
        branch: str,
        run_root: str,
        epoch: int,
        policy_revision: int,
        repo_name: str = "",
    ) -> Dict[str, Any]:
        settings = self.settings_provider()
        verification = settings.get("verification", {}) or {}
        timeout = int(verification.get("timeout_s", 900))
        skip_codes = set(int(c) for c in verification.get("skip_exit_codes", [77]))
        commands = self.commands_for(repo_name)
        verdict = UNKNOWN
        exit_codes: List[int] = []
        logs_path = ""
        detail = ""

        snapshot_digest = ""
        source_unchanged = True
        if not commands:
            detail = "the harness has no verification command configured"
        else:
            # The candidate is extracted once, outside the run directory,
            # and never written again: it is the immutable reference of
            # the evidence.
            candidate_dir = os.path.join(
                os.path.dirname(os.path.dirname(run_root)), "candidates", ticket["id"]
            )
            shutil.rmtree(candidate_dir, ignore_errors=True)
            snapshot = self.snapshot(git, ticket["id"], candidate_sha, candidate_dir)
            if not snapshot.get("ok"):
                detail = snapshot.get("error", "the snapshot failed")
            else:
                snapshot_digest = self.manifest_digest(candidate_dir)
                self._freeze(candidate_dir)
                worker_uid = self.runner.outer_uid()
                out_tmp = os.path.join(run_root, "tmp")
                os.makedirs(out_tmp, exist_ok=True)
                self._chown(out_tmp, worker_uid, worker_uid)
                verdict = PASS
                source_unchanged = True
                for index, command in enumerate(commands):
                    # The source under test is mounted READ ONLY.  The
                    # harness cannot change the candidate it is testing,
                    # not even inside a single command.  The output goes
                    # to a separate writable directory.
                    run = self.runner.run(
                        phase="verify-" + str(index),
                        workspace=candidate_dir,
                        workspace_mode="ro",
                        command=["/bin/sh", "-lc", command],
                        out_dir=run_root,
                        timeout=timeout,
                        env_extra={
                            "TEST_COMMAND": command,
                            "TMPDIR": "/out/tmp",
                            "HOME": "/out/tmp",
                        },
                    )
                    logs_path = os.path.join(run_root, "verify-" + str(index), "run.log")
                    code = run.exit_code if run.exit_code is not None else -1
                    exit_codes.append(code)
                    if run.timed_out:
                        verdict = TIMEOUT
                        detail = "the test timed out: " + command
                        break
                    # The acceptance is not only the exit code: the source
                    # must still be the same tree after the run.
                    if self.manifest_digest(candidate_dir) != snapshot_digest:
                        source_unchanged = False
                        verdict = FAIL
                        detail = "the test changed the source it was testing: " + command
                        break
                    if code in skip_codes:
                        verdict = SKIP
                        detail = "the test skipped itself: " + command
                        break
                    if code != 0:
                        verdict = FAIL
                        detail = (
                            "the test failed with exit code " + str(code) + ": " + command
                            + ". The source under test is read only: the harness command must "
                            "not write into it, it writes its output into /out."
                        )
                        break

        evidence = {
            "id": uid("ev"),
            "ticket_id": ticket["id"],
            "verdict": verdict,
            "candidate_sha": candidate_sha,
            "tree_sha": ticket.get("tree_sha", "") or candidate_sha,
            "base_sha": base_sha,
            "branch": branch,
            "repo": repo_name,
            "test_commands": commands,
            "exit_codes": exit_codes,
            "logs_path": logs_path,
            "policy_revision": policy_revision,
            "epoch": epoch,
            "reviewer_verdict": "pending",
            "detail": detail,
            "snapshot_digest": snapshot_digest,
            "source_unchanged": source_unchanged,
            "source_read_only": True,
            "immutable": source_unchanged,
            "created_at": now(),
        }
        self._persist(evidence)
        return evidence

    def _persist(self, evidence: Dict[str, Any]) -> None:
        def _w(conn):
            conn.execute(
                "INSERT INTO evidence(id, ticket_id, verdict, candidate_sha, tree_sha, base_sha, "
                "branch, repo, test_commands, exit_codes, logs_path, policy_revision, epoch, "
                "reviewer_verdict, detail, snapshot_digest, source_unchanged, source_read_only, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    evidence["id"], evidence["ticket_id"], evidence["verdict"],
                    evidence["candidate_sha"], evidence["tree_sha"], evidence["base_sha"],
                    evidence["branch"], evidence["repo"], dumps(evidence["test_commands"]),
                    dumps(evidence["exit_codes"]), evidence["logs_path"],
                    evidence["policy_revision"], evidence["epoch"],
                    evidence["reviewer_verdict"], evidence.get("detail", ""),
                    evidence.get("snapshot_digest", ""),
                    1 if evidence.get("source_unchanged", True) else 0,
                    1 if evidence.get("source_read_only", False) else 0,
                    evidence["created_at"],
                ),
            )

        self.engine.write(_w)

    def get(self, evidence_id: str) -> Optional[Dict[str, Any]]:
        row = self.engine.row("SELECT * FROM evidence WHERE id=?", (evidence_id,))
        if row:
            row["test_commands"] = loads(row.get("test_commands"), [])
            row["exit_codes"] = loads(row.get("exit_codes"), [])
        return row

    def bind_commit(self, evidence_id: str, commit_sha: str) -> None:
        """The commit that carries the verified tree.

        The evidence was created for a tree; the commit is created from that
        exact tree afterwards.  Binding the two makes the chain
        tree -> commit -> approval -> push verifiable."""
        def _w(conn):
            conn.execute("UPDATE evidence SET candidate_sha=? WHERE id=?", (commit_sha, evidence_id))

        self.engine.write(_w)
