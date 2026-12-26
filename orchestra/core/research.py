"""Research: web search and page fetching with a local cache.

Search providers are pluggable and chosen from the environment:

    TAVILY_API_KEY  -> Tavily (best fit for agents, returns cleaned snippets)
    SERPER_API_KEY  -> Serper (Google results)
    BRAVE_API_KEY   -> Brave Search

With no key at all the system still works: the worker fetches the URLs it is
given and reads the repository and internal docs.  It never silently invents
a source - a result without a URL is not a source.
"""

from __future__ import annotations

import html
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional

USER_AGENT = "OrchestraAgent/1.0 (+orchestra orchestrator)"


class SearchProvider:
    name = "none"

    def search(self, query: str, max_results: int = 8) -> List[Dict[str, Any]]:
        return []


class TavilyProvider(SearchProvider):
    name = "tavily"

    def __init__(self, api_key: str):
        self.api_key = api_key

    def search(self, query: str, max_results: int = 8) -> List[Dict[str, Any]]:
        payload = {
            "api_key": self.api_key,
            "query": query,
            "max_results": max_results,
            "include_answer": True,
            "search_depth": "basic",
        }
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            "https://api.tavily.com/search",
            data=data,
            headers={"content-type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            out = json.loads(resp.read().decode("utf-8"))
        results = []
        for item in out.get("results", [])[:max_results]:
            results.append(
                {
                    "title": item.get("title", ""),
                    "url": item.get("url", ""),
                    "snippet": (item.get("content") or "")[:1200],
                    "provider": self.name,
                }
            )
        return results


class SerperProvider(SearchProvider):
    name = "serper"

    def __init__(self, api_key: str):
        self.api_key = api_key

    def search(self, query: str, max_results: int = 8) -> List[Dict[str, Any]]:
        payload = json.dumps({"q": query, "num": max_results}).encode("utf-8")
        req = urllib.request.Request(
            "https://google.serper.dev/search",
            data=payload,
            headers={"X-API-KEY": self.api_key, "content-type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            out = json.loads(resp.read().decode("utf-8"))
        results = []
        for item in out.get("organic", [])[:max_results]:
            results.append(
                {
                    "title": item.get("title", ""),
                    "url": item.get("link", ""),
                    "snippet": (item.get("snippet") or "")[:1200],
                    "provider": self.name,
                }
            )
        return results


class BraveProvider(SearchProvider):
    name = "brave"

    def __init__(self, api_key: str):
        self.api_key = api_key

    def search(self, query: str, max_results: int = 8) -> List[Dict[str, Any]]:
        url = (
            "https://api.search.brave.com/res/v1/web/search?q="
            + urllib.parse.quote(query)
            + "&count="
            + str(max_results)
        )
        req = urllib.request.Request(
            url, headers={"Accept": "application/json", "X-Subscription-Token": self.api_key}
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            out = json.loads(resp.read().decode("utf-8"))
        results = []
        for item in out.get("web", {}).get("results", [])[:max_results]:
            results.append(
                {
                    "title": item.get("title", ""),
                    "url": item.get("url", ""),
                    "snippet": (item.get("description") or "")[:1200],
                    "provider": self.name,
                }
            )
        return results


def build_provider(settings: Dict[str, Any]) -> SearchProvider:
    research = settings.get("research", {})
    wanted = str(research.get("provider", "auto")).lower()
    env = os.environ
    candidates = [
        ("tavily", research.get("tavily_key_env", "TAVILY_API_KEY"), TavilyProvider),
        ("serper", research.get("serper_key_env", "SERPER_API_KEY"), SerperProvider),
        ("brave", research.get("brave_key_env", "BRAVE_API_KEY"), BraveProvider),
    ]
    for name, key_env, cls in candidates:
        key = env.get(key_env, "")
        if not key:
            continue
        if wanted in ("auto", name):
            return cls(key)
    return SearchProvider()


# --------------------------------------------------------------------- fetch
SCRIPT_RE = re.compile(r"<(script|style)[^>]*>.*?</\1>", re.S | re.I)
TAG_RE = re.compile(r"<[^>]+>")


def strip_html(raw: str) -> str:
    text = SCRIPT_RE.sub(" ", raw or "")
    text = TAG_RE.sub(" ", text)
    text = html.unescape(text)
    text = re.sub(r"[ \t\r\f\v]+", " ", text)
    text = re.sub(r"\n\s*\n+", "\n\n", text)
    return text.strip()


def fetch_url(url: str, timeout: int = 30, max_chars: int = 20000) -> Dict[str, Any]:
    if not url.startswith(("http://", "https://")):
        return {"ok": False, "url": url, "error": "only http(s) urls are supported"}
    try:
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            ctype = resp.headers.get("Content-Type", "")
    except urllib.error.HTTPError as exc:
        return {"ok": False, "url": url, "error": f"HTTP {exc.code}"}
    except Exception as exc:
        return {"ok": False, "url": url, "error": str(exc)[:200]}
    title_match = re.search(r"<title[^>]*>(.*?)</title>", raw, re.S | re.I)
    title = html.unescape(title_match.group(1)).strip() if title_match else ""
    text = strip_html(raw) if "html" in ctype.lower() or "<" in raw[:400] else raw
    return {"ok": True, "url": url, "title": title, "text": text[:max_chars], "content_type": ctype}


class ResearchCache:
    """Disk cache so a repeated query does not cost money twice."""

    def __init__(self, root: str, ttl_s: int = 86400):
        self.root = root
        self.ttl_s = ttl_s
        os.makedirs(root, exist_ok=True)

    def _path(self, key: str) -> str:
        import hashlib

        digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
        return os.path.join(self.root, digest + ".json")

    def get(self, key: str) -> Optional[Any]:
        path = self._path(key)
        if not os.path.exists(path):
            return None
        try:
            with open(path, "r", encoding="utf-8") as fh:
                record = json.load(fh)
        except Exception:
            return None
        if time.time() - record.get("at", 0) > self.ttl_s:
            return None
        return record.get("value")

    def put(self, key: str, value: Any) -> None:
        with open(self._path(key), "w", encoding="utf-8") as fh:
            json.dump({"at": time.time(), "key": key, "value": value}, fh, ensure_ascii=False)


class Researcher:
    """Search + fetch with cache and citation bookkeeping."""

    def __init__(self, settings: Dict[str, Any], cache_root: str):
        research = settings.get("research", {})
        self.settings = research
        self.provider = build_provider(settings)
        self.cache = ResearchCache(cache_root, int(research.get("cache_ttl_s", 86400)))

    def search(self, query: str, max_results: Optional[int] = None) -> List[Dict[str, Any]]:
        max_results = max_results or int(self.settings.get("max_results", 8))
        key = "search:" + query + ":" + str(max_results)
        cached = self.cache.get(key)
        if cached is not None:
            return cached
        results = self.provider.search(query, max_results)
        self.cache.put(key, results)
        return results

    def fetch(self, url: str) -> Dict[str, Any]:
        key = "fetch:" + url
        cached = self.cache.get(key)
        if cached is not None:
            return cached
        result = fetch_url(url)
        if result.get("ok"):
            self.cache.put(key, result)
        return result

    def provider_name(self) -> str:
        return self.provider.name
