"""The Git tree is the only source of truth.

Everything the execution boundary knows about "the content" comes from the
Git object tree, never from a working directory, never from an archive:

    manifest   {path: {mode, type, hash}} read from the Git object tree
    materialize  build a directory that is exactly that tree
    scan         read a directory back into a manifest
    digest       one value that identifies a manifest

Why not git archive: archive goes through the attributes, so export-ignore
can drop a file and export-subst can change its content.  The tree that is
tested and the tree that is committed have to be the same Git object.

Why not git add: add goes through the clean filters, so the content that
lands in the index can differ from the content on disk.  The index is built
from the manifest instead (see git.py::stage_manifest).
"""

from __future__ import annotations

import hashlib
import os
import shutil
import stat
import subprocess
from typing import Any, Dict, List, Optional

MODE_REGULAR = "100644"
MODE_EXEC = "100755"
MODE_LINK = "120000"
MODE_GITLINK = "160000"


class UnsupportedObject(RuntimeError):
    """An object that has no place in a tree we can verify.

    A submodule (a gitlink), a fifo, a socket or a device file.  The task
    is held, nothing is staged.
    """

    def __init__(self, path: str, kind: str):
        super().__init__("unsupported object at " + str(path) + ": " + str(kind))
        self.path = path
        self.kind = kind


class SymlinkEscape(RuntimeError):
    """A symlink that points outside of the tree it belongs to."""

    def __init__(self, path: str, target: str):
        super().__init__("the symlink at " + str(path) + " points outside the tree: " + str(target))
        self.path = path
        self.target = target


# --------------------------------------------------------------- plumbing
def _git(repo_path: str, args: List[str], stdin: bytes = b"") -> Dict[str, Any]:
    try:
        proc = subprocess.run(
            ["git", "-C", repo_path] + args,
            input=stdin,
            capture_output=True,
            timeout=300,
        )
    except Exception as exc:
        return {"ok": False, "stdout": "", "stderr": str(exc)[:300]}
    return {
        "ok": proc.returncode == 0,
        "code": proc.returncode,
        "stdout": proc.stdout,
        "stderr": proc.stderr.decode("utf-8", "replace"),
    }


def exact_object_identity(repo_path: str, oid: str) -> Dict[str, Any]:
    """Resolve only a full immutable tree or commit OID, never a moving ref.

    Keep the resolved tree and, for commits, its original parent list
    distinct. A stale ticket label or replacement ref cannot supply either.
    """
    if (not isinstance(oid, str) or len(oid) not in (40, 64)
            or any(c not in "0123456789abcdef" for c in oid)):
        raise ValueError("verification requires a full Git object ID")
    kind = _git(repo_path, ["--no-replace-objects", "cat-file", "-t", oid])
    if not kind["ok"]:
        raise ValueError("the candidate Git object does not exist")
    kind_name = kind["stdout"].decode("ascii").strip()
    if kind_name == "tree":
        return {"kind": "tree", "tree": oid, "parents": []}
    if kind_name != "commit":
        raise ValueError("the candidate object must be a tree or commit")
    raw = _git(repo_path, ["--no-replace-objects", "cat-file", "commit", oid])
    if not raw["ok"]:
        raise ValueError("the candidate commit cannot be read")
    header = raw["stdout"].split(b"\n\n", 1)[0].splitlines()
    trees = [line[5:].decode("ascii") for line in header if line.startswith(b"tree ")]
    parents = [line[7:].decode("ascii") for line in header if line.startswith(b"parent ")]
    if len(trees) != 1:
        raise ValueError("the candidate commit does not identify one tree")
    tree_oid = trees[0]
    if len(tree_oid) != len(oid) or any(c not in "0123456789abcdef" for c in tree_oid):
        raise ValueError("the candidate commit contains an invalid tree ID")
    object_type = _git(repo_path, ["--no-replace-objects", "cat-file", "-t", tree_oid])
    if not object_type["ok"] or object_type["stdout"].strip() != b"tree":
        raise ValueError("the candidate commit does not identify a tree")
    return {"kind": "commit", "tree": tree_oid, "parents": parents}


def read_manifest(repo_path: str, tree_sha: str) -> Dict[str, Dict[str, str]]:
    """The manifest of a tree, read from the Git object tree."""
    res = _git(repo_path, ["--no-replace-objects", "ls-tree", "-r", "-z", tree_sha])
    if not res["ok"]:
        raise RuntimeError("could not read the tree " + tree_sha + ": " + res["stderr"][:200])
    manifest: Dict[str, Dict[str, str]] = {}
    for entry in res["stdout"].split(b"\0"):
        if not entry:
            continue
        head, _, path = entry.partition(b"\t")
        parts = head.split()
        if len(parts) < 3:
            continue
        mode, kind, sha = parts[0].decode(), parts[1].decode(), parts[2].decode()
        name = path.decode("utf-8", "surrogateescape")
        if kind == "commit" or mode == MODE_GITLINK:
            raise UnsupportedObject(name, "a submodule is not part of a tree we can verify")
        manifest[name] = {"mode": mode, "type": kind, "hash": sha}
    return manifest


def _batch_blobs(repo_path: str, hashes: List[str]) -> Dict[str, bytes]:
    """The content of many blobs with one git process."""
    if not hashes:
        return {}
    proc = subprocess.Popen(
        ["git", "-C", repo_path, "--no-replace-objects", "cat-file", "--batch"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )
    out, _ = proc.communicate(("\n".join(hashes) + "\n").encode("ascii"))
    blobs: Dict[str, bytes] = {}
    pos = 0
    while pos < len(out):
        end = out.find(b"\n", pos)
        if end < 0:
            break
        header = out[pos:end].split()
        pos = end + 1
        if len(header) < 3:
            continue
        sha = header[0].decode()
        try:
            size = int(header[2])
        except ValueError:
            continue
        blobs[sha] = out[pos:pos + size]
        pos += size + 1
    return blobs


def _hash_paths(repo_path: str, paths: List[str]) -> Dict[str, str]:
    """The blob hash of many files, ignoring the clean filters."""
    if not paths:
        return {}
    # git reads the paths of --stdin-paths separated by a newline, so a
    # path that holds a newline is hashed on its own, with the path on
    # the command line where a newline is nothing special.
    if any("\n" in path for path in paths):
        out: Dict[str, str] = {}
        for path in paths:
            res = _git(repo_path, ["hash-object", "-w", "--no-filters", "--", path])
            if not res["ok"]:
                raise RuntimeError("could not hash the files: " + res["stderr"][:200])
            out[path] = res["stdout"].decode("utf-8", "replace").strip()
        return out
    res = _git(repo_path, ["hash-object", "-w", "--no-filters", "--stdin-paths"],
               stdin=("\n".join(paths) + "\n").encode("utf-8", "surrogateescape"))
    if not res["ok"]:
        raise RuntimeError("could not hash the files: " + res["stderr"][:200])
    lines = res["stdout"].decode("utf-8", "replace").split()
    return dict(zip(paths, lines))


def _hash_bytes(repo_path: str, data: bytes) -> str:
    res = _git(repo_path, ["hash-object", "-w", "-t", "blob", "--no-filters", "--stdin"], stdin=data)
    if not res["ok"]:
        raise RuntimeError("could not hash a blob: " + res["stderr"][:200])
    return res["stdout"].decode("ascii", "replace").strip()


# -------------------------------------------------------------- materialise
def materialize(repo_path: str, tree_sha: str, dest: str) -> Dict[str, Dict[str, str]]:
    """Build a directory that is exactly the tree."""
    manifest = read_manifest(repo_path, tree_sha)
    materialize_manifest(repo_path, manifest, dest)
    return manifest


def materialize_manifest(
    repo_path: str, manifest: Dict[str, Dict[str, str]], dest: str
) -> None:
    """Write a manifest into a directory.

    The bytes come from the Git objects, the mode comes from the manifest,
    a symlink stays a symlink.  Nothing else is invented.
    """
    os.makedirs(dest, exist_ok=True)
    blobs = _batch_blobs(repo_path, [e["hash"] for e in manifest.values() if e["type"] == "blob"])
    for name, entry in sorted(manifest.items()):
        target = os.path.join(dest, name)
        parent = os.path.dirname(target)
        if parent:
            os.makedirs(parent, exist_ok=True)
        if os.path.lexists(target):
            if os.path.isdir(target) and not os.path.islink(target):
                shutil.rmtree(target, ignore_errors=True)
            else:
                os.remove(target)
        if entry.get("mode") == MODE_LINK:
            link = blobs.get(entry["hash"], b"").decode("utf-8", "surrogateescape")
            os.symlink(link, target)
        else:
            data = blobs.get(entry["hash"], b"")
            with open(target, "wb") as fh:
                fh.write(data)
            os.chmod(target, 0o755 if entry.get("mode") == MODE_EXEC else 0o644)


def sync_manifest(
    repo_path: str, manifest: Dict[str, Dict[str, str]], dest: str, keep: Any = (".git",)
) -> None:
    """Make a directory exactly the manifest, keeping what is in keep."""
    materialize_manifest(repo_path, manifest, dest)
    wanted = set(manifest)
    for dirpath, dirnames, filenames in os.walk(dest, followlinks=False):
        dirnames[:] = [d for d in dirnames if d not in keep]
        for name in list(filenames) + list(dirnames):
            if name in keep:
                continue
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, dest)
            if rel in wanted:
                continue
            if os.path.islink(full) or os.path.isfile(full):
                try:
                    os.remove(full)
                except OSError:
                    pass
            elif os.path.isdir(full):
                try:
                    os.rmdir(full)
                except OSError:
                    pass


# ------------------------------------------------------------------- scan
def scan(repo_path: str, root: str) -> Dict[str, Dict[str, str]]:
    """The manifest of a directory.

    Raises UnsupportedObject for a file that cannot be part of a tree, and
    SymlinkEscape for a link that leaves the root.  Nothing is silently
    dropped.
    """
    manifest: Dict[str, Dict[str, str]] = {}
    regular: List[str] = []
    links: List[str] = []
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        keep = []
        for name in dirnames:
            full = os.path.join(dirpath, name)
            if name == ".git":
                continue
            if os.path.islink(full):
                links.append(full)
                continue
            keep.append(name)
        dirnames[:] = keep
        for name in filenames:
            full = os.path.join(dirpath, name)
            if name == ".git":
                continue
            if os.path.islink(full):
                links.append(full)
            elif os.path.isfile(full):
                regular.append(full)
            else:
                raise UnsupportedObject(
                    os.path.relpath(full, root), "a special file is not part of a tree"
                )
    hashes = _hash_paths(repo_path, regular)
    for full in regular:
        rel = os.path.relpath(full, root)
        # Git gives the executable bit when the owner may execute the
        # file; a group that may execute it does not make it a script.
        mode = MODE_EXEC if (os.stat(full).st_mode & stat.S_IXUSR) else MODE_REGULAR
        manifest[rel] = {"mode": mode, "type": "blob", "hash": hashes.get(full, "")}
    for full in links:
        rel = os.path.relpath(full, root)
        target = os.readlink(full)
        if not link_stays_inside(root, full, target):
            raise SymlinkEscape(rel, target)
        manifest[rel] = {
            "mode": MODE_LINK,
            "type": "blob",
            "hash": _hash_bytes(repo_path, target.encode("utf-8", "surrogateescape")),
        }
    return manifest


def link_stays_inside(root: str, link_path: str, target: str) -> bool:
    """Does this symlink stay inside the tree?

    A link that points outside is refused: it could make the copy read or
    write something that is not part of the repository.
    """
    if os.path.isabs(target):
        return False
    base = os.path.dirname(link_path)
    resolved = os.path.normpath(os.path.join(base, target))
    root_real = os.path.normpath(root)
    return resolved == root_real or resolved.startswith(root_real + os.sep)


# ---------------------------------------------------------------- compare
def digest(manifest: Dict[str, Dict[str, str]]) -> str:
    """One value that identifies a manifest."""
    sha = hashlib.sha256()
    for name in sorted(manifest):
        entry = manifest[name]
        sha.update(name.encode("utf-8", "surrogateescape"))
        sha.update(b"\0")
        sha.update(str(entry.get("mode", "")).encode())
        sha.update(b"\0")
        sha.update(str(entry.get("type", "")).encode())
        sha.update(b"\0")
        sha.update(str(entry.get("hash", "")).encode())
        sha.update(b"\n")
    return sha.hexdigest()


def diff(
    expected: Dict[str, Dict[str, str]], actual: Dict[str, Dict[str, str]]
) -> Dict[str, List[str]]:
    """What changed between two manifests."""
    added = sorted(set(actual) - set(expected))
    removed = sorted(set(expected) - set(actual))
    changed = sorted(
        name
        for name in set(expected) & set(actual)
        if expected[name] != actual[name]
    )
    return {"added": added, "removed": removed, "changed": changed}


def index_info(manifest: Dict[str, Dict[str, str]]) -> bytes:
    """The records that build an index from a manifest.

    The records are separated by NUL, not by a newline: a path may hold
    a newline and git would read it as two paths.
    """
    lines = []
    for name in sorted(manifest):
        entry = manifest[name]
        kind = entry.get("type", "blob")
        if kind != "blob":
            kind = "blob"
        lines.append(
            "%s %s %s\t%s" % (entry.get("mode", MODE_REGULAR), kind, entry.get("hash", ""), name)
        )
    return ("\0".join(lines) + "\0").encode("utf-8", "surrogateescape")
