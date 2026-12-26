"""The daemon: the always-on loop.

    every tick:
        router pass (pass-through + admission)
        scheduled tasks that are due
        idle workers the supervisor released
        watchdog sweep (progress, drift, kill switch)
        heartbeat

The HTTP API runs in the same process so a VPS only needs one unit.
"""

from __future__ import annotations

import signal
import sys
import time
from typing import Any, Dict

from .api import ApiServer
from .system import System


def run(system: System, serve: bool = True, once: bool = False) -> int:
    settings = system.settings()
    daemon_settings = settings.get("daemon", {})
    tick_every = float(daemon_settings.get("tick_every_s", 15))
    api = None
    if serve:
        api = ApiServer(system)
        api.start()
        print("api listening on http://%s:%d" % (api.host, api.port))

    stopping = {"flag": False}

    def _stop(signum: int, frame: Any) -> None:
        stopping["flag"] = True
        print("received signal", signum, "- shutting down")

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    if once:
        _cycle(system)
        return 0

    print("orchestra daemon started (mode=%s, provider=%s)" % (system.mode(), system.model.name))
    last_heartbeat = 0.0
    while not stopping["flag"]:
        started = time.time()
        try:
            _cycle(system)
        except Exception as exc:  # pragma: no cover - the daemon must not die
            print("cycle error:", exc, file=sys.stderr)
        if time.time() - last_heartbeat > float(daemon_settings.get("heartbeat_interval_s", 60)):
            system.heartbeat()
            last_heartbeat = time.time()
        elapsed = time.time() - started
        time.sleep(max(0.5, tick_every - elapsed))
    if api:
        api.stop()
    return 0


def _cycle(system: System) -> Dict[str, Any]:
    summary = system.tick()
    fired = system.scheduler.run_due()
    if fired:
        summary["schedules"] = fired
    return summary
