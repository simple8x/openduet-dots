"""Fail-closed acceptance of a genuine unittest text summary in CI.

The workflow must also enforce the actual Python/container exit status.
This check prevents a successful exit with zero tests, skipped/expected
failures, or an absent/malformed summary from qualifying as a green gate.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path


def passed_count(text: str) -> int:
    lines = text.splitlines()
    runs = [
        (i, re.fullmatch(r"Ran (0|[1-9][0-9]*) (test|tests) in [0-9]+(?:\.[0-9]+)?s", line))
        for i, line in enumerate(lines)
        if line.startswith("Ran ")
    ]
    if len(runs) != 1 or runs[0][1] is None:
        raise ValueError("missing, malformed, or duplicate unittest run summary")
    index, match = runs[0]
    count = int(match.group(1))
    if count < 1:
        raise ValueError("unittest ran no tests")
    if match.group(2) != ("test" if count == 1 else "tests"):
        raise ValueError("unittest summary has inconsistent test count")
    if index < 1 or lines[index - 1] != "-" * 70:
        raise ValueError("unittest summary separator is missing")
    if lines[index + 1:index + 3] != ["", "OK"]:
        raise ValueError("unittest did not report a plain OK (all tests passed, no skips)")
    if any(line.startswith(("FAIL: ", "ERROR: ", "FAILED", "UNEXPECTED SUCCESS: "))
           for line in lines):
        raise ValueError("failure or error reported in unittest log")
    return count


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("log", type=Path)
    parser.add_argument("--count-only", action="store_true")
    args = parser.parse_args()
    try:
        count = passed_count(args.log.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError) as exc:
        print(f"{args.log}: {exc}", file=sys.stderr)
        return 1
    if args.count_only:
        print(count)
    else:
        print(f"ran: {count} failures: 0 errors: 0 skipped: 0")
    return 0


if __name__ == "__main__":
    sys.exit(main())
