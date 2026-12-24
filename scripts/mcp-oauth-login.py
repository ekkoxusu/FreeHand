#!/usr/bin/env python3
"""Log in to an OAuth-protected MCP server and store its tokens (no secrets on stdout).

Registers a client (dynamic client registration), runs the authorization-code + PKCE flow with a loopback callback,
and writes the token record (0600, read by `freehand mcp`'s HTTP transport) to $FREEHAND_HOME/<token-file> (an
absolute --token-file is used as given). Open the printed URL in a browser yourself; nothing is opened automatically.

Usage (devops portal defaults):
  python3 scripts/mcp-oauth-login.py
  python3 scripts/mcp-oauth-login.py --issuer https://host/devops/api --resource https://host/devops/api/mcp \
      --scope 'portal:read diag:write cicd:config cicd:deploy' --token-file oauth/vpn-meiguanjia-net.json --port 8765
"""
from __future__ import annotations

import argparse
import base64
import contextlib
import hashlib
import http.server
import json
import os
import secrets
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_ISSUER = "https://vpn.meiguanjia.net/devops/api"
DEFAULT_RESOURCE = "https://vpn.meiguanjia.net/devops/api/mcp"
DEFAULT_SCOPE = "portal:read diag:write cicd:config cicd:deploy"
DEFAULT_TOKEN_FILE = "oauth/vpn-meiguanjia-net.json"

try:
    import fcntl
except ImportError:  # Windows: atomic replace still keeps the file valid
    fcntl = None  # type: ignore[assignment]


def home() -> str:
    return os.environ.get("FREEHAND_HOME") or os.path.join(os.path.expanduser("~"), ".freehand")


def token_path(value: str) -> str:
    path = os.path.expanduser(value)
    return path if os.path.isabs(path) else os.path.join(home(), path)


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def _error_detail(exc: urllib.error.HTTPError) -> str:
    try:
        data = json.loads(exc.read(4096).decode("utf-8", "replace"))
    except (OSError, ValueError):
        return ""
    if not isinstance(data, dict):
        return ""
    return " ".join(str(data[k]) for k in ("error", "error_description")
                    if isinstance(data.get(k), str) and data[k].strip())[:300]


def post_json(url: str, body: dict) -> dict:
    req = urllib.request.Request(url, data=json.dumps(body).encode("utf-8"), method="POST",
                                 headers={"Content-Type": "application/json", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def post_form(url: str, body: dict) -> dict:
    req = urllib.request.Request(url, data=urllib.parse.urlencode(body).encode("utf-8"), method="POST",
                                 headers={"Content-Type": "application/x-www-form-urlencoded",
                                          "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read().decode("utf-8"))


def ensure_private_dir(directory: str) -> None:
    missing: list[str] = []
    current = directory
    while not os.path.exists(current):
        missing.append(current)
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent
    for folder in reversed(missing):
        os.mkdir(folder, 0o700)
        os.chmod(folder, 0o700)


def save_record(path: str, record: dict) -> None:
    folder = os.path.dirname(os.path.abspath(path))
    ensure_private_dir(folder)
    lock_fd = os.open(path + ".lock", os.O_RDWR | os.O_CREAT, 0o600)
    fd, tmp = tempfile.mkstemp(prefix=f".{os.path.basename(path)}.", suffix=".tmp", dir=folder)
    try:
        if fcntl is not None:
            fcntl.flock(lock_fd, fcntl.LOCK_EX)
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
    finally:
        if fcntl is not None:
            with contextlib.suppress(OSError):
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
        os.close(lock_fd)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0],
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--issuer", default=DEFAULT_ISSUER)
    parser.add_argument("--resource", default=DEFAULT_RESOURCE)
    parser.add_argument("--scope", default=DEFAULT_SCOPE)
    parser.add_argument("--token-file", default=DEFAULT_TOKEN_FILE,
                        help=f"relative to $FREEHAND_HOME, or absolute (default {DEFAULT_TOKEN_FILE})")
    parser.add_argument("--port", type=int, default=int(os.environ.get("SU_PORTAL_OAUTH_PORT", "8765")))
    parser.add_argument("--client-name", default="su freehand personal agent")
    parser.add_argument("--timeout", type=float, default=900.0, help="seconds to wait for the browser callback")
    args = parser.parse_args()
    issuer = args.issuer.rstrip("/")
    path = token_path(args.token_file)
    redirect_uri = f"http://127.0.0.1:{args.port}/callback"
    try:
        with urllib.request.urlopen(issuer + "/.well-known/oauth-authorization-server", timeout=20) as r:
            meta = json.loads(r.read().decode("utf-8"))
        reg = post_json(meta["registration_endpoint"], {
            "client_name": args.client_name,
            "redirect_uris": [redirect_uri],
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
            "token_endpoint_auth_method": "none",
            "scope": args.scope,
        })
    except (urllib.error.URLError, OSError, ValueError, KeyError) as exc:
        detail = _error_detail(exc) if isinstance(exc, urllib.error.HTTPError) else ""
        print(f"discovery/registration failed: {exc}" + (f": {detail}" if detail else ""), file=sys.stderr)
        return 1
    client_id = reg["client_id"]
    verifier = b64url(secrets.token_bytes(48))
    challenge = b64url(hashlib.sha256(verifier.encode("ascii")).digest())
    state = secrets.token_urlsafe(24)
    params = {
        "response_type": "code",
        "client_id": client_id,
        "redirect_uri": redirect_uri,
        "scope": args.scope,
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "resource": args.resource,
    }
    auth_url = meta["authorization_endpoint"] + "?" + urllib.parse.urlencode(params)
    result: dict = {"done": False}

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            u = urllib.parse.urlparse(self.path)
            q = urllib.parse.parse_qs(u.query)
            if u.path != "/callback":
                self.send_response(404)
                self.end_headers()
                return
            if q.get("state", [""])[0] != state:
                self.send_response(400)
                self.end_headers()
                self.wfile.write(b"state mismatch")
                return
            code = q.get("code", [""])[0]
            err = q.get("error", [""])[0]
            msg = ("<html><body>授权已完成，可关闭此页返回对话。" if code else
                   f"<html><body>授权失败: {err or 'missing code'}").encode("utf-8")
            self.send_response(200 if code else 400)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            result.update({"done": True, "code": code, "error": err})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            with contextlib.suppress(OSError):
                self.wfile.write(msg)

    class Reuse(http.server.HTTPServer):
        allow_reuse_address = True

    try:
        server = Reuse(("127.0.0.1", args.port), Handler)
    except OSError as exc:
        print(f"could not listen on 127.0.0.1:{args.port} ({exc}); try --port", file=sys.stderr)
        return 1
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print(f"redirect_uri: {redirect_uri}")
    print(f"token_file: {path}")
    print(f"scope: {args.scope}")
    print(f"authorization_url: {auth_url}")
    print("Open the URL above in a browser; waiting for the callback...")
    sys.stdout.flush()
    deadline = time.time() + args.timeout
    try:
        while not result.get("done") and time.time() < deadline:
            time.sleep(0.5)
    except KeyboardInterrupt:
        result["error"] = "interrupted"
    finally:
        server.shutdown()
        server.server_close()
    if not result.get("done"):
        print("no callback arrived before the timeout", file=sys.stderr)
        return 2
    if result.get("error") or not result.get("code"):
        print("authorization failed: " + str(result.get("error") or "missing code"), file=sys.stderr)
        return 3
    try:
        tok = post_form(meta["token_endpoint"], {
            "grant_type": "authorization_code",
            "code": result["code"],
            "redirect_uri": redirect_uri,
            "client_id": client_id,
            "code_verifier": verifier,
            "resource": args.resource,
        })
    except (urllib.error.URLError, OSError, ValueError) as exc:
        detail = _error_detail(exc) if isinstance(exc, urllib.error.HTTPError) else ""
        print(f"token exchange failed: {exc}" + (f": {detail}" if detail else ""), file=sys.stderr)
        return 4
    if not isinstance(tok.get("access_token"), str) or not tok["access_token"]:
        print("token exchange answer had no access_token", file=sys.stderr)
        return 4
    now_ms = int(time.time() * 1000)
    tokens = {
        "access_token": tok["access_token"],
        "token_type": tok.get("token_type", "Bearer"),
        "expires_in": tok.get("expires_in"),
        "refresh_token": tok.get("refresh_token"),
        "scope": tok.get("scope") or args.scope,
    }
    record = {
        "issuer": issuer,
        "resource": args.resource,
        "token_endpoint": meta["token_endpoint"],
        "client": reg,
        "redirect_uri": redirect_uri,
        "scope": tok.get("scope") or args.scope,
        "tokens": tokens,
        "obtained_at": now_ms,
    }
    if isinstance(tok.get("expires_in"), (int, float)) and not isinstance(tok.get("expires_in"), bool) \
            and tok["expires_in"] > 0:
        record["expires_at"] = now_ms + int(float(tok["expires_in"]) * 1000)
    try:
        save_record(path, record)
    except OSError as exc:
        print(f"could not write the token file {path}: {exc}", file=sys.stderr)
        return 5
    print(f"saved tokens to {path} (scope={record['scope']}, expires_in={tokens['expires_in']}, "
          f"has_refresh={bool(tokens['refresh_token'])})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
