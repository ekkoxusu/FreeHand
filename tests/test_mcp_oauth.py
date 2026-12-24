"""OAuth for HTTP MCP servers, against a local fake OAuth + MCP server: stored token, expiry refresh, 401 retry,
failure, concurrency and unchanged plain-HTTP behaviour."""
from __future__ import annotations

import json
import os
import stat
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from freehand import cli, mcp, session

RESOURCE = "https://vpn.example/devops/api/mcp"


class FakeServer:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.access = "access-1"
        self.refresh = "refresh-1"
        self.generation = 1
        self.token_calls: list[dict[str, str]] = []
        self.mcp_auths: list[str | None] = []
        self.token_delay = 0.0
        self.reject_all = False
        server = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def _send(self, status: int, obj: object = b"", kind: str | None = "application/json") -> None:
                body = obj if isinstance(obj, bytes) else json.dumps(obj).encode("utf-8")
                self.send_response(status)
                if kind:
                    self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                if body:
                    self.wfile.write(body)

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                path = urllib.parse.urlparse(self.path).path
                if path == "/token":
                    form = {k: v[0] for k, v in urllib.parse.parse_qs(raw.decode("utf-8")).items()}
                    with server.lock:
                        server.token_calls.append(form)
                    if server.token_delay:
                        time.sleep(server.token_delay)
                    with server.lock:
                        ok = (form == {"grant_type": "refresh_token", "refresh_token": server.refresh,
                                       "client_id": "client-1", "resource": RESOURCE})
                        if ok:
                            server.generation += 1
                            server.access = f"access-{server.generation}"
                            server.refresh = f"refresh-{server.generation}"
                            answer = {"access_token": server.access, "refresh_token": server.refresh,
                                      "token_type": "Bearer", "expires_in": 3600, "scope": "portal:read"}
                    if ok:
                        self._send(200, answer)
                    else:
                        self._send(400, {"error": "invalid_grant", "error_description": "refresh token rejected"})
                    return
                if path == "/mcp":
                    auth = self.headers.get("Authorization")
                    message = json.loads(raw.decode("utf-8"))
                    with server.lock:
                        server.mcp_auths.append(auth)
                        good = not server.reject_all and auth == f"Bearer {server.access}"
                    if not good:
                        self._send(401, {"error": "unauthorized"})
                        return
                    if "id" not in message:
                        self._send(202, b"", None)
                        return
                    method = message.get("method")
                    if method == "initialize":
                        result: dict = {"protocolVersion": "2025-06-18", "capabilities": {}}
                    elif method == "tools/list":
                        result = {"tools": [{"name": "get_git_tip", "description": "Tip."}]}
                    elif method == "tools/call":
                        args = (message.get("params") or {}).get("arguments") or {}
                        result = {"content": [{"type": "text", "text": "ok: " + str(args.get("project"))}]}
                    else:
                        result = {}
                    self._send(200, {"jsonrpc": "2.0", "id": message["id"], "result": result})
                    return
                self._send(404, {"error": "not found"})

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture()
def fake():
    server = FakeServer()
    yield server
    server.close()


def home() -> Path:
    return Path(os.environ["FREEHAND_HOME"])


def write_record(fake: FakeServer, *, access: str = "access-1", refresh: str | None = "refresh-1",
                 expired: bool = False, expires_in: int = 3600) -> Path:
    path = home() / "oauth" / "srv.json"
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path.parent, 0o700)
    now_ms = int(time.time() * 1000)
    record = {
        "issuer": "https://vpn.example/devops/api",
        "resource": RESOURCE,
        "token_endpoint": fake.url + "/token",
        "client": {"client_id": "client-1", "redirect_uris": ["http://127.0.0.1:8765/callback"]},
        "redirect_uri": "http://127.0.0.1:8765/callback",
        "scope": "portal:read",
        "tokens": {"access_token": access, "token_type": "Bearer", "expires_in": expires_in,
                   "refresh_token": refresh, "scope": "portal:read"},
        "obtained_at": now_ms - (2 * 3600 * 1000 if expired else 0),
    }
    path.write_text(json.dumps(record, indent=1), encoding="utf-8")
    os.chmod(path, 0o600)
    return path


def spec(fake: FakeServer, token_file: str = "oauth/srv.json") -> dict:
    return {"url": fake.url + "/mcp", "oauth": {"token_file": token_file}}


def test_stored_token_is_sent_and_not_refreshed(fake):
    write_record(fake)
    with mcp.Client("srv", spec(fake), timeout=5) as client:
        assert [t["name"] for t in client.tools()] == ["get_git_tip"]
        assert client.call("get_git_tip", {"project": "demo"})["content"][0]["text"] == "ok: demo"
    assert fake.token_calls == []
    assert fake.mcp_auths and set(fake.mcp_auths) == {"Bearer access-1"}


def test_expired_token_is_refreshed_before_the_request_and_written_back(fake):
    path = write_record(fake, expired=True)
    with mcp.Client("srv", spec(fake), timeout=5) as client:
        assert client.call("get_git_tip", {"project": "demo"})["content"][0]["text"] == "ok: demo"
        assert [t["name"] for t in client.tools()] == ["get_git_tip"]
    assert fake.token_calls == [{"grant_type": "refresh_token", "refresh_token": "refresh-1",
                                 "client_id": "client-1", "resource": RESOURCE}]
    assert fake.mcp_auths and set(fake.mcp_auths) == {"Bearer access-2"}
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert saved["tokens"]["access_token"] == "access-2"
    assert saved["tokens"]["refresh_token"] == "refresh-2"
    assert saved["tokens"]["expires_in"] == 3600
    assert saved["expires_at"] == saved["obtained_at"] + 3600 * 1000
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
    assert sorted(p.name for p in path.parent.iterdir()) == ["srv.json", "srv.json.lock"]


def test_a_401_refreshes_and_retries_the_request_once(fake):
    path = write_record(fake, access="stale-access")
    with mcp.Client("srv", spec(fake), timeout=5) as client:
        assert client.call("get_git_tip", {"project": "demo"})["content"][0]["text"] == "ok: demo"
    assert len(fake.token_calls) == 1
    assert fake.mcp_auths[:2] == ["Bearer stale-access", "Bearer access-2"]
    assert json.loads(path.read_text(encoding="utf-8"))["tokens"]["refresh_token"] == "refresh-2"


def test_a_401_after_refresh_is_reported_without_looping(fake):
    write_record(fake, access="stale-access")
    fake.reject_all = True
    with pytest.raises(mcp.McpError, match=r"server answered HTTP 401"):
        with mcp.Client("srv", spec(fake), timeout=5) as client:
            client.tools()
    assert len(fake.token_calls) == 1
    assert len(fake.mcp_auths) == 2


def test_refresh_failure_reports_clearly_and_keeps_old_tokens(fake, capsys):
    path = write_record(fake, expired=True, refresh=None)
    original = path.read_bytes()
    session.save_setting("mcp_servers", {"srv": spec(fake)})
    assert cli.main(["mcp", "tools", "srv"]) == 1
    err = capsys.readouterr().err
    assert "srv: the OAuth token has expired and the token file" in err and "no refresh_token" in err
    assert "scripts/mcp-oauth-login.py" in err
    assert "access-1" not in err
    assert path.read_bytes() == original

    # a rejected refresh reports the server's error and leaves the file byte-for-byte intact
    path = write_record(fake, expired=True, refresh="wrong-refresh")
    kept = path.read_bytes()
    assert cli.main(["mcp", "tools", "srv"]) == 1
    err = capsys.readouterr().err
    assert "srv: OAuth refresh failed (HTTP 400: invalid_grant refresh token rejected)" in err
    assert "scripts/mcp-oauth-login.py" in err
    assert "access-1" not in err and "wrong-refresh" not in err and "refresh-1" not in err
    assert path.read_bytes() == kept


def test_missing_corrupt_and_incomplete_token_files_are_clear_errors(fake, capsys):
    session.save_setting("mcp_servers", {"srv": spec(fake)})
    assert cli.main(["mcp", "tools", "srv"]) == 1
    err = capsys.readouterr().err
    assert "does not exist" in err and "scripts/mcp-oauth-login.py" in err

    path = home() / "oauth" / "srv.json"
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.write_text("{not json", encoding="utf-8")
    os.chmod(path, 0o600)
    assert cli.main(["mcp", "tools", "srv"]) == 1
    err = capsys.readouterr().err
    assert "not valid JSON" in err and "scripts/mcp-oauth-login.py" in err and "{not json" not in err

    path.write_text(json.dumps({"tokens": {}}), encoding="utf-8")
    os.chmod(path, 0o600)
    assert cli.main(["mcp", "tools", "srv"]) == 1
    assert "has no access token" in capsys.readouterr().err


def test_plain_http_without_oauth_is_unchanged(fake):
    plain = {"url": fake.url + "/mcp", "headers": {"Authorization": "Bearer access-1"}}
    with mcp.Client("plain", plain, timeout=5) as client:
        assert [t["name"] for t in client.tools()] == ["get_git_tip"]
    assert fake.token_calls == []
    assert set(fake.mcp_auths) == {"Bearer access-1"}
    bad = {"url": fake.url + "/mcp", "headers": {"Authorization": "Bearer wrong"}}
    with pytest.raises(mcp.McpError, match=r"server answered HTTP 401"):
        with mcp.Client("plain", bad, timeout=5) as client:
            client.tools()
    assert fake.token_calls == []


def test_oauth_setting_needs_a_token_file(fake):
    with pytest.raises(mcp.McpError, match="oauth"):
        mcp.Client("bad", {"url": fake.url + "/mcp", "oauth": {}})


def test_concurrent_clients_refresh_once(fake):
    write_record(fake, expired=True)
    fake.token_delay = 0.3
    results: list[str] = []
    errors: list[BaseException] = []
    barrier = threading.Barrier(3)

    def run() -> None:
        try:
            barrier.wait(5)
            with mcp.Client("srv", spec(fake), timeout=10) as client:
                results.append(client.call("get_git_tip", {"project": "p"})["content"][0]["text"])
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=run) for _ in range(2)]
    for thread in threads:
        thread.start()
    barrier.wait(5)
    for thread in threads:
        thread.join(10)
    assert not errors, errors
    assert results == ["ok: p", "ok: p"]
    assert len(fake.token_calls) == 1
    assert set(fake.mcp_auths) == {"Bearer access-2"}
