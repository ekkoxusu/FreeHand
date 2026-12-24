"""OAuth tokens for HTTP MCP servers: load a stored token, refresh it when it expires or is rejected.

A server entry with {"url": "...", "oauth": {"token_file": "oauth/<name>.json"}} names a 0600 JSON file under
$FREEHAND_HOME (an absolute path is used as given). scripts/mcp-oauth-login.py writes that file; a refresh updates
it in place atomically, keeping the old file when the refresh fails. Tokens and refresh tokens are never printed.

Standard library only.
"""
from __future__ import annotations

import contextlib
import json
import os
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Iterator

from freehand import __version__
from freehand.runtime import auth

EXPIRY_SKEW_MS = 60_000
TIMEOUT_S = 30.0
_LOGIN_HINT = "log in again with scripts/mcp-oauth-login.py"

try:
    import fcntl
except ImportError:  # Windows: in-process lock only
    fcntl = None  # type: ignore[assignment]


class OAuthError(Exception):
    """What went wrong with a server's OAuth token, in words for whoever ran the command."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Do not forward the refresh token to whatever address a redirect names."""

    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


_OPENER = urllib.request.build_opener(_NoRedirect)
_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def token_path(value: str) -> Path:
    """Resolve a token file: `~` expanded, a relative path under $FREEHAND_HOME."""
    path = Path(os.path.expanduser(value))
    return path if path.is_absolute() else auth.home() / path


def _thread_lock(path: Path) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(str(path), threading.Lock())


def _ensure_private_dir(directory: Path) -> None:
    missing: list[Path] = []
    current = directory
    while not current.exists():
        missing.append(current)
        if current.parent == current:
            break
        current = current.parent
    for folder in reversed(missing):
        folder.mkdir(mode=0o700)
        os.chmod(folder, 0o700)


@contextlib.contextmanager
def _locked(path: Path) -> Iterator[None]:
    _ensure_private_dir(path.parent)
    with _thread_lock(path):
        fd = os.open(path.with_name(path.name + ".lock"), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            if fcntl is not None:
                fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            if fcntl is not None:
                with contextlib.suppress(OSError):
                    fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)


def _load(path: Path) -> dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise OAuthError(f"the OAuth token file {path} does not exist; {_LOGIN_HINT}") from None
    except OSError as exc:
        raise OAuthError(f"could not read the OAuth token file {path} ({exc.strerror or exc})") from None
    try:
        record = json.loads(raw)
    except ValueError:
        raise OAuthError(f"the OAuth token file {path} is not valid JSON; {_LOGIN_HINT}") from None
    if not isinstance(record, dict) or not isinstance(record.get("tokens"), dict):
        raise OAuthError(f"the OAuth token file {path} has no tokens; {_LOGIN_HINT}")
    return record


def _access(record: dict[str, Any], path: Path) -> str:
    token = record["tokens"].get("access_token")
    if not isinstance(token, str) or not token:
        raise OAuthError(f"the OAuth token file {path} has no access token; {_LOGIN_HINT}")
    return token


def _num(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _expires_at_ms(record: dict[str, Any]) -> float | None:
    expires_at = record.get("expires_at")
    if _num(expires_at):
        return float(expires_at) if expires_at > 1e11 else float(expires_at) * 1000
    obtained = record.get("obtained_at")
    expires_in = record["tokens"].get("expires_in")
    if _num(obtained) and _num(expires_in) and expires_in > 0:
        base = float(obtained) if obtained > 1e11 else float(obtained) * 1000
        return base + float(expires_in) * 1000
    return None


def _expired(record: dict[str, Any]) -> bool:
    expires_at = _expires_at_ms(record)
    return expires_at is not None and time.time() * 1000 >= expires_at - EXPIRY_SKEW_MS


def access_token(path: Path, *, rejected: str | None = None) -> str:
    """A usable access token, refreshing it when expired or when *rejected* (the one a server answered 401 to)
    is still the one stored. Concurrent callers refresh once and use the new token."""
    record = _load(path)
    token = _access(record, path)
    if rejected is None and not _expired(record):
        return token
    if rejected is not None and token != rejected and not _expired(record):
        return token
    with _locked(path):
        record = _load(path)
        token = _access(record, path)
        if rejected is None and not _expired(record):
            return token
        if rejected is not None and token != rejected and not _expired(record):
            return token
        return _refresh(path, record)


def _error_text(data: dict[str, Any]) -> str:
    parts = [str(data[key]) for key in ("error", "error_description")
             if isinstance(data.get(key), str) and data[key].strip()]
    return " ".join(parts)[:300]


def _http_error_detail(exc: urllib.error.HTTPError) -> str:
    try:
        raw = exc.read(4096)
    except OSError:
        return ""
    try:
        data = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        return ""
    return _error_text(data) if isinstance(data, dict) else ""


def _save(path: Path, record: dict[str, Any]) -> None:
    _ensure_private_dir(path.parent)
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            fd = -1
            json.dump(record, f, ensure_ascii=False, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        os.chmod(path, 0o600)
    except BaseException:
        if fd >= 0:
            os.close(fd)
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


def _refresh(path: Path, record: dict[str, Any]) -> str:
    tokens = record["tokens"]
    refresh_token = tokens.get("refresh_token")
    if not isinstance(refresh_token, str) or not refresh_token:
        raise OAuthError(f"the OAuth token has expired and the token file {path} has no refresh_token; {_LOGIN_HINT}")
    endpoint = record.get("token_endpoint")
    if not isinstance(endpoint, str) or not endpoint:
        raise OAuthError(f"the OAuth token file {path} has no token_endpoint; {_LOGIN_HINT}")
    client = record.get("client")
    client_id = client.get("client_id") if isinstance(client, dict) else record.get("client_id")
    if not isinstance(client_id, str) or not client_id:
        raise OAuthError(f"the OAuth token file {path} has no client_id; {_LOGIN_HINT}")
    form = {"grant_type": "refresh_token", "refresh_token": refresh_token, "client_id": client_id}
    if isinstance(record.get("resource"), str) and record["resource"]:
        form["resource"] = record["resource"]
    req = urllib.request.Request(
        endpoint, data=urllib.parse.urlencode(form).encode("utf-8"), method="POST",
        headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json",
                 "User-Agent": f"freehand/{__version__}"},
    )
    try:
        with _OPENER.open(req, timeout=TIMEOUT_S) as resp:
            body = resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        detail = _http_error_detail(exc)
        raise OAuthError(f"OAuth refresh failed (HTTP {exc.code}{': ' + detail if detail else ''}); "
                         f"{_LOGIN_HINT}") from None
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise OAuthError(f"could not reach the OAuth token endpoint {endpoint} to refresh ({reason}); "
                         f"{_LOGIN_HINT}") from None
    try:
        answer = json.loads(body)
    except ValueError:
        answer = None
    if not isinstance(answer, dict):
        raise OAuthError(f"the OAuth refresh answer was not a JSON object; {_LOGIN_HINT}")
    new_access = answer.get("access_token")
    if not isinstance(new_access, str) or not new_access:
        detail = _error_text(answer)
        raise OAuthError(f"the OAuth refresh answer had no access_token{': ' + detail if detail else ''}; "
                         f"{_LOGIN_HINT}")

    updated = dict(tokens)
    updated["access_token"] = new_access
    if isinstance(answer.get("token_type"), str) and answer["token_type"]:
        updated["token_type"] = answer["token_type"]
    elif not isinstance(updated.get("token_type"), str) or not updated.get("token_type"):
        updated["token_type"] = "Bearer"
    new_refresh = answer.get("refresh_token")           # servers may keep the old refresh token
    if isinstance(new_refresh, str) and new_refresh:
        updated["refresh_token"] = new_refresh
    expires_in = answer.get("expires_in")
    if _num(expires_in) and expires_in > 0:
        updated["expires_in"] = expires_in
    if isinstance(answer.get("scope"), str) and answer["scope"]:
        updated["scope"] = answer["scope"]
        record["scope"] = answer["scope"]
    now_ms = int(time.time() * 1000)
    record["tokens"] = updated
    record["obtained_at"] = now_ms
    expires_in = updated.get("expires_in")
    if _num(expires_in) and expires_in > 0:
        record["expires_at"] = now_ms + int(float(expires_in) * 1000)
    else:
        record.pop("expires_at", None)
    try:
        _save(path, record)
    except OSError as exc:
        raise OAuthError(f"could not write the refreshed OAuth token file {path} ({exc.strerror or exc}); "
                         f"the old file is unchanged, {_LOGIN_HINT}") from None
    return new_access
