"""Control-plane oracle. No expected value, runner FD or verdict enters a sandbox.

An operator supplies a per-repo suite path and SHA-256. We validate and read
one bounded byte string, then execute its argv cases in separate kernel
sandboxes. The output is a *candidate observation*, never a verdict.
"""
from __future__ import annotations

import hashlib
import json
import os
import stat

MAX_SUITE = 1024 * 1024
MAX_CASES = 100
# Identity of the control-plane evaluator and launcher. Never provided to the
# candidate. A service upgrade requires evidence from the current evaluator.
def _oracle_digest():
    h = hashlib.sha256()
    for name in ("trusted.py", "isolation.py", "sandbox_init.py"):
        with open(os.path.join(os.path.dirname(__file__), name), "rb") as f:
            h.update(name.encode() + b"\0")
            h.update(f.read())
    return h.hexdigest()

ORACLE_DIGEST = _oracle_digest()

class SuiteError(ValueError):
    pass


def resolve_suite(settings, repo_name):
    spec = (settings.get("verification", {}).get("trusted_suites") or {}).get(repo_name)
    if not isinstance(spec, dict):
        raise SuiteError("no trusted suite is configured; candidate report cannot qualify")
    path, digest = spec.get("path"), spec.get("sha256")
    if not isinstance(path, str) or not os.path.isabs(path) or not isinstance(digest, str):
        raise SuiteError("trusted suite requires an absolute operator path and SHA-256")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as fh:
            st = os.fstat(fh.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o022:
                raise SuiteError("trusted suite must be a regular control-plane-owned file")
            data = fh.read(MAX_SUITE + 1)
    except OSError as exc:
        raise SuiteError("trusted suite is unreadable") from exc
    actual = hashlib.sha256(data).hexdigest()
    if len(data) > MAX_SUITE or actual != digest.lower():
        raise SuiteError("the trusted suite changed after it was pinned")
    try:
        doc = json.loads(data)
        cases = doc["cases"]
        if not isinstance(cases, list) or not 1 <= len(cases) <= MAX_CASES:
            raise ValueError("empty or oversized suite")
        names = set()
        for case in cases:
            name = case["id"]
            argv = case["argv"]
            if not isinstance(name, str) or not name or name in names:
                raise ValueError("case identity")
            names.add(name)
            if (not isinstance(argv, list) or not argv
                or not all(isinstance(x, str) and "\x00" not in x for x in argv)
                or not os.path.isabs(argv[0])):
                raise ValueError("argv requires an absolute executable")
            if not (argv[0].startswith("/usr/bin/") or argv[0].startswith("/bin/")
                    or argv[0].startswith("/usr/local/bin/")):
                raise ValueError("executable must come from the system image")
            if not isinstance(case["expected_stdout"], str):
                raise ValueError("expected_stdout must be a string")
            if type(case.get("timeout_s", 30)) is not int or not 1 <= case.get("timeout_s", 30) <= 900:
                raise ValueError("case timeout")
        return actual, cases
    except (ValueError, TypeError, KeyError) as exc:
        raise SuiteError("trusted suite is malformed: " + str(exc)[:120]) from exc


def evaluate(runner, suite, candidate_dir, out_dir, unchanged):
    digest, cases = suite
    records = []
    for index, case in enumerate(cases):
        result = runner.run(
            phase="trusted-" + str(index), workspace=candidate_dir,
            workspace_mode="ro", command=list(case["argv"]), out_dir=out_dir,
            timeout=case.get("timeout_s", 30), oracle_case=True,
        )
        observation = result.stdout
        record = {"id": case["id"], "exit": result.exit_code,
                  "output_sha256": hashlib.sha256(observation.encode()).hexdigest(),
                  "sandboxed": result.sandboxed,
                  "log": os.path.join(out_dir, "trusted-" + str(index), "run.log"),
                  "observation_log": os.path.join(out_dir, "trusted-" + str(index), "stdout.log")}
        records.append(record)
        if not result.sandboxed or not unchanged():
            return "HOLD", "trusted case source or isolation is unproven", records
        if result.timed_out or result.killed:
            return "TIMEOUT", "trusted case timed out", records
        if result.exit_code == 77:
            return "SKIP", "trusted case skipped", records
        if result.exit_code != 0 or not result.output_complete:
            return "FAIL", "trusted case failed or output exceeded limit", records
        if observation != case["expected_stdout"]:
            return "FAIL", "trusted case did not match expectation", records
        record["matched"] = True
    return "PASS", "", records
