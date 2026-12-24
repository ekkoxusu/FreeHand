"""HTTP client for the local Freehand web server used by the bots MCP server and the bot/schedule CLI."""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from freehand import daemon


class BotClientError(Exception):
    """A failure the person or the model has to read: no server, an HTTP error, or bad input."""

    def __init__(self, message: str, status: int = 0) -> None:
        super().__init__(message)
        self.status = status


def server_state() -> tuple[str, str]:
    """The running server's base URL and token: environment override, else ~/.freehand/web.json."""
    state = daemon.read_state() or {}
    base = (os.environ.get("FREEHAND_WEB_URL") or str(state.get("url") or "")).split("/?", 1)[0].rstrip("/")
    token = os.environ.get("FREEHAND_WEB_TOKEN") or str(state.get("token") or "")
    if not base or not token:
        raise BotClientError("No running Freehand web server was found. Start `freehand web` (or the desktop app), "
                             "then try again.")
    return base, token


def request(method: str, path: str, body: dict[str, Any] | None = None, timeout: float = 30.0) -> Any:
    base, token = server_state()
    headers = {"Authorization": f"Bearer {token}"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        message = f"HTTP {exc.code}"
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and parsed.get("error"):
                message = str(parsed["error"])
        except ValueError:
            if raw:
                message = raw.decode("utf-8", "replace").strip()[:500]
        raise BotClientError(message, exc.code) from None
    except (urllib.error.URLError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise BotClientError(f"Could not reach the Freehand web server at {base} ({reason}). Is it running?") from None


def get(path: str, **params: Any) -> Any:
    if params:
        query = urllib.parse.urlencode({k: ("1" if v is True else str(v)) for k, v in params.items() if v is not None})
        if query:
            path += ("&" if "?" in path else "?") + query
    return request("GET", path)


def post(path: str, body: dict[str, Any] | None = None, timeout: float = 30.0) -> Any:
    return request("POST", path, body or {}, timeout=timeout)


def patch(path: str, body: dict[str, Any] | None = None, timeout: float = 30.0) -> Any:
    return request("PATCH", path, body or {}, timeout=timeout)


def quote(value: str) -> str:
    return urllib.parse.quote(str(value), safe="")
