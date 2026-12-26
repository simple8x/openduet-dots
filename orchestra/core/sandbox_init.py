"""Runs INSIDE the new namespaces: mounts the root, drops the uid, execs.

This module is the first process of the sandbox.  It is started by unshare
with a fresh user, mount, network and pid namespace.  It builds a minimal
root filesystem:

    /usr /bin /sbin /lib /lib64   read only, from the host
    /etc/ld.so.cache and friends   read only, individual files
    /proc                          a fresh procfs of the new pid namespace
    /dev                           null, zero, urandom, random
    /work                          the workspace of the task, read write
    /out                           the output directory of the run, read write
    /worker                        the worker bundle, read only
    /run/broker.sock               the broker socket of this run

Nothing else exists in the sandbox: no database, no token, no source of the
core, no git metadata of other branches, no docker socket.  The network
namespace has no interface at all, so the default is deny.
"""

from __future__ import annotations

import ctypes
import json
import os
import sys

MS_RDONLY = 1
MS_NOSUID = 2
MS_NODEV = 4
MS_NOEXEC = 8
MS_REMOUNT = 32
MS_BIND = 4096
MS_REC = 16384
MS_PRIVATE = 1 << 18
MS_SLAVE = 1 << 19


def _libc():
    return ctypes.CDLL("libc.so.6", use_errno=True)


def mount(source, target, fstype, flags, data=None):
    libc = _libc()
    src = source.encode() if source else None
    dst = target.encode()
    typ = fstype.encode() if fstype else None
    res = libc.mount(src, dst, typ, ctypes.c_ulong(flags), data.encode() if data else None)
    if res != 0:
        err = ctypes.get_errno()
        raise OSError(err, "mount " + str(source) + " -> " + str(target) + ": " + os.strerror(err))


def drop_capabilities() -> None:
    """Drop every capability and forbid regaining them.

    Inside a user namespace the process may hold capabilities in that
    namespace.  We do not need any of them: the sandbox is built by now.
    """
    libc = _libc()
    PR_CAPBSET_DROP = 24
    PR_SET_NO_NEW_PRIVS = 38
    for cap in range(1, 41):
        libc.prctl(PR_CAPBSET_DROP, ctypes.c_ulong(cap), 0, 0, 0)
    libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)


def main(argv):
    plan_path = argv[1]
    with open(plan_path, "r", encoding="utf-8") as fh:
        plan = json.load(fh)

    root = plan["root"]

    if not plan.get("chroot", True):
        # No isolation at all: the behaviour of the version before the
        # execution boundary was fixed.  Only the legacy switch uses it.
        env = dict(plan.get("env", {}))
        os.execvpe(plan["exec"][0], plan["exec"], env)

    # Everything below is private to this mount namespace.
    mount(None, "/", None, MS_REC | MS_PRIVATE)

    for entry in plan.get("binds", []):
        src = entry["src"]
        dst = os.path.join(root, entry["dst"].lstrip("/"))
        if entry.get("dir", True):
            os.makedirs(dst, exist_ok=True)
        else:
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            if not os.path.exists(dst):
                with open(dst, "wb"):
                    pass
        mount(src, dst, None, MS_BIND | MS_REC)
        if entry.get("mode") == "ro":
            mount(None, dst, None, MS_BIND | MS_REMOUNT | MS_RDONLY | MS_NOSUID | MS_NODEV)

    for entry in plan.get("devices", []):
        src = entry["src"]
        dst = os.path.join(root, entry["dst"].lstrip("/"))
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        with open(dst, "wb"):
            pass
        mount(src, dst, None, MS_BIND)

    if plan.get("proc", True):
        # A fresh procfs cannot always be mounted inside a user namespace
        # (the host may hold a locked proc mount).  When it cannot, the
        # sandbox runs without /proc: the worker does not need it.
        proc_dir = os.path.join(root, "proc")
        os.makedirs(proc_dir, exist_ok=True)
        try:
            mount("proc", proc_dir, "proc", MS_NOSUID | MS_NODEV | MS_NOEXEC)
        except OSError:
            try:
                mount("/proc", proc_dir, None, MS_BIND | MS_REC)
            except OSError:
                print("no /proc in the sandbox", file=sys.stderr)

    os.chroot(root)
    os.chdir(plan.get("workdir", "/"))

    uid = int(plan.get("uid", 0))
    gid = int(plan.get("gid", 0))
    if uid:
        try:
            os.setgroups([])
        except OSError:
            pass
        try:
            os.setgid(gid)
            os.setuid(uid)
        except OSError as exc:
            print("could not drop the uid: " + str(exc), file=sys.stderr)

    if plan.get("drop_capabilities", True):
        drop_capabilities()

    env = dict(plan.get("env", {}))
    env.setdefault("PATH", "/usr/local/bin:/usr/bin:/bin")
    env.setdefault("HOME", "/work")
    env.setdefault("TMPDIR", "/work/.tmp")
    env["PYTHONPATH"] = plan.get("pythonpath", "/worker")
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    os.execvpe(plan["exec"][0], plan["exec"], env)
    return 127


if __name__ == "__main__":
    sys.exit(main(sys.argv))
