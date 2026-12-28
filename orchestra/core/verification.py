"""Verification: the evidence that a change is good.

The contract of this module (docs/EXECUTION-CONTRACT.md, section B):

* The candidate is materialized from the Git object tree, never from an
  archive, and the manifest of the materialised directory is compared
  with the manifest of the tree before anything is tested.
* The test runs on a source that is mounted read only, with its own
  output directory.
* After every command the manifest is compared again: a harness that
  changed the source it was testing does not produce a PASS.
* PASS needs more than exit code 0: the harness has to report how many
  tests ran, how many failed and how many were skipped.  A missing
  report, a report of another tree, zero tests or a skipped test hold
  the result.
* The evidence binds the candidate sha, the tree sha, the base sha, the
  branch, the commands, the exit codes, the logs, the report and the
  policy revision and epoch.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
from typing import Any, Dict, List, Optional

from . import tree, trusted
from .store import Engine, dumps, loads, now, uid

PASS = "PASS"
FAIL = "FAIL"
SKIP = "SKIP"
TIMEOUT = "TIMEOUT"
UNKNOWN = "UNKNOWN"
HOLD = "HOLD"

BLOCKING = (FAIL, SKIP, TIMEOUT, UNKNOWN, HOLD)



def command_id(command: str) -> str:
    """The identity of a harness command."""
    return hashlib.sha256(command.encode("utf-8", "replace")).hexdigest()[:16]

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

    def report_name(self) -> str:
        settings = self.settings_provider()
        verification = settings.get("verification", {}) or {}
        return str(verification.get("report_file", "verdict.json"))

    def requires_report(self) -> bool:
        settings = self.settings_provider()
        verification = settings.get("verification", {}) or {}
        return bool(verification.get("require_report", True))

    # ----------------------------------------------------------- snapshots
    def snapshot(self, git: Any, ticket_id: str, candidate_sha: str, dest: str) -> Dict[str, Any]:
        """Materialize the exact tree of the candidate.

        Not an archive: the bytes come from the Git objects and the mode
        comes from the tree, so the directory is the tree and not what
        the attributes let an archive keep.
        """
        workspace = git.workspace_dir(ticket_id)
        try:
            manifest = tree.read_manifest(workspace, candidate_sha)
            tree.materialize_manifest(workspace, manifest, dest)
        except tree.UnsupportedObject as exc:
            return {"ok": False, "error": "unsupported object: " + str(exc)}
        except Exception as exc:
            return {"ok": False, "error": "could not materialize the candidate: " + str(exc)[:200]}
        return {"ok": True, "path": dest, "manifest": manifest}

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

    def _freeze(self, path: str, manifest: Dict[str, Dict[str, str]]) -> None:
        """The candidate snapshot is read only on the host too: nothing
        may change the reference of the evidence.

        The mode of every file stays the mode of the manifest: a file
        that may be executed keeps that bit, otherwise the source under
        test would look changed to the scan that follows.
        """
        for root, dirs, files in os.walk(path, topdown=False):
            for name in files:
                full = os.path.join(root, name)
                rel = os.path.relpath(full, path)
                mode = (manifest.get(rel) or {}).get("mode", "")
                executable = mode == tree.MODE_EXEC
                try:
                    os.chmod(full, 0o555 if executable else 0o444)
                except OSError:
                    pass
            try:
                os.chmod(root, 0o555)
            except OSError:
                pass

    def _read_report(self, path: str) -> Dict[str, Any]:
        """The report of the harness, read from the output directory.

        The file is opened without following a link: the worker may write
        in the output area of the run, so the file it leaves there can be
        a link to something else on the host.
        """
        flags = os.O_RDONLY | os.O_NONBLOCK
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        try:
            handle = os.open(path, flags)
        except FileNotFoundError:
            return {"ok": False, "error": "the harness wrote no report"}
        except OSError as exc:
            return {"ok": False, "error": "the report of the harness cannot be read: " + str(exc)[:200]}
        try:
            with os.fdopen(handle, "rb") as fh:
                info = os.fstat(fh.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_size > 1048576:
                    return {"ok": False, "error": "the harness report is not a bounded regular file"}
                raw = fh.read(1048577)
                if len(raw) > 1048576:
                    return {"ok": False, "error": "the harness report exceeds limit"}
                data = json.loads(raw)
        except Exception as exc:
            return {"ok": False, "error": "the report of the harness is corrupt: " + str(exc)[:200]}
        if not isinstance(data, dict):
            return {"ok": False, "error": "the report of the harness is not an object"}
        return {"ok": True, "report": data}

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
        report_file = self.report_name()
        require_report = self.requires_report()
        commands = self.commands_for(repo_name)
        workspace = git.workspace_dir(ticket["id"])

        verdict = UNKNOWN
        exit_codes: List[int] = []
        logs_path = ""
        detail = ""
        manifest_digest = ""
        report: Dict[str, Any] = {}
        source_read_only = False
        verified_tree = ""
        identity_error = ""
        try:
            verified_tree = tree.exact_object_identity(workspace, candidate_sha)["tree"]
        except (ValueError, UnicodeError) as exc:
            identity_error = str(exc)

        suite = None
        suite_error = ""
        try:
            suite = trusted.resolve_suite(settings, repo_name)
        except trusted.SuiteError as exc:
            suite_error = str(exc)
        source_unchanged = False
        if identity_error:
            verdict, detail = HOLD, identity_error
        elif not commands and suite is None:
            verdict = HOLD
            detail = suite_error or "the harness has no verification command configured"
        else:
            # The candidate lives outside of the run directory, so the
            # output of a run can never be mistaken for it.
            candidate_dir = os.path.join(
                os.path.dirname(os.path.dirname(run_root)), "candidates", ticket["id"]
            )
            shutil.rmtree(candidate_dir, ignore_errors=True)
            snapshot = self.snapshot(git, ticket["id"], verified_tree, candidate_dir)
            if not snapshot.get("ok"):
                verdict = HOLD
                detail = snapshot.get("error", "the snapshot failed")
            else:
                expected = snapshot.get("manifest") or {}
                manifest_digest = tree.digest(expected)
                actual = tree.scan(workspace, candidate_dir)
                delta = tree.diff(expected, actual)
                if any(delta.values()):
                    verdict = HOLD
                    detail = (
                        "the materialised candidate does not match the tree: " + dumps(delta)[:400]
                    )
                else:
                    self._freeze(candidate_dir, expected)
                    source_read_only = True
                    source_unchanged = True
                    out_dir = os.path.join(run_root, "verify")
                    os.makedirs(out_dir, exist_ok=True)
                    verdict = PASS
                    for index, command in enumerate(commands):
                        # Every command gets a fresh output area, so a
                        # report of an earlier command can never be used.
                        run = self.runner.run(
                            phase="verify-" + str(index),
                            workspace=candidate_dir,
                            workspace_mode="ro",
                            command=["/bin/sh", "-lc", command],
                            out_dir=out_dir,
                            timeout=timeout,
                            env_extra={
                                "TEST_COMMAND": command,
                                "TEST_TREE": verified_tree,
                                "TEST_INDEX": str(index),
                                "ORCHESTRA_REPORT": "/out/" + report_file,
                                "ORCHESTRA_TREE": verified_tree,
                                "ORCHESTRA_COMMAND": command_id(command),
                                "ORCHESTRA_INDEX": str(index),
                                "TMPDIR": "/tmp",
                                "HOME": "/tmp",
                            },
                        )
                        logs_path = os.path.join(out_dir, "verify-" + str(index), "run.log")
                        code = run.exit_code if run.exit_code is not None else -1
                        exit_codes.append(code)
                        if not run.sandboxed:
                            source_read_only = False
                            verdict, detail = HOLD, "the candidate harness was not sandboxed"
                            break
                        if run.timed_out:
                            verdict = TIMEOUT
                            detail = "the test timed out: " + command
                            break
                        # The source under test must still be the same tree.
                        after = tree.scan(workspace, candidate_dir)
                        changed = tree.diff(expected, after)
                        if any(changed.values()):
                            source_unchanged = False
                            verdict = HOLD
                            detail = (
                                "the test changed the source it was testing: " + command
                            )
                            break
                        if code in skip_codes:
                            verdict = SKIP
                            detail = "the test skipped itself: " + command
                            break
                        if code != 0:
                            verdict = FAIL
                            detail = (
                                "the test failed with exit code " + str(code) + ": " + command
                                + ". The source under test is read only: the harness command "
                                "must not write into it, it writes its output into /out."
                            )
                            break
                        if require_report:
                            report_path = os.path.join(run.out_dir, report_file)
                            read = self._read_report(report_path)
                            if not read.get("ok"):
                                verdict = HOLD
                                detail = read.get("error", "the harness wrote no report")
                                break
                            rep = read["report"]
                            if (
                                str(rep.get("tree", "")) != verified_tree
                                or str(rep.get("command", "")) != command_id(command)
                                or type(rep.get("index")) is not int or rep.get("index") != index
                            ):
                                verdict = HOLD
                                detail = "the report of the harness does not belong to this test"
                                break
                            try:
                                tests = int(rep.get("tests", 0))
                                failed = int(rep.get("failed", 0))
                                skipped = int(rep.get("skipped", 0))
                            except (TypeError, ValueError):
                                verdict = HOLD
                                detail = "the report of the harness is malformed"
                                break
                            report = {
                                "tests": tests,
                                "failed": failed,
                                "skipped": skipped,
                                "command": command,
                                "index": index,
                            }
                            if tests <= 0 or failed < 0 or skipped < 0:
                                verdict = HOLD
                                detail = "the harness ran no test: " + command
                                break
                            if failed > 0:
                                verdict = FAIL
                                detail = "the harness reported failing tests: " + command
                                break
                            if skipped > 0:
                                verdict = SKIP
                                detail = "the harness skipped a test: " + command
                                break

        # Candidate-generated reports above may lower verdict, never raise it.
        # Only the control-plane oracle decides PASS from observed behavior.
        if verdict == PASS:
            if suite is None:
                verdict, detail = HOLD, suite_error
            else:
                def unchanged():
                    nonlocal source_unchanged
                    source_unchanged = not any(tree.diff(expected, tree.scan(workspace, candidate_dir)).values())
                    return source_unchanged
                try:
                    verdict, detail, cases = trusted.evaluate(
                        self.runner, suite, candidate_dir, out_dir, unchanged
                    )
                    report["trusted"] = {"version": 1, "suite_sha256": suite[0], "oracle_sha256": trusted.ORACLE_DIGEST,
                                         "cases": cases, "verdict": verdict}
                except Exception as exc:
                    verdict, detail = HOLD, "trusted oracle could not run: " + str(exc)[:200]

        evidence = {
            "id": uid("ev"),
            "ticket_id": ticket["id"],
            "verdict": verdict,
            "candidate_sha": candidate_sha,
            "tree_sha": verified_tree,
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
            "snapshot_digest": manifest_digest,
            "source_unchanged": source_unchanged,
            "source_read_only": source_read_only,
            "report": report,
            "immutable": source_read_only,
            "created_at": now(),
        }
        self._persist(evidence)
        return evidence

    def _persist(self, evidence: Dict[str, Any]) -> None:
        def _w(conn):
            conn.execute(
                "INSERT INTO evidence(id, ticket_id, verdict, candidate_sha, tree_sha, base_sha, "
                "branch, repo, test_commands, exit_codes, logs_path, policy_revision, epoch, "
                "reviewer_verdict, detail, snapshot_digest, source_unchanged, source_read_only, "
                "report, created_at) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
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
                    dumps(evidence.get("report", {})), evidence["created_at"],
                ),
            )

        self.engine.write(_w)

    def get(self, evidence_id: str) -> Optional[Dict[str, Any]]:
        row = self.engine.row("SELECT * FROM evidence WHERE id=?", (evidence_id,))
        if row:
            row["test_commands"] = loads(row.get("test_commands"), [])
            row["exit_codes"] = loads(row.get("exit_codes"), [])
            row["report"] = loads(row.get("report"), {})
        return row

    def bind_commit(self, evidence_id: str, commit_sha: str, *, git: Any, ticket_id: str) -> bool:
        """Bind a PASS to the exact commit carrying the verified tree and base.

        Do not relabel an old evidence row, a failed test, or a different
        already-bound candidate; approval must rely on the same identity.
        """
        try:
            obj = tree.exact_object_identity(git.workspace_dir(ticket_id), commit_sha)
        except (ValueError, UnicodeError):
            return False
        if obj["kind"] != "commit":
            return False

        def _w(conn):
            row = conn.execute("SELECT * FROM evidence WHERE id=? AND ticket_id=?",
                               (evidence_id, ticket_id)).fetchone()
            if (not row or row["verdict"] != PASS or row["tree_sha"] != obj["tree"]
                    or obj["parents"] != [row["base_sha"]]
                    or row["candidate_sha"] not in (row["tree_sha"], commit_sha)):
                return False
            updated = conn.execute(
                "UPDATE evidence SET candidate_sha=? WHERE id=? AND ticket_id=? "
                "AND candidate_sha=? AND tree_sha=? AND verdict=?",
                (commit_sha, evidence_id, ticket_id, row["candidate_sha"], obj["tree"], PASS),
            )
            return updated.rowcount == 1

        return self.engine.write(_w)
