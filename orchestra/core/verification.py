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

        if not commands:
            detail = "the harness has no verification command configured"
        else:
            snapshot_dir = os.path.join(run_root, "snapshot")
            shutil.rmtree(snapshot_dir, ignore_errors=True)
            snapshot = self.snapshot(git, ticket["id"], candidate_sha, snapshot_dir)
            if not snapshot.get("ok"):
                detail = snapshot.get("error", "the snapshot failed")
            else:
                isolation = settings.get("isolation", {}) or {}
                worker_uid = int(isolation.get("worker_uid", 1000))
                self._chown(snapshot_dir, worker_uid, worker_uid)
                os.makedirs(os.path.join(snapshot_dir, ".tmp"), exist_ok=True)
                self._chown(os.path.join(snapshot_dir, ".tmp"), worker_uid, worker_uid)
                verdict = PASS
                for index, command in enumerate(commands):
                    run = self.runner.run(
                        phase="verify-" + str(index),
                        workspace=snapshot_dir,
                        command=["/bin/sh", "-lc", command],
                        out_dir=run_root,
                        timeout=timeout,
                        env_extra={"TEST_COMMAND": command},
                    )
                    logs_path = os.path.join(run_root, "verify-" + str(index), "run.log")
                    code = run.exit_code if run.exit_code is not None else -1
                    exit_codes.append(code)
                    if run.timed_out:
                        verdict = TIMEOUT
                        detail = "the test timed out: " + command
                        break
                    if code in skip_codes:
                        verdict = SKIP
                        detail = "the test skipped itself: " + command
                        break
                    if code != 0:
                        verdict = FAIL
                        detail = "the test failed with exit code " + str(code) + ": " + command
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
            "created_at": now(),
        }
        self._persist(evidence)
        return evidence

    def _persist(self, evidence: Dict[str, Any]) -> None:
        def _w(conn):
            conn.execute(
                "INSERT INTO evidence(id, ticket_id, verdict, candidate_sha, tree_sha, base_sha, "
                "branch, repo, test_commands, exit_codes, logs_path, policy_revision, epoch, "
                "reviewer_verdict, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    evidence["id"], evidence["ticket_id"], evidence["verdict"],
                    evidence["candidate_sha"], evidence["tree_sha"], evidence["base_sha"],
                    evidence["branch"], evidence["repo"], dumps(evidence["test_commands"]),
                    dumps(evidence["exit_codes"]), evidence["logs_path"],
                    evidence["policy_revision"], evidence["epoch"],
                    evidence["reviewer_verdict"], evidence["created_at"],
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
