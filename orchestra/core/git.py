"""Git workspace: clone, branch, commit, push, open a PR or MR.

Design rules that matter here:

* The agent never merges.  Opening a pull request is the end of the road.
* The push token never enters the worker shell.  Cloning and pushing happen
  in the core process, with the credential injected only for that command.
* The worker edits files inside a workspace that belongs to the ticket, so
  two tickets on the same repo cannot overwrite each other.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

from . import tree
from .gitread import LocalGitReader  # noqa: F401  (re-export)
from .sandbox import sanitized_env
from .store import dumps, loads, now


class GitError(RuntimeError):
    pass


def _run(cmd: List[str], cwd: str = "", timeout: int = 120, env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    try:
        proc = subprocess.run(
            cmd,
            cwd=cwd or None,
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "code": 124, "stdout": "", "stderr": "timeout"}
    return {
        "ok": proc.returncode == 0,
        "code": proc.returncode,
        "stdout": proc.stdout,
        "stderr": proc.stderr,
    }


def slugify(text: str, limit: int = 40) -> str:
    text = re.sub(r"[^a-zA-Z0-9]+", "-", (text or "").lower()).strip("-")
    return (text[:limit].strip("-") or "task")


class GitWorkspace:
    """One repo, many workspaces.  One workspace per ticket."""

    def __init__(
        self,
        repo: Dict[str, Any],
        root: str,
        settings: Dict[str, Any],
        token: str = "",
    ):
        self.repo = repo
        self.root = root
        self.settings = settings
        self.token = token
        self.git_policy = settings.get("git", {})

    # ------------------------------------------------------------- plumbing
    @property
    def name(self) -> str:
        return self.repo["name"]

    @property
    def provider(self) -> str:
        return self.repo.get("provider", "git")

    def clone_url(self) -> str:
        """The clone URL is always the clean URL.

        A token in the URL would end up in .git/config of the workspace, and
        the worker can read files.  The credential goes through an askpass
        helper instead, so it never touches the workspace on disk.
        """
        return self.repo["url"]

    def askpass_path(self) -> str:
        folder = os.path.join(self.root, ".askpass", re.sub(r"[^A-Za-z0-9_.-]", "_", self.name))
        os.makedirs(folder, mode=0o700, exist_ok=True)
        path = os.path.join(folder, "askpass.sh")
        if not os.path.exists(path):
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(
                    "#!/bin/sh\n"
                    "case \"$1\" in\n"
                    "  *sername*) echo \"x-access-token\" ;;\n"
                    "  *) printf '%s' \"$ORCHESTRA_GIT_TOKEN\" ;;\n"
                    "esac\n"
                )
            os.chmod(path, 0o700)
        return path

    def git_env(self, with_token: bool = False) -> Dict[str, str]:
        env = sanitized_env()
        key_path = self.repo.get("ssh_key_path") or ""
        if key_path:
            env["GIT_SSH_COMMAND"] = (
                "ssh -i " + key_path
                + " -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null"
            )
        if with_token and self.token:
            env["GIT_TERMINAL_PROMPT"] = "0"
            env["GIT_ASKPASS"] = self.askpass_path()
            # set after the allowlist filter on purpose: this is the only
            # place a git credential exists, and it never reaches a worker.
            env["ORCHESTRA_GIT_TOKEN"] = self.token
        return env

    def scrub_config(self, ticket_id: str) -> bool:
        """Make sure no credential ended up in .git/config of the workspace."""
        path = os.path.join(self.workspace_dir(ticket_id), ".git", "config")
        if not os.path.exists(path):
            return True
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            content = fh.read()
        if self.token and self.token in content:
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(content.replace(self.token, "REDACTED"))
            return False
        return True

    def workspace_dir(self, ticket_id: str) -> str:
        return os.path.join(self.root, self.name, ticket_id)

    def ensure_clone(self, ticket_id: str, timeout: int = 300) -> str:
        path = self.workspace_dir(ticket_id)
        if os.path.isdir(os.path.join(path, ".git")):
            self._git(path, ["fetch", "--all", "--prune"], timeout=timeout)
            return path
        os.makedirs(os.path.dirname(path), exist_ok=True)
        base = self.repo.get("default_branch") or "main"
        result = _run(
            ["git", "clone", "--depth", "50", "--branch", base, self.clone_url(), path],
            timeout=timeout,
            env=self.git_env(),
        )
        if not result["ok"]:
            raise GitError("clone failed: " + (result["stderr"] or result["stdout"])[-800:])
        self._git(path, ["config", "user.name", self.git_policy.get("author_name", "Orchestra Agent")])
        self._git(path, ["config", "user.email", self.git_policy.get("author_email", "agent@orchestra.local")])
        self.scrub_config(ticket_id)
        return path

    def _git(
        self,
        path: str,
        args: List[str],
        timeout: int = 120,
        env: Optional[Dict[str, str]] = None,
        stdin: bytes = b"",
    ) -> Dict[str, Any]:
        if stdin:
            try:
                proc = subprocess.run(
                    ["git"] + args,
                    cwd=path,
                    input=stdin,
                    capture_output=True,
                    timeout=timeout,
                    env=env or self.git_env(),
                )
            except Exception as exc:
                return {"ok": False, "stdout": "", "stderr": str(exc)[:300]}
            return {
                "ok": proc.returncode == 0,
                "code": proc.returncode,
                "stdout": proc.stdout.decode("utf-8", "replace"),
                "stderr": proc.stderr.decode("utf-8", "replace"),
            }
        return _run(["git"] + args, cwd=path, timeout=timeout, env=env or self.git_env())

    # -------------------------------------------------------------- actions
    def create_branch(self, ticket_id: str, slug: str) -> str:
        path = self.ensure_clone(ticket_id)
        prefix = self.git_policy.get("branch_prefix", "agent/")
        branch = prefix + slugify(slug) + "-" + ticket_id.split("_")[-1][:6]
        base = self.repo.get("base_ref") or self.repo.get("default_branch") or "main"
        self._git(path, ["checkout", "-B", branch, "origin/" + base])
        return branch

    def status(self, ticket_id: str) -> Dict[str, Any]:
        path = self.workspace_dir(ticket_id)
        if not os.path.isdir(os.path.join(path, ".git")):
            return {"ok": False, "error": "workspace missing"}
        res = self._git(path, ["status", "--porcelain"])
        branch = self._git(path, ["rev-parse", "--abbrev-ref", "HEAD"])
        return {
            "ok": res["ok"],
            "changed": [line[3:] for line in res["stdout"].splitlines() if line.strip()],
            "branch": branch["stdout"].strip(),
        }

    def diff(self, ticket_id: str, max_chars: int = 12000) -> str:
        path = self.workspace_dir(ticket_id)
        res = self._git(path, ["diff", "HEAD"])
        text = res["stdout"] or res["stderr"]
        return text[:max_chars]

    def commit(self, ticket_id: str, message: str) -> Dict[str, Any]:
        path = self.workspace_dir(ticket_id)
        self._git(path, ["add", "-A"])
        status = self._git(path, ["status", "--porcelain"])
        if not status["stdout"].strip():
            return {"ok": False, "error": "nothing to commit"}
        prefix = self.git_policy.get("commit_message_prefix", "")
        res = self._git(path, ["commit", "-m", prefix + message])
        if not res["ok"]:
            return {"ok": False, "error": res["stderr"][-800:]}
        rev = self._git(path, ["rev-parse", "HEAD"])
        return {"ok": True, "sha": rev["stdout"].strip(), "message": message}

    def push(self, ticket_id: str, branch: str) -> Dict[str, Any]:
        if not self.git_policy.get("push", True):
            return {"ok": False, "error": "push disabled by policy"}
        path = self.workspace_dir(ticket_id)
        res = self._git(path, ["push", "-u", "origin", branch], timeout=180, env=self.git_env(with_token=True))
        if not res["ok"]:
            return {"ok": False, "error": (res["stderr"] or res["stdout"])[-800:]}
        return {"ok": True, "branch": branch}

    def create_branch_with_base(self, ticket_id: str, slug: str) -> Dict[str, Any]:
        """Create the branch and remember the base commit it starts from."""
        path = self.ensure_clone(ticket_id)
        prefix = self.git_policy.get("branch_prefix", "agent/")
        branch = prefix + slugify(slug) + "-" + ticket_id.split("_")[-1][:6]
        base = self.repo.get("base_ref") or self.repo.get("default_branch") or "main"
        self._git(path, ["fetch", "origin", base])
        self._git(path, ["checkout", "-B", branch, "origin/" + base])
        base_sha = self.base_sha(ticket_id, base)
        return {"branch": branch, "base": base, "base_sha": base_sha, "path": path}

    def stage_tree(self, ticket_id: str) -> str:
        """Stage the changes and return the immutable tree sha.

        No commit is created here: the commit may only be created after the
        harness verified this exact tree.
        """
        path = self.workspace_dir(ticket_id)
        self._git(path, ["add", "-A"])
        res = self._git(path, ["write-tree"])
        return res["stdout"].strip()

    def stage_manifest(self, ticket_id: str, manifest: Dict[str, Any]) -> str:
        """Build the index from a manifest and return the tree sha.

        The index is written entry by entry from the manifest, so the
        clean filters of .gitattributes cannot change the content and the
        mode of every file is the one of the manifest.  The tree that comes
        out is the tree of the manifest, nothing else.
        """
        path = self.workspace_dir(ticket_id)
        self._git(path, ["read-tree", "--empty"])
        # The records are separated by NUL, so git has to read them that way.
        res = self._git(
            path, ["update-index", "-z", "--index-info"], stdin=tree.index_info(manifest)
        )
        if not res["ok"]:
            raise GitError("could not write the index: " + res["stderr"][-300:])
        written = self._git(path, ["write-tree"])
        if not written["ok"]:
            raise GitError("could not write the tree: " + written["stderr"][-300:])
        return written["stdout"].strip()

    def commit_tree(self, ticket_id: str, tree_sha: str, parent_sha: str, message: str) -> Dict[str, Any]:
        """Create the commit object from a verified tree."""
        path = self.workspace_dir(ticket_id)
        res = self._git(
            path,
            ["commit-tree", tree_sha, "-p", parent_sha, "-m", message],
            env=self.git_env(),
        )
        if not res["ok"]:
            return {"ok": False, "error": res["stderr"][-400:]}
        return {"ok": True, "sha": res["stdout"].strip()}

    def point_branch(self, ticket_id: str, branch: str, sha: str) -> Dict[str, Any]:
        path = self.workspace_dir(ticket_id)
        res = self._git(path, ["update-ref", "refs/heads/" + branch, sha])
        return {"ok": res["ok"], "error": res["stderr"][-300:]}

    # ------------------------------------------------------- exact effects
    def head_sha(self, ticket_id: str) -> str:
        path = self.workspace_dir(ticket_id)
        res = self._git(path, ["rev-parse", "HEAD"])
        return res["stdout"].strip()

    def tree_sha(self, ticket_id: str) -> str:
        path = self.workspace_dir(ticket_id)
        res = self._git(path, ["rev-parse", "HEAD^{tree}"])
        return res["stdout"].strip()

    def base_sha(self, ticket_id: str, base: str = "") -> str:
        path = self.workspace_dir(ticket_id)
        base = base or self.repo.get("base_ref") or self.repo.get("default_branch") or "main"
        res = self._git(path, ["rev-parse", "origin/" + base])
        if not res["ok"]:
            res = self._git(path, ["rev-parse", base])
        return res["stdout"].strip()

    def push_exact(self, ticket_id: str, sha: str, branch: str) -> Dict[str, Any]:
        """Push an exact commit, not a branch name.

        The remote ref is written from the object we tested.  If the remote
        branch moved in the meantime, the push is refused by git itself.
        """
        if not self.git_policy.get("push", True):
            return {"ok": False, "error": "push disabled by policy", "not_applied_proof": "not_dispatched"}
        path = self.workspace_dir(ticket_id)
        ref = "refs/heads/" + branch
        res = self._git(
            path,
            ["push", "--porcelain", "origin", sha + ":" + ref],
            timeout=180,
            env=self.git_env(with_token=True),
        )
        if not res["ok"]:
            # Only an explicit per-ref remote rejection is conclusive.
            rejected = any(
                line.startswith("!\t") and "\t[remote rejected]" in line
                and line.split("\t")[1].endswith(":" + ref)
                for line in res["stdout"].splitlines()
            )
            return {"ok": False, "error": (res["stderr"] or res["stdout"])[-800:],
                    "code": res.get("code"),
                    "not_applied_proof": "remote_rejected" if rejected else ""}
        return {"ok": True, "branch": branch, "sha": sha, "ref": ref}

    def remote_ref(self, ticket_id: str, branch: str) -> Dict[str, Any]:
        """Ask the remote for a branch.

        The answer says whether the remote answered at all: a remote
        that does not answer is not a remote that says no, and the two
        lead to different states of the ledger.
        """
        path = self.workspace_dir(ticket_id)
        if not os.path.isdir(os.path.join(path, ".git")):
            return {
                "answered": False,
                "sha": "",
                "error": "the workspace has no git metadata",
            }
        res = self._git(
            path,
            ["ls-remote", "origin", "refs/heads/" + branch],
            timeout=60,
            env=self.git_env(with_token=True),
        )
        if not res["ok"]:
            return {
                "answered": False,
                "sha": "",
                "error": (res["stderr"] or res["stdout"])[-400:],
            }
        parts = res["stdout"].split()
        return {"answered": True, "sha": parts[0] if parts else "", "error": ""}

    def remote_sha(self, ticket_id: str, branch: str) -> str:
        """The current sha of a remote branch, empty when it does not exist."""
        return self.remote_ref(ticket_id, branch).get("sha", "")

    def remote_base_sha(self, ticket_id: str, base: str = "") -> str:
        base = base or self.repo.get("base_ref") or self.repo.get("default_branch") or "main"
        path = self.workspace_dir(ticket_id)
        if not os.path.isdir(os.path.join(path, ".git")):
            return ""
        res = self._git(
            path,
            ["ls-remote", "origin", "refs/heads/" + base],
            timeout=60,
            env=self.git_env(with_token=True),
        )
        parts = res["stdout"].split()
        return parts[0] if parts else ""

    def open_pull_request(self, ticket_id: str, branch: str, title: str, body: str) -> Dict[str, Any]:
        """Open a PR/MR when the provider allows it.  Never merge."""
        if not self.git_policy.get("open_pr", True):
            return {"ok": False, "error": "open_pr disabled by policy", "not_applied_proof": "not_dispatched"}
        if self.provider == "github":
            return self._github_pr(title, body, branch)
        if self.provider == "gitlab":
            return self._gitlab_mr(title, body, branch)
        return {"ok": False, "url": "", "error": "provider git has no review UI", "not_applied_proof": "not_dispatched"}

    def _github_pr(self, title: str, body: str, branch: str) -> Dict[str, Any]:
        api = (self.repo.get("api_url") or "https://api.github.com")
        project = self.repo.get("project") or ""
        payload = {"title": title, "head": branch, "body": body, "base": self.repo.get("base_ref") or self.repo.get("default_branch")}
        url = api.rstrip("/") + "/repos/" + project + "/pulls"
        headers = {
            "Authorization": "Bearer " + self.token,
            "Accept": "application/vnd.github+json",
            "content-type": "application/json",
        }
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                out = json.loads(resp.read().decode("utf-8"))
            head = out.get("head") or {}
            base = out.get("base") or {}
            return {
                "ok": True,
                "url": out.get("html_url", ""),
                "number": out.get("number"),
                "head_sha": head.get("sha", ""),
                "base_sha": base.get("sha", ""),
                "head_ref": head.get("ref", ""),
                "base_ref": base.get("ref", ""),
                "head_project": (head.get("repo") or {}).get("full_name", ""),
                "base_project": (base.get("repo") or {}).get("full_name", ""),
            }
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:400]
            return {"ok": False, "error": f"HTTP {exc.code}: {detail}"}
        except Exception as exc:
            return {"ok": False, "error": str(exc)[:400]}

    def _gitlab_mr(self, title: str, body: str, branch: str) -> Dict[str, Any]:
        api = (self.repo.get("api_url") or "https://gitlab.com/api/v4")
        project = urllib.parse.quote(self.repo.get("project") or "", safe="")
        payload = {
            "source_branch": branch,
            "target_branch": self.repo.get("base_ref") or self.repo.get("default_branch"),
            "title": title,
            "description": body,
        }
        url = api.rstrip("/") + "/projects/" + project + "/merge_requests"
        headers = {"PRIVATE-TOKEN": self.token, "content-type": "application/json"}
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                out = json.loads(resp.read().decode("utf-8"))
            refs = out.get("diff_refs") or {}
            same = out.get("source_project_id") is not None and out.get("source_project_id") == out.get("target_project_id")
            return {"ok": True, "url": out.get("web_url", ""), "number": out.get("iid"),
                    "head_sha": refs.get("head_sha", ""), "base_sha": refs.get("base_sha", ""),
                    "head_ref": out.get("source_branch", ""), "base_ref": out.get("target_branch", ""),
                    "head_project": self.repo.get("project", "") if same else "",
                    "base_project": self.repo.get("project", "") if same else ""}
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")[:400]
            return {"ok": False, "error": f"HTTP {exc.code}: {detail}"}
        except Exception as exc:
            return {"ok": False, "error": str(exc)[:400]}


def pr_identity(repo, branch, base_sha, head_sha, pr):
    """Compare provider-observed identity; no desired value fills missing evidence."""
    host = urllib.parse.urlparse(repo.get("url", "")).hostname or ""
    project = repo.get("project") or ""
    base_ref = repo.get("base_ref") or repo.get("default_branch") or "main"
    parsed = urllib.parse.urlparse(pr.get("url") or "")
    number = pr.get("number")
    suffix = "/pull/" if repo.get("provider") == "github" else "/-/merge_requests/"
    expected_path = "/" + project + suffix + str(number)
    return bool(
        repo.get("provider") in ("github", "gitlab")
        and pr.get("ok") and host and project and parsed.scheme == "https"
        and parsed.hostname == host and not parsed.username and not parsed.password
        and parsed.path == expected_path and type(number) is int and number > 0
        and pr.get("base_project") == project and pr.get("head_project") == project
        and pr.get("base_ref") == base_ref and pr.get("head_ref") == branch
        and pr.get("base_sha") == base_sha and pr.get("head_sha") == head_sha
        and not parsed.query and not parsed.fragment
    )


def parse_repo_url(url: str) -> Dict[str, str]:
    """Guess provider, project path and default branch from a clone URL."""
    info = {"provider": "git", "project": "", "host": ""}
    if "github.com" in url:
        info["provider"] = "github"
    elif "gitlab.com" in url or "gitlab" in url:
        info["provider"] = "gitlab"
    parsed = urllib.parse.urlparse(url if "://" in url else "https://" + url)
    info["host"] = parsed.netloc
    path = parsed.path.strip("/")
    if path.endswith(".git"):
        path = path[:-4]
    info["project"] = path
    return info
