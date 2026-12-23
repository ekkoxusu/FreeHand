"""HTTP API seam: bot CRUD, memory/soul, schedules, A2A inbox/threads, sessions per bot and /ag-ui bot param."""
from __future__ import annotations

import base64
import json
import os
import threading
import time
import urllib.error
import urllib.request

import pytest

from fake_providers import FakeChat
from freehand import bots, schedules, server, session
from freehand.control import history
from freehand.runtime import auth


class Client:
    def __init__(self, tmp_path):
        tmp_path.mkdir(exist_ok=True)
        self.httpd, self.hub = server.make_server(tmp_path, 0)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def request(self, path, body=None):
        headers = {"Authorization": f"Bearer {self.hub.token}"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=None if body is None else json.dumps(body).encode(),
                                     headers=headers, method="GET" if body is None else "POST")
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as exc:
            raw = exc.read()
            return exc.code, json.loads(raw) if raw.startswith(b"{") else {"text": raw.decode()}

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture()
def client(tmp_path):
    c = Client(tmp_path)
    yield c
    c.close()


def wait_for(cond, timeout=5.0, what="condition"):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return
        time.sleep(0.01)
    raise AssertionError(f"timed out waiting for {what}")


def test_bot_crud_soul_memory_and_delete(tmp_path, client):
    status, created = client.request("/api/bots", {"id": "Bad_ID"})
    assert status == 400
    status, created = client.request("/api/bots", {
        "id": "helper", "name": "Helper", "description": "does chores", "model": "m-1",
        "provider": "openai-chat", "soul": "# Custom soul\n"})
    assert status == 200
    root = auth.home() / "bots" / "helper"
    assert (root / "bot.json").is_file() and (root / "SOUL.md").read_text() == "# Custom soul\n"
    for sub in ("workspace", "memory", "skills", "commands", "schedules", "tools"):
        assert (root / sub).is_dir()
    assert client.request("/api/bots", {"id": "helper"})[0] == 409

    status, listed = client.request("/api/bots")
    assert status == 200 and "helper" in [b["id"] for b in listed["bots"]]
    assert "default" in [b["id"] for b in listed["bots"]]

    status, detail = client.request("/api/bots/helper")
    assert status == 200 and detail["bot"]["name"] == "Helper" and detail["soul"].startswith("# Custom soul")
    assert detail["workspace"] == str(root / "workspace")

    # update config, soul and memory
    status, updated = client.request("/api/bots/helper", {"name": "Helper 2", "description": "new",
                                                          "mcp_servers": ["files"]})
    assert status == 200 and updated["bot"]["name"] == "Helper 2"
    assert json.loads((root / "bot.json").read_text())["mcp_servers"] == ["files"]
    assert client.request("/api/bots/helper/soul", {"content": "# New soul\n"})[0] == 200
    assert (root / "SOUL.md").read_text() == "# New soul\n"
    assert client.request("/api/bots/helper/memory", {"file": "MEMORY.md", "content": "fact one\n",
                                                      "mode": "append"})[0] == 200
    assert client.request("/api/bots/helper/memory", {"file": "memory/notes.md", "content": "note body\n",
                                                      "mode": "replace"})[0] == 200
    status, files = client.request("/api/bots/helper/memory")
    assert status == 200 and [f["name"] for f in files["files"]] == ["MEMORY.md", "memory/notes.md"]
    status, search = client.request("/api/bots/helper/memory/search?q=fact")
    assert status == 200 and search["hits"][0]["file"] == "MEMORY.md"
    assert client.request("/api/bots/helper/memory", {"file": "../SOUL.md", "content": "x"})[0] == 400
    # delete: default refused, others moved out of bots/
    assert client.request("/api/bots/default/delete", {})[0] == 400
    assert client.request("/api/bots/helper/delete", {})[0] == 200
    assert not (root / "bot.json").exists()
    assert client.request("/api/bots/helper")[0] == 400


def test_sessions_belong_to_a_bot_and_default_to_its_workspace(tmp_path, client):
    custom = tmp_path / "custom-ws"
    custom.mkdir()
    assert client.request("/api/bots", {"id": "coder", "model": "m-2", "workspace": str(custom)})[0] == 200
    status, made = client.request("/api/sessions", {"bot": "coder"})
    assert status == 200
    d = session.sessions_dir() / made["id"]
    info = session.info(d)
    cfg = json.loads((d / "config.json").read_text())
    assert info["bot"] == "coder" and info["cwd"] == str(custom.resolve())
    assert cfg["bot"] == "coder" and cfg["model"] == "m-2"
    assert cfg["bot_tools_dir"] == str(auth.home() / "bots" / "coder" / "tools")
    # the default bot uses its own workspace when selected explicitly
    status, made2 = client.request("/api/sessions", {"bot": "default"})
    assert status == 200
    info2 = session.info(session.sessions_dir() / made2["id"])
    assert info2["bot"] == "default" and info2["cwd"] == str((auth.home() / "bots" / "default" / "workspace").resolve())
    # a configured workspace that disappeared is a clear error
    bot_json = auth.home() / "bots" / "coder" / "bot.json"
    data = json.loads(bot_json.read_text())
    data["workspace"] = str(tmp_path / "gone")
    bot_json.write_text(json.dumps(data))
    status, err = client.request("/api/sessions", {"bot": "coder"})
    assert status == 400 and "does not exist" in err["error"]
    assert client.request("/api/sessions", {"bot": "nobody"})[0] == 400


def test_a2a_and_schedule_endpoints(tmp_path, client):
    assert client.request("/api/bots", {"id": "alpha"})[0] == 200
    assert client.request("/api/bots", {"id": "beta"})[0] == 200
    calls = []

    def runner(bot_id, session_id, text):
        calls.append((bot_id, text))
        return "beta says hi" if bot_id == "beta" else "alpha noted"

    client.hub.a2a.runner = runner
    status, sent = client.request("/api/a2a/send", {"from": "alpha", "to": "beta", "type": "ask",
                                                    "subject": "Hello", "body": "ping"})
    assert status == 200 and sent["message_id"] and sent["thread_id"]
    assert client.hub.a2a.wait_idle()
    assert [c[0] for c in calls] == ["beta", "alpha"]
    status, inbox = client.request("/api/bots/alpha/inbox")
    assert status == 200 and any(m["type"] == "reply" and "beta says hi" in m["body"] for m in inbox["messages"])
    assert inbox["unread"] >= 1
    status, threads = client.request("/api/bots/alpha/threads")
    assert status == 200 and threads["threads"][0]["thread_id"] == sent["thread_id"]
    status, thread = client.request(f"/api/bots/alpha/threads/{sent['thread_id']}")
    assert status == 200 and len(thread["messages"]) == 2 and thread["sessions"]
    assert client.request("/api/bots/alpha/inbox")[1]["unread"] == 0
    # reply and sync call through the API
    status, replied = client.request("/api/a2a/reply", {"from": "beta", "message_id": sent["message_id"],
                                                        "body": "late reply"})
    assert status == 200 and replied["message"]["type"] == "reply"
    assert client.hub.a2a.wait_idle()
    status, called = client.request("/api/a2a/call", {"from": "alpha", "to": "beta", "task": "quick"})
    assert status == 200 and called["status"] == "ok" and "beta says hi" in called["reply"]

    # schedules CRUD + run now
    run_calls = []

    def sched_runner(bot_id, session_id, prompt):
        run_calls.append((bot_id, session_id, prompt))
        return ("ok", "")

    client.hub.scheduler.runner = sched_runner
    status, added = client.request("/api/bots/alpha/schedules", {"name": "daily", "cron": "0 9 * * *",
                                                                 "prompt": "do it"})
    assert status == 200 and added["schedule"]["name"] == "daily"
    status, listed = client.request("/api/bots/alpha/schedules")
    assert status == 200 and [s["name"] for s in listed["schedules"]] == ["daily"]
    status, toggled = client.request("/api/bots/alpha/schedules/daily/toggle", {"enabled": False})
    assert status == 200 and toggled["schedule"]["enabled"] is False
    status, ran = client.request("/api/bots/alpha/schedules/daily/run", {})
    assert status == 200 and ran["status"] == "started"
    assert client.hub.scheduler.wait_idle()
    assert run_calls and run_calls[0][0] == "alpha" and run_calls[0][2] == "do it"
    status, listed = client.request("/api/bots/alpha/schedules")
    assert status == 200 and listed["runs"][0]["status"] == "ok"
    assert client.request("/api/bots/alpha/schedules/daily/delete", {})[0] == 200
    assert client.request("/api/bots/alpha/schedules")[1]["schedules"] == []
    assert client.request("/api/bots/alpha/schedules", {"name": "bad", "cron": "nope", "prompt": "x"})[0] == 400


def test_agui_accepts_a_bot_parameter_and_defaults_to_default(tmp_path, isolated_home):
    srv = FakeChat([{"content": "hello from bot"}, {"content": "hello default"}])
    work = tmp_path / "work"
    work.mkdir()
    isolated_home.mkdir(parents=True, exist_ok=True)
    (isolated_home / "config.json").write_text(json.dumps({
        "provider": "openai-chat", "model": "fake", "api_base": srv.url + "/v1",
        "auth": "api_key", "api_key_env": "TEST_KEY"}))
    (isolated_home / "auth.json").write_text(json.dumps({"api_keys": {"TEST_KEY": "k"}}))
    httpd, hub = server.make_server(work, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    token = hub.token

    def run(body):
        req = urllib.request.Request(base + "/ag-ui", data=json.dumps(body).encode(), method="POST",
                                     headers={"Authorization": f"Bearer {token}",
                                              "Content-Type": "application/json"})
        events = []
        with urllib.request.urlopen(req, timeout=60) as res:
            for raw in res:
                line = raw.decode("utf-8", "replace").strip()
                if line.startswith("data:"):
                    events.append(json.loads(line[5:].strip()))
        return events

    try:
        req = urllib.request.Request(base + "/api/bots", data=json.dumps({"id": "helper"}).encode(), method="POST",
                                     headers={"Authorization": f"Bearer {token}",
                                              "Content-Type": "application/json"})
        assert urllib.request.urlopen(req, timeout=10).status == 200
        events = run({"threadId": "t-helper", "runId": "r1", "protocolVersion": "1.0", "bot": "helper",
                      "messages": [{"id": "m1", "role": "user", "content": "hi"}],
                      "tools": [], "context": [], "state": {}})
        assert events[-1]["type"] == "RUN_FINISHED"
        sessions = [session.info(d) for d in session.sessions_dir().iterdir() if (d / "session.json").is_file()]
        helper = next(s for s in sessions if s.get("bot") == "helper")
        assert helper["cwd"] == str((auth.home() / "bots" / "helper" / "workspace").resolve())

        events = run({"threadId": "t-default", "runId": "r2", "protocolVersion": "1.0",
                      "messages": [{"id": "m1", "role": "user", "content": "hi"}],
                      "tools": [], "context": [], "state": {}})
        assert events[-1]["type"] == "RUN_FINISHED"
        sessions = [session.info(d) for d in session.sessions_dir().iterdir() if (d / "session.json").is_file()]
        default = next(s for s in sessions if s.get("bot") == "default")
        assert default["cwd"] == str((auth.home() / "bots" / "default" / "workspace").resolve())
    finally:
        httpd.shutdown()
        httpd.server_close()
        srv.close()


def test_state_overview_lists_bots_with_sessions_and_unread(tmp_path, client):
    assert client.request("/api/bots", {"id": "alpha"})[0] == 200
    sid = client.request("/api/sessions", {"bot": "alpha"})[1]["id"]
    d = session.sessions_dir() / sid
    (d / ".state").mkdir(exist_ok=True)
    (d / ".state" / "meta.json").write_text(json.dumps({"turn": 1}))
    status, state = client.request("/api/state")
    assert status == 200
    alpha = next(b for b in state["bots"] if b["id"] == "alpha")
    assert [s["id"] for s in alpha["sessions"]] == [sid]
    assert alpha["sessions"][0]["bot"] == "alpha"
    assert "unread" in alpha and "schedules" in alpha


PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
JPEG_HEADER = b"\xff\xd8\xff\xe0" + b"\x00" * 16


def test_bot_avatar_upload_serve_replace_remove_and_direct_files(tmp_path, client):
    def raw(path, token=True):
        headers = {"Authorization": f"Bearer {client.hub.token}"} if token else {}
        req = urllib.request.Request(client.base + path, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.status, resp.headers.get("Content-Type"), resp.read()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.headers.get("Content-Type"), exc.read()

    assert client.request("/api/bots", {"id": "avatar", "name": "Avatar Bot"})[0] == 200
    status, detail = client.request("/api/bots/avatar")
    assert status == 200
    for part in (detail["bot"], detail["summary"]):
        assert part["has_avatar"] is False and part["avatar_url"] is None
    status, listed = client.request("/api/bots")
    row = next(b for b in listed["bots"] if b["id"] == "avatar")
    assert row["has_avatar"] is False and row["avatar_url"] is None
    status, state = client.request("/api/state")
    state_row = next(b for b in state["bots"] if b["id"] == "avatar")
    assert state_row["has_avatar"] is False and state_row["avatar_url"] is None

    status, saved = client.request(
        "/api/bots/avatar/avatar",
        {"data": "data:image/png;base64," + base64.b64encode(PNG_1X1).decode()})
    assert status == 200
    assert saved["bot"]["has_avatar"] is True
    url = saved["bot"]["avatar_url"]
    assert url and url.startswith("/api/bots/avatar/avatar?") and "v=" in url
    assert (bots.bot_dir("avatar") / "avatar.png").read_bytes() == PNG_1X1
    status, listed = client.request("/api/bots")
    row = next(b for b in listed["bots"] if b["id"] == "avatar")
    assert row["has_avatar"] is True and row["avatar_url"]
    status, detail = client.request("/api/bots/avatar")
    assert detail["bot"]["has_avatar"] is True
    assert detail["summary"]["avatar_url"] == detail["bot"]["avatar_url"]
    status, state = client.request("/api/state")
    state_row = next(b for b in state["bots"] if b["id"] == "avatar")
    assert state_row["has_avatar"] is True and state_row["avatar_url"]
    status, ticket = client.request("/api/ticket?scope=/api/bots/avatar/avatar")
    assert status == 200 and ticket["ticket"]

    # <img>-style load via the issued ticket, without the bearer token
    status, kind, body = raw(url, token=False)
    assert status == 200 and kind == "image/png" and body == PNG_1X1
    assert raw("/api/bots/avatar/avatar", token=False)[0] == 403
    assert raw("/api/bots/avatar/avatar")[0] == 200

    # validation errors
    assert client.request("/api/bots/avatar/avatar", {"data": "not-base64!!"})[0] == 400
    assert client.request("/api/bots/avatar/avatar",
                          {"data": base64.b64encode(b"plain text").decode()})[0] == 400
    assert client.request("/api/bots/avatar/avatar",
                          {"data": base64.b64encode(PNG_1X1 + b"\x00" * (2 * 1024 * 1024)).decode()})[0] == 413
    assert client.request("/api/bots/nobody/avatar",
                          {"data": base64.b64encode(PNG_1X1).decode()})[0] == 400

    # replace png with jpeg: old file cleared and URL version changes
    status, replaced = client.request("/api/bots/avatar/avatar",
                                      {"data": base64.b64encode(JPEG_HEADER).decode(), "name": "face.jpg"})
    assert status == 200
    assert replaced["bot"]["avatar_url"] != url
    root = bots.bot_dir("avatar")
    assert not (root / "avatar.png").exists() and (root / "avatar.jpg").read_bytes() == JPEG_HEADER
    status, kind, body = raw(replaced["bot"]["avatar_url"], token=False)
    assert status == 200 and kind == "image/jpeg" and body == JPEG_HEADER

    # remove
    status, removed = client.request("/api/bots/avatar/avatar", {"remove": True})
    assert status == 200 and removed["bot"]["has_avatar"] is False and removed["bot"]["avatar_url"] is None
    assert not list(root.glob("avatar.*"))
    assert raw("/api/bots/avatar/avatar")[0] == 404

    # files placed straight into the bot folder are detected; newest format wins; forged extension is ignored
    assert client.request("/api/bots", {"id": "direct", "name": "Direct"})[0] == 200
    direct = bots.bot_dir("direct")
    png_file = direct / "avatar.png"
    png_file.write_bytes(PNG_1X1)
    os.utime(png_file, (1000, 1000))
    webp_file = direct / "avatar.webp"
    webp_file.write_bytes(b"RIFF" + (4).to_bytes(4, "little") + b"WEBP" + b"\x00" * 8)
    os.utime(webp_file, (2000, 2000))
    status, detail = client.request("/api/bots/direct")
    assert detail["bot"]["has_avatar"] is True
    status, kind, body = raw(detail["bot"]["avatar_url"], token=False)
    assert status == 200 and kind == "image/webp"
    assert client.request("/api/bots", {"id": "forged", "name": "Forged"})[0] == 200
    (bots.bot_dir("forged") / "avatar.png").write_bytes(b"<svg></svg>")
    status, detail = client.request("/api/bots/forged")
    assert detail["bot"]["has_avatar"] is False and detail["bot"]["avatar_url"] is None


def _fake_model(tmp_path, isolated_home, script):
    srv = FakeChat(script)
    isolated_home.mkdir(parents=True, exist_ok=True)
    (isolated_home / "config.json").write_text(json.dumps({
        "provider": "openai-chat", "model": "fake", "api_base": srv.url + "/v1",
        "auth": "api_key", "api_key_env": "TEST_KEY"}))
    (isolated_home / "auth.json").write_text(json.dumps({"api_keys": {"TEST_KEY": "k"}}))
    work = tmp_path / "work"
    work.mkdir(exist_ok=True)
    httpd, hub = server.make_server(work, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return srv, httpd, hub


def _request(base, token, path, body=None, timeout=20):
    headers = {"Authorization": f"Bearer {token}"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(base + path, data=None if body is None else json.dumps(body).encode(),
                                 headers=headers, method="GET" if body is None else "POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        return exc.code, json.loads(raw) if raw.startswith(b"{") else {"text": raw.decode()}


def test_schedule_run_with_fake_model_records_ok_and_keeps_the_reply(tmp_path, isolated_home):
    srv, httpd, hub = _fake_model(tmp_path, isolated_home, [{"content": "TICK"}])
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        bots.create_bot("acc-b")
        schedules.add_schedule("acc-b", "tick", at="2026-01-01T09:00:00", prompt="TICK")
        status, ran = _request(base, hub.token, "/api/bots/acc-b/schedules/tick/run", {})
        assert status == 200 and ran["status"] == "started"
        assert hub.scheduler.wait_idle()
        runs = schedules.runs("acc-b")
        assert len(runs) == 1
        assert runs[0]["status"] == "ok" and runs[0]["error"] == ""
        sid = runs[0]["session_id"]
        assert sid
        hist = history(session.sessions_dir() / sid)
        assert any(h["type"] == "assistant" and "TICK" in str(h.get("text", "")) for h in hist)
        assert srv.requests
    finally:
        httpd.shutdown()
        httpd.server_close()
        srv.close()


def test_call_bot_returns_final_text_without_an_explicit_reply_tool(tmp_path, isolated_home):
    srv, httpd, hub = _fake_model(tmp_path, isolated_home, [{"content": "FINAL ANSWER"}])
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        bots.create_bot("caller")
        bots.create_bot("worker")
        status, result = _request(base, hub.token, "/api/a2a/call",
                                  {"from": "caller", "to": "worker", "task": "say hi", "timeout_s": 2}, timeout=20)
        assert status == 200
        assert result["status"] == "ok" and result["reply"] == "FINAL ANSWER"
        assert srv.requests
    finally:
        httpd.shutdown()
        httpd.server_close()
        srv.close()


def test_async_ask_auto_replies_with_the_final_text(tmp_path, isolated_home):
    srv, httpd, hub = _fake_model(tmp_path, isolated_home, [{"content": "AUTO REPLY"}, {"content": "noted"}])
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        bots.create_bot("alpha")
        bots.create_bot("beta")
        status, sent = _request(base, hub.token, "/api/a2a/send",
                                {"from": "alpha", "to": "beta", "type": "ask", "subject": "Q", "body": "hello"})
        assert status == 200
        assert hub.a2a.wait_idle(timeout=10)
        status, thread = _request(base, hub.token, f"/api/bots/alpha/threads/{sent['thread_id']}")
        assert status == 200
        replies = [m for m in thread["messages"] if m["type"] == "reply"]
        assert len(replies) == 1
        assert replies[0]["from"] == "beta" and replies[0]["to"] == "alpha"
        assert replies[0]["body"] == "AUTO REPLY" and replies[0]["status"] == "done"
        assert [m["status"] for m in thread["messages"] if m["type"] == "ask"] == ["done"]
        assert len(srv.requests) >= 2          # beta answered, then alpha was woken with the reply
    finally:
        httpd.shutdown()
        httpd.server_close()
        srv.close()


def test_reorder_bots_api(tmp_path, isolated_home):
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        bots.create_bot("alpha")
        bots.create_bot("beta")
        status, data = _request(base, hub.token, "/api/bots/reorder", {"ids": ["beta", "default", "alpha"]})
        assert status == 200
        assert [b["id"] for b in data["bots"][:3]] == ["beta", "default", "alpha"]
        status, listed = _request(base, hub.token, "/api/bots")
        assert status == 200
        assert [b["id"] for b in listed["bots"][:3]] == ["beta", "default", "alpha"]
    finally:
        httpd.shutdown()
        httpd.server_close()
