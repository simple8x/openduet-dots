"""B26 one-shot local transport. No retries, commands or model calls."""
import json
import os
import re
import socket
import struct
import sys
import time

MAX = 131072
OPS = {"plan", "status", "stop"}
HEX = re.compile(r"[0-9a-f]{64}\Z")
TASK = re.compile(r"[A-Za-z0-9_-]{1,128}\Z")


def strict_json(raw):
    def pairs(items):
        out = {}
        for key, val in items:
            if key in out:
                raise ValueError("duplicate")
            out[key] = val
        return out
    def bad(_):
        raise ValueError("nonfinite")
    return json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_constant=bad)


def validate_pin(pin):
    if (type(pin) is not dict or set(pin) != {"schema", "socket", "uid", "task", "graph"}
        or pin["schema"] != "aios.task-control.pin.v1"
        or not isinstance(pin["socket"], str) or not os.path.isabs(pin["socket"])
        or "\x00" in pin["socket"] or len(os.fsencode(pin["socket"])) > 107
        or type(pin["uid"]) is not int or not 0 < pin["uid"] < 2**32-1
        or not isinstance(pin["task"], str) or not TASK.fullmatch(pin["task"])
        or not isinstance(pin["graph"], str) or not HEX.fullmatch(pin["graph"])):
        raise ValueError("invalid_pin")


def unknown(pin, op):
    return {"ok": False, "task": pin["task"], "operation": op, "graph": pin["graph"],
            "status": "UNKNOWN", "value": None, "authority": "NONE"}


def validate_reply(r, pin, op):
    if (type(r) is not dict or set(r) != {"ok", "task", "operation", "graph", "status", "value", "authority"}
        or type(r["ok"]) is not bool or r["task"] != pin["task"] or r["operation"] != op
        or r["graph"] != pin["graph"] or r["authority"] != "NONE"
        or r["status"] not in ("OK", "DENIED", "UNKNOWN") or r["ok"] != (r["status"] == "OK")):
        raise ValueError("reply_identity")
    if not r["ok"]:
        if r["value"] is not None:
            raise ValueError("reply_value")
        return r
    v = r["value"]
    if type(v) is not dict:
        raise ValueError("reply_value")
    if op == "plan" and v != {"state": "REGISTERED", "authority": "NONE"}:
        raise ValueError("plan_value")
    if op == "stop" and v != {"state": "STOPPED_LOCAL", "local_fence": "CONFIRMED", "provider_cancel": "NOT_CONFIRMED"}:
        raise ValueError("stop_value")
    if op == "status" and (not {"graph","state","nodes","authority","provider_cancel"} <= set(v)
                            or set(v) - {"graph","state","nodes","authority","provider_cancel","domain_experiment"}
                            or v.get("graph") != pin["graph"] or v.get("authority") != "NONE"
                            or v.get("provider_cancel") != "NOT_CONFIRMED"
                            or v.get("state") not in ("TERMINAL_PASS","STOPPED_LOCAL","EXPIRED","HOLD_UNKNOWN","HOLD_FAIL","IN_PROGRESS","HOLD_DOMAIN","WAITING_DOMAIN_EVIDENCE")
                            or not isinstance(v.get("nodes"), (list, dict))):
        raise ValueError("status_value")
    return r


def exchange(pin, op, timeout=5):
    validate_pin(pin)
    if op not in OPS:
        raise ValueError("invalid_operation")
    try:
        if sys.platform != "linux" or not hasattr(socket, "SO_PEERCRED"):
            raise ValueError("unsupported")
        deadline = time.monotonic() + timeout
        def bound(s):
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError()
            s.settimeout(left)
        def recv(s, size):
            out = bytearray()
            while len(out) < size:
                bound(s)
                part = s.recv(size - len(out))
                if not part:
                    raise EOFError()
                out.extend(part)
            return bytes(out)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            bound(s)
            s.connect(pin["socket"])
            pid, uid, gid = struct.unpack("iII", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("iII")))
            if pid <= 0 or uid != pin["uid"]:
                raise ValueError("peer_uid")
            req = json.dumps({"schema":"aios.task-control.v1","task":pin["task"],"operation":op},
                             separators=(",", ":"), ensure_ascii=True).encode()
            bound(s)
            s.sendall(struct.pack("!I", len(req)) + req)
            size = struct.unpack("!I", recv(s, 4))[0]
            if not 0 < size <= MAX:
                raise ValueError("frame_size")
            return validate_reply(strict_json(recv(s, size)), pin, op)
    except (OSError, EOFError, ValueError, TypeError, UnicodeError, RecursionError, struct.error):
        return unknown(pin, op)


if __name__ == "__main__":
    # Only bound pin (read once by controller) arrives via private stdin.
    try:
        raw = sys.stdin.buffer.read(MAX + 1)
        if len(raw) > MAX or len(sys.argv) != 2:
            raise ValueError("input")
        print(json.dumps(exchange(strict_json(raw), sys.argv[1]), separators=(",", ":"), allow_nan=False))
    except Exception:
        # No socket path, task data, error string or credentials in diagnostics.
        sys.exit(2)
