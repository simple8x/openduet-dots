"""Command line entry point.

    python -m orchestra.cli init
    python -m orchestra.cli ingest --author ana --body "..." --mentions
    python -m orchestra.cli tick
    python -m orchestra.cli mode auto
    python -m orchestra.cli task add "fix the failing test" --repo myrepo --kind code
    python -m orchestra.cli repo add myrepo git@github.com:me/myrepo.git --branch main
    python -m orchestra.cli schedule add nightly "0 2 * * *" --goal "check upstream releases"
    python -m orchestra.cli serve --data /var/lib/orchestra
    python -m orchestra.cli approve <id> | deny <id>
    python -m orchestra.cli space | tickets | audit | replies | doctor
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any, Dict, List

from .core.store import dumps, loads
from .core.system import System


def _system(args: argparse.Namespace) -> System:
    return System(data_dir=args.data)


def cmd_environment(args: argparse.Namespace) -> int:
    from .core.environment import diagnose
    print(json.dumps(diagnose(), sort_keys=True))
    return 0  # diagnostics, not an authorization or execution gate


def cmd_init(args: argparse.Namespace) -> int:
    system = _system(args)
    system.seed_space()
    system.ensure_source("chat")
    system.engine.write(
        lambda conn: system.engine.log(conn, "human", "system.init", {"data_dir": system.data_dir})
    )
    print("initialised:", system.data_dir)
    print("mode:", system.mode())
    print("provider:", system.model.name, "| search:", system.researcher.provider_name())
    return 0


def cmd_ingest(args: argparse.Namespace) -> int:
    system = _system(args)
    source = system.ensure_source(args.source)
    event_id = system.router.ingest(
        source_id=source,
        thread_key=args.thread,
        author=args.author,
        body=args.body,
        author_listed=not args.not_listed,
        mentions_agent=args.mentions,
        title=args.thread,
    )
    print("event:", event_id)
    return 0


def cmd_tick(args: argparse.Namespace) -> int:
    system = _system(args)
    print(dumps(system.tick()))
    print(dumps(system.scheduler.run_due()))
    return 0


def cmd_watchdog(args: argparse.Namespace) -> int:
    system = _system(args)
    print(dumps(system.watchdog.sweep()))
    return 0


def cmd_mode(args: argparse.Namespace) -> int:
    system = _system(args)
    system.set_mode(args.mode)
    print("mode:", system.mode())
    return 0


def cmd_approve_real(args: argparse.Namespace) -> int:
    system = _system(args)
    ticket = system.approvals.decide(args.id, args.decision == "approve", note=args.note or "")
    print("ticket:", ticket)
    return 0


def cmd_space(args: argparse.Namespace) -> int:
    system = _system(args)
    for row in system.space.read(args.section):
        print("[" + row["section"] + "] " + row["title"])
        print("   " + row["content"].replace("\n", "\n   "))
    return 0


def cmd_tickets(args: argparse.Namespace) -> int:
    system = _system(args)
    for row in system.engine.rows("SELECT * FROM tickets ORDER BY created_at DESC LIMIT 50"):
        print(row["id"], row["status"], "[" + row["kind"] + "]", "|", row["goal"][:80])
        mandate = loads(row["mandate"], {}) or {}
        if args.verbose:
            print("   quotes:", dumps(mandate.get("quotes", {})))
    return 0


def cmd_audit(args: argparse.Namespace) -> int:
    system = _system(args)
    for row in reversed(system.engine.audit_rows(args.n)):
        print(row["actor"], "|", row["action"], "|", row["detail"][:300])
    return 0


def cmd_replies(args: argparse.Namespace) -> int:
    system = _system(args)
    path = os.path.join(system.data_dir, "replies.jsonl")
    if not os.path.exists(path):
        print("no replies yet")
        return 0
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            print(rec["kind"], "|", rec["thread_id"], "|", rec["text"])
    return 0


def cmd_task(args: argparse.Namespace) -> int:
    system = _system(args)
    if args.action == "add":
        result = system.router.create_task(
            goal=args.goal,
            kind=args.kind,
            repo=args.repo or "",
            source=args.source,
            thread=args.thread or "",
            author=args.author,
            quoted=args.quoted or "",
        )
        print(dumps(result))
    elif args.action == "list":
        for row in system.engine.rows(
            "SELECT id, status, kind, repo_id, goal, created_at FROM tickets ORDER BY created_at DESC LIMIT 50"
        ):
            print(row["id"], row["status"], "[" + row["kind"] + "]", row["goal"][:90])
    elif args.action == "show":
        row = system.engine.row("SELECT * FROM tickets WHERE id=?", (args.id,))
        if not row:
            print("not found")
            return 1
        row["mandate"] = loads(row.get("mandate"), {})
        print(dumps(row))
        print(dumps(system.engine.rows("SELECT * FROM artifacts WHERE ticket_id=?", (args.id,))))
    return 0


def cmd_repo(args: argparse.Namespace) -> int:
    system = _system(args)
    if args.action == "add":
        row = system.repos.add(
            name=args.name,
            url=args.url,
            provider=args.provider or "",
            default_branch=args.branch,
            token_env=args.token_env or "",
            ssh_key_path=args.ssh_key or "",
        )
        print("repo:", row["name"], row["provider"], row["url"])
    elif args.action == "list":
        for row in system.repos.list():
            print(row["name"], "|", row["provider"], "|", row["url"], "| branch", row["default_branch"])
    return 0


def cmd_schedule(args: argparse.Namespace) -> int:
    system = _system(args)
    if args.action == "add":
        sid = system.scheduler.add(
            name=args.name,
            cron=args.cron,
            kind=args.kind,
            goal=args.goal or args.name,
            repo=args.repo or "",
            thread=args.thread or "",
        )
        print("schedule:", sid)
    elif args.action == "list":
        for row in system.scheduler.list():
            print(row["id"], row["name"], "|", row["cron"], "|", row["kind"], "| next", row["next_run"])
    elif args.action == "rm":
        system.scheduler.remove(args.id)
        print("removed", args.id)
    elif args.action == "enable":
        system.scheduler.set_enabled(args.id, True)
        print("enabled", args.id)
    elif args.action == "disable":
        system.scheduler.set_enabled(args.id, False)
        print("disabled", args.id)
    return 0


def cmd_serve(args: argparse.Namespace) -> int:
    from .core.daemon import run

    system = _system(args)
    return run(system, serve=not args.no_api, once=args.once)


def cmd_doctor(args: argparse.Namespace) -> int:
    system = _system(args)
    settings = system.settings()
    checks = []
    checks.append(("python", sys.version.split()[0]))
    try:
        import subprocess

        git_version = subprocess.run(["git", "--version"], capture_output=True, text=True).stdout.strip()
    except Exception:
        git_version = "MISSING"
    checks.append(("git", git_version))
    checks.append(("llm provider", system.model.name))
    checks.append(("search provider", system.researcher.provider_name()))
    checks.append(("api token", "set" if os.environ.get("ORCHESTRA_API_TOKEN") else "MISSING"))
    checks.append(("mode", system.mode()))
    checks.append(("data dir", system.data_dir))
    checks.append(("repos", str(len(system.repos.list()))))
    checks.append(("schedules", str(len(system.scheduler.list()))))
    for name, value in checks:
        print(f"{name:16} {value}")
    return 0


def cmd_demo(args: argparse.Namespace) -> int:
    """The scenario the design is built for: several messages, one real job."""
    system = System(data_dir=args.data)
    system.seed_space()
    settings = system.settings()
    settings["daemon"]["async_workers"] = False
    system.set_settings(daemon=settings["daemon"])
    source = system.ensure_source("chat")
    thread = "settings-page"

    messages = [
        ("ana", True, False, "Trang cài đặt có nút lưu nhân biết, đổi thành Save thôi"),
        ("ban", True, False, "Có thể app hiện số chưa đọc như app khác không"),
        ("cua", True, False, "Banner này trông khác các card khác"),
        ("dac", False, True, "Agent, đổi nút lưu thành Save ngay"),
        ("e", True, True, "hãy đổi nút lưu trang cài đặt thành Save"),
    ]
    for author, listed, mentions, body in messages:
        system.router.ingest(
            source_id=source,
            thread_key=thread,
            author=author,
            body=body,
            author_listed=listed,
            mentions_agent=mentions,
            title="Settings page",
        )

    print("== observe mode (default) ==")
    print(dumps(system.tick()))
    for row in system.space.read("review"):
        print("  -", row["title"])

    system.set_mode("auto")
    print("== auto mode ==")
    print(dumps(system.tick()))
    path = os.path.join(system.data_dir, "replies.jsonl")
    if os.path.exists(path):
        print("replies:")
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                rec = json.loads(line)
                print("  -", rec["text"])
    print("tasks:")
    for row in system.engine.rows("SELECT id, status, kind, goal FROM tickets"):
        print("  -", row["id"], row["status"], row["kind"], "|", row["goal"])
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="orchestra", description="Always-on AI orchestration core")
    parser.add_argument("--data", default="data", help="data directory (default: data)")
    sub = parser.add_subparsers(dest="cmd", required=True)

    sub.add_parser("environment").set_defaults(func=cmd_environment)
    sub.add_parser("init").set_defaults(func=cmd_init)

    p = sub.add_parser("ingest")
    p.add_argument("--source", default="chat")
    p.add_argument("--thread", default="general")
    p.add_argument("--author", required=True)
    p.add_argument("--body", required=True)
    p.add_argument("--not-listed", action="store_true")
    p.add_argument("--mentions", action="store_true")
    p.set_defaults(func=cmd_ingest)

    sub.add_parser("tick").set_defaults(func=cmd_tick)
    sub.add_parser("watchdog").set_defaults(func=cmd_watchdog)

    p = sub.add_parser("mode")
    p.add_argument("mode", choices=["observe", "auto"])
    p.set_defaults(func=cmd_mode)

    p = sub.add_parser("approve")
    p.add_argument("id")
    p.add_argument("--note", default="")
    p.set_defaults(func=cmd_approve_real, decision="approve")

    p = sub.add_parser("deny")
    p.add_argument("id")
    p.add_argument("--note", default="")
    p.set_defaults(func=cmd_approve_real, decision="deny")

    p = sub.add_parser("space")
    p.add_argument("--section", default=None)
    p.set_defaults(func=cmd_space)

    p = sub.add_parser("tickets")
    p.add_argument("-v", "--verbose", action="store_true")
    p.set_defaults(func=cmd_tickets)

    p = sub.add_parser("audit")
    p.add_argument("-n", type=int, default=40)
    p.set_defaults(func=cmd_audit)

    sub.add_parser("replies").set_defaults(func=cmd_replies)

    p = sub.add_parser("task")
    p.add_argument("action", choices=["add", "list", "show"])
    p.add_argument("goal", nargs="?", default="")
    p.add_argument("--kind", default="code", choices=["code", "research", "ops"])
    p.add_argument("--repo", default="")
    p.add_argument("--source", default="cli")
    p.add_argument("--thread", default="")
    p.add_argument("--author", default="human")
    p.add_argument("--quoted", default="")
    p.add_argument("--id", default="")
    p.set_defaults(func=cmd_task)

    p = sub.add_parser("repo")
    p.add_argument("action", choices=["add", "list"])
    p.add_argument("name", nargs="?", default="")
    p.add_argument("url", nargs="?", default="")
    p.add_argument("--provider", default="")
    p.add_argument("--branch", default="main")
    p.add_argument("--token-env", default="")
    p.add_argument("--ssh-key", default="")
    p.set_defaults(func=cmd_repo)

    p = sub.add_parser("schedule")
    p.add_argument("action", choices=["add", "list", "rm", "enable", "disable"])
    p.add_argument("name", nargs="?", default="")
    p.add_argument("cron", nargs="?", default="")
    p.add_argument("--goal", default="")
    p.add_argument("--kind", default="code")
    p.add_argument("--repo", default="")
    p.add_argument("--thread", default="")
    p.add_argument("--id", default="")
    p.set_defaults(func=cmd_schedule)

    p = sub.add_parser("serve")
    p.add_argument("--no-api", action="store_true")
    p.add_argument("--once", action="store_true")
    p.set_defaults(func=cmd_serve)

    sub.add_parser("doctor").set_defaults(func=cmd_doctor)
    sub.add_parser("demo").set_defaults(func=cmd_demo)
    return parser


def main(argv: List[str] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
