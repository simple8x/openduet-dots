"""Policy layer: mode, rules, budgets, worker and git policy.

The settings block is the only place where behaviour is configured.  It is
stored in the database so it can be changed on a running VPS without a
deploy.
"""

from __future__ import annotations

import copy
from typing import Any, Dict, List

DEFAULT_SETTINGS: Dict[str, Any] = {
    # observe -> the agent only records decisions; auto -> it acts.
    "mode": "observe",
    # hard limit on how much human attention the agent may take.
    "reply_word_limit": 60,
    "max_questions_per_reply": 1,
    "channel_reply_limits": {"chat": 60, "email": 120},
    # budgets and concurrency
    "heartbeat_interval_s": 60,
    "budget_per_hour_usd": 5.0,
    "max_tasks_per_hour": 30,
    "max_workers": 3,
    # supervision
    "progress_timeout_s": 900,
    "max_attempts": 3,
    "retry_backoff_s": 30,
    "lease_seconds": 900,
    # safety
    "risky_actions_require_approval": True,
    "allowed_senders": [],
    "never_merge": True,
    "never_auto_merge": True,
    "never_close_issues": True,
    "proactive_requires_rule": True,
    # worker behaviour
    "worker": {
        "max_turns": 24,
        "command_timeout_s": 120,
        "clone_timeout_s": 300,
        "process_timeout_s": 1800,
        "max_output_chars": 12000,
        "allow_network": True,
    },
    # git behaviour
    "git": {
        "author_name": "Orchestra Agent",
        "author_email": "agent@orchestra.local",
        "branch_prefix": "agent/",
        "push": True,
        "open_pr": True,
        "require_approval_before_push": True,
        "require_approval_before_merge": True,
        "base_branch": "",
        "commit_message_prefix": "",
        "allow_push_on_failed_tests": False,
    },
    # research behaviour
    "research": {
        "provider": "auto",
        "max_results": 8,
        "cache_ttl_s": 86400,
        "output_dir": "research",
        "tavily_key_env": "TAVILY_API_KEY",
        "serper_key_env": "SERPER_API_KEY",
        "brave_key_env": "BRAVE_API_KEY",
    },
    # daemon and server
    "daemon": {
        "poll_interval_s": 2.0,
        "tick_every_s": 15.0,
        "log_level": "INFO",
        "async_workers": True,
    },
    "server": {
        "host": "127.0.0.1",
        "port": 8787,
        "token_env": "ORCHESTRA_API_TOKEN",
        "allow_unauthenticated_reads": False,
    },
    "model_routing": {
        "router": {"model": "small", "effort": "low"},
        "worker": {"model": "large", "effort": "high"},
    },
}



DEFAULT_SETTINGS_EXTRA = {
    "isolation": {
        # auto    use the kernel sandbox; if the kernel cannot provide the
        #         namespaces the run FAILS, it never falls back to a local
        #         run without isolation
        # strict  the kernel sandbox is required, same fail closed rule
        # local   no namespaces at all; needs ORCHESTRA_ALLOW_UNSANDBOXED=1
        #         in the environment, development only
        "mode": "auto",
        "worker_uid": 1000,
        "network": "deny",
        "kill_process_tree": True,
    },
    "verification": {
        # The harness decides the test command.  The agent never chooses it.
        "commands": [],
        "per_repo": {},
        "trusted_suites": {},
        "timeout_s": 900,
        "required": True,
        "skip_exit_codes": [77],
        # The harness has to report what it ran: the file name inside the
        # output directory of the run.  Without that report there is no
        # evidence and the result is held.
        "report_file": "verdict.json",
        "require_report": True,
    },
    "approval": {
        "require_for_push": True,
        "require_for_pull_request": True,
        "ttl_s": 3600,
        "allowed_approvers": [],
    },
}


DEFAULT_RULES: List[Dict[str, Any]] = [
    {
        "name": "explicit-request-from-listed-author",
        "enabled": True,
        "fast_table": {"author_listed": 1, "mentions_agent": 1},
        "intent": "A listed team member explicitly asks the agent for a change.",
        "requires_quotes": ["discussion", "specific_change", "settled_direction"],
    },
    {
        "name": "inferred-change-with-strong-signal",
        "enabled": True,
        "fast_table": {"author_listed": 1, "mentions_agent": 0},
        "intent": "A listed team member describes a concrete defect with a concrete target.",
        "requires_quotes": ["discussion", "specific_change", "settled_direction"],
    },
    {
        "name": "preference-or-opinion-is-not-a-request",
        "enabled": True,
        "fast_table": {"author_listed": 1},
        "intent": "Vague preference or design opinion without a settled target: ignore.",
        "is_ignore": True,
    },
    {
        "name": "unlisted-author-is-not-a-request",
        "enabled": True,
        "fast_table": {"author_listed": 0},
        "intent": "Sender is not on the team list: ignore, do not start work.",
        "is_ignore": True,
    },
]


def default_settings() -> Dict[str, Any]:
    merged = copy.deepcopy(DEFAULT_SETTINGS)
    merged.update(copy.deepcopy(DEFAULT_SETTINGS_EXTRA))
    return merged


def default_rules() -> List[Dict[str, Any]]:
    return copy.deepcopy(DEFAULT_RULES)
