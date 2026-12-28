"""Repository registry.

A repo row never stores a credential.  It stores the *name of the
environment variable* that holds the token, so the secret lives in the VPS
environment or a secret file, never in the database.
"""

from __future__ import annotations

import os
from typing import Any, Dict, List, Optional

from .git import GitWorkspace, parse_repo_url
from .store import Engine, dumps, loads, now, uid


class RepoManager:
    def __init__(self, engine: Engine, settings_provider: Any, root: str):
        self.engine = engine
        self.settings_provider = settings_provider
        self.root = root
        os.makedirs(root, exist_ok=True)

    def add(
        self,
        name: str,
        url: str,
        provider: str = "",
        default_branch: str = "main",
        base_ref: str = "",
        token_env: str = "",
        ssh_key_path: str = "",
        project: str = "",
        api_url: str = "",
    ) -> Dict[str, Any]:
        info = parse_repo_url(url)
        provider = provider or info["provider"]
        rid = uid("repo")
        row = {
            "id": rid,
            "name": name,
            "url": url,
            "provider": provider,
            "default_branch": default_branch,
            "base_ref": base_ref or default_branch,
            "token_env": token_env,
            "ssh_key_path": ssh_key_path,
            "workspace": os.path.join(self.root, name),
            "enabled": 1,
            "created_at": now(),
            "project": project or info["project"],
            "api_url": api_url,
        }

        def _w(conn):
            conn.execute(
                "INSERT INTO repos(id, name, url, provider, default_branch, base_ref, token_env, "
                "ssh_key_path, workspace, enabled, created_at, project, api_url) "
                "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    rid, name, url, provider, default_branch, row["base_ref"], token_env,
                    ssh_key_path, row["workspace"], 1, now(), row["project"], row["api_url"],
                ),
            )
            self.engine.log(conn, "human", "repo.added", {"repo": name, "url": url, "provider": provider})

        self.engine.write(_w)
        return row

    def list(self) -> List[Dict[str, Any]]:
        return [self._identity(row) for row in self.engine.rows("SELECT * FROM repos ORDER BY name")]

    def get(self, name_or_id: str) -> Optional[Dict[str, Any]]:
        row = self.engine.row("SELECT * FROM repos WHERE name=? OR id=?", (name_or_id, name_or_id))
        return self._identity(row) if row else None

    def _identity(self, row):
        # Legacy rows did not persist project/API identity. Derive project
        # only from the original clone URL; never guess a custom API host.
        if not row.get("project"):
            row["project"] = parse_repo_url(row["url"])["project"]
        return row

    def token_for(self, repo: Dict[str, Any]) -> str:
        env_name = repo.get("token_env") or ""
        if not env_name:
            return ""
        return os.environ.get(env_name, "")

    def workspace(self, repo: Dict[str, Any], ticket_id: str) -> GitWorkspace:
        settings = self.settings_provider()
        return GitWorkspace(repo, self.root, settings, self.token_for(repo))
