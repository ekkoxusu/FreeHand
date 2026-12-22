"""Built-in `bots` MCP seam and `freehand bot` / `freehand schedule` CLI seam against a test server."""
from __future__ import annotations

import json
import threading

import pytest

from freehand import bots, cli, daemon, server, session


class Server:
    def __init__(self, tmp_path):
        tmp_path.mkdir(exist_ok=True)
        self.httpd, self.hub = server.make_server(tmp_path, 0)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        state = {"url": server.address(self.httpd, self.hub), "token": self.hub.token, "pid": 0}
        path = daemon.state_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(state), encoding="utf-8")
        self.path = path

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.path.unlink(missing_ok=True)


@pytest.fixture()
def srv(tmp_path):
    s = Server(tmp_path / "serve")
    yield s
    s.close()


def test_bots_tools_are_listed_and_callable_over_stdio(tmp_path, isolated_home, srv, capsys, monkeypatch):
    assert cli.main(["mcp"]) == 0
    assert "bots" in capsys.readouterr().out
    assert cli.main(["mcp", "tools", "bots"]) == 0
    out = capsys.readouterr().out
    for name in ("list_bots", "get_bot", "send_message", "inbox", "read_thread", "reply", "call_bot",
                 "schedule_list", "schedule_add", "schedule_remove", "schedule_toggle", "schedule_run_now",
                 "memory_search", "memory_write"):
        assert name in out, name
    assert cli.main(["mcp", "add", "bots", "--", "x"]) == 2
    assert cli.main(["mcp", "remove", "bots"]) == 2
    capsys.readouterr()

    bots.create_bot("alpha", name="Alpha")
    bots.create_bot("beta", name="Beta")
    calls = []

    def runner(bot_id, session_id, text):
        calls.append((bot_id, text))
        return "beta answer" if bot_id == "beta" else "alpha noted"

    srv.hub.a2a.runner = runner
    monkeypatch.setenv("FREEHAND_BOT_ID", "alpha")
    assert cli.main(["mcp", "call", "bots", "list_bots"]) == 0
    listed = json.loads(capsys.readouterr().out)
    assert {b["id"] for b in listed} >= {"alpha", "beta", "default"}
    assert all(b["has_avatar"] is False and "avatar_url" not in b for b in listed)
    assert cli.main(["mcp", "call", "bots", "get_bot", '{"id": "beta"}']) == 0
    detail = json.loads(capsys.readouterr().out)
    assert detail["id"] == "beta" and detail["name"] == "Beta"

    assert cli.main(["mcp", "call", "bots", "send_message",
                     '{"to": "beta", "type": "ask", "subject": "Hello", "body": "question"}']) == 0
    sent = json.loads(capsys.readouterr().out)
    assert sent["message_id"] and sent["thread_id"]
    assert srv.hub.a2a.wait_idle()
    assert [c[0] for c in calls] == ["beta", "alpha"]
    assert cli.main(["mcp", "call", "bots", "inbox", '{"unread_only": true}']) == 0
    inbox = json.loads(capsys.readouterr().out)
    assert any("beta answer" in m["body"] for m in inbox["messages"])
    assert cli.main(["mcp", "call", "bots", "read_thread", json.dumps({"thread_id": sent["thread_id"]})]) == 0
    thread = json.loads(capsys.readouterr().out)
    assert [m["type"] for m in thread["messages"]] == ["ask", "reply"]
    assert cli.main(["mcp", "call", "bots", "inbox", '{"unread_only": true}']) == 0
    assert json.loads(capsys.readouterr().out)["unread"] == 0

    # explicit reply from beta to a fresh ask, then sync call_bot from alpha
    assert cli.main(["mcp", "call", "bots", "send_message",
                     '{"to": "beta", "type": "ask", "subject": "Q", "body": "body"}']) == 0
    fresh = json.loads(capsys.readouterr().out)
    assert srv.hub.a2a.wait_idle()
    monkeypatch.setenv("FREEHAND_BOT_ID", "beta")
    assert cli.main(["mcp", "call", "bots", "reply",
                     json.dumps({"message_id": fresh["message_id"], "body": "explicit"} )]) == 0
    capsys.readouterr()
    assert srv.hub.a2a.wait_idle()
    monkeypatch.setenv("FREEHAND_BOT_ID", "alpha")
    assert cli.main(["mcp", "call", "bots", "call_bot", '{"to": "beta", "task": "do it", "timeout_s": 5}']) == 0
    assert capsys.readouterr().out.strip() == "beta answer"

    # schedules and memory are scoped to the calling bot
    assert cli.main(["mcp", "call", "bots", "schedule_add",
                     '{"name": "daily", "cron": "0 9 * * *", "prompt": "report"}']) == 0
    capsys.readouterr()
    assert (bots.bot_dir("alpha") / "schedules" / "daily.json").is_file()
    assert not (bots.bot_dir("beta") / "schedules" / "daily.json").exists()
    assert cli.main(["mcp", "call", "bots", "schedule_list"]) == 0
    assert [s["name"] for s in json.loads(capsys.readouterr().out)["schedules"]] == ["daily"]
    assert cli.main(["mcp", "call", "bots", "schedule_toggle", '{"name": "daily", "enabled": false}']) == 0
    capsys.readouterr()
    srv.hub.scheduler.runner = lambda bot_id, sid, prompt: ("ok", "")
    assert cli.main(["mcp", "call", "bots", "schedule_run_now", '{"name": "daily"}']) == 0
    capsys.readouterr()
    assert srv.hub.scheduler.wait_idle()
    assert cli.main(["mcp", "call", "bots", "schedule_remove", '{"name": "daily"}']) == 0
    capsys.readouterr()
    assert cli.main(["mcp", "call", "bots", "memory_write",
                     '{"file": "MEMORY.md", "content": "remember the milk\\n", "mode": "append"}']) == 0
    capsys.readouterr()
    assert cli.main(["mcp", "call", "bots", "memory_search", '{"query": "milk"}']) == 0
    hits = json.loads(capsys.readouterr().out)["hits"]
    assert hits and hits[0]["file"] == "MEMORY.md"
    assert not (bots.bot_dir("beta") / "MEMORY.md").read_text().strip()

    # without an identity the acting tools refuse clearly
    monkeypatch.delenv("FREEHAND_BOT_ID")
    assert cli.main(["mcp", "call", "bots", "inbox", "{}"]) == 1
    captured = capsys.readouterr()
    assert "FREEHAND_BOT_ID" in captured.out + captured.err


def test_mcp_whitelist_restricts_a_bot_session(tmp_path, isolated_home, srv, capsys, monkeypatch):
    session.save_setting("mcp_servers", {"files": {"command": "true"}, "docs": {"url": "http://127.0.0.1:9/mcp"}})
    bots.ensure_default()
    bots.create_bot("plain")
    bots.create_bot("limited", mcp_servers=["files"])

    # no bot env: the person's terminal sees everything plus the built-in bots server
    assert cli.main(["mcp", "list"]) == 0
    out = capsys.readouterr().out
    assert "bots" in out and "files" in out and "docs" in out

    monkeypatch.setenv("FREEHAND_BOT_ID", "plain")
    assert cli.main(["mcp", "list"]) == 0
    out = capsys.readouterr().out
    assert "bots" in out and "files" not in out and "docs" not in out
    assert cli.main(["mcp", "tools", "files"]) == 2
    assert "not enabled for bot 'plain'" in capsys.readouterr().err
    assert cli.main(["mcp", "tools", "bots"]) == 0
    capsys.readouterr()
    assert cli.main(["mcp", "add", "x", "--url", "http://x"]) == 2
    assert "bot session" in capsys.readouterr().err

    monkeypatch.setenv("FREEHAND_BOT_ID", "limited")
    assert cli.main(["mcp", "list"]) == 0
    out = capsys.readouterr().out
    assert "bots" in out and "files" in out and "docs" not in out
    assert cli.main(["mcp", "tools", "docs"]) == 2
    assert "not enabled for bot 'limited'" in capsys.readouterr().err


def test_bot_and_schedule_cli_commands(tmp_path, isolated_home, srv, capsys, monkeypatch):
    # without a running server the error says what to do
    srv.path.unlink()
    assert cli.main(["bot", "list"]) == 1
    assert "No running Freehand web server" in capsys.readouterr().err
    srv.path.write_text(json.dumps({"url": server.address(srv.httpd, srv.hub), "token": srv.hub.token}))

    assert cli.main(["bot", "create", "helper", "--name", "Helper", "--description", "chores",
                     "--soul", "# Soul\n"]) == 0
    assert "Created bot helper" in capsys.readouterr().out
    assert (bots.bot_dir("helper") / "SOUL.md").read_text() == "# Soul\n"
    assert cli.main(["bot", "list"]) == 0
    assert "helper" in capsys.readouterr().out
    assert cli.main(["bot", "show", "helper", "--json"]) == 0
    detail = json.loads(capsys.readouterr().out)
    assert detail["bot"]["name"] == "Helper" and detail["soul"] == "# Soul\n"

    calls = []

    def runner(bot_id, session_id, text):
        calls.append((bot_id, text))
        return "pong"

    srv.hub.a2a.runner = runner
    assert cli.main(["bot", "msg", "helper", "ping", "--from", "default", "--subject", "Hi"]) == 0
    sent = capsys.readouterr().out
    assert "thread" in sent
    assert srv.hub.a2a.wait_idle()
    assert calls[0][0] == "helper" and "ping" in calls[0][1]
    assert cli.main(["bot", "inbox", "--bot", "helper", "--json"]) == 0
    inbox = json.loads(capsys.readouterr().out)
    ask = next(m for m in inbox["messages"] if m["type"] == "ask")
    assert cli.main(["bot", "read", ask["thread_id"], "--bot", "helper", "--json"]) == 0
    thread = json.loads(capsys.readouterr().out)
    assert any(m["type"] == "reply" for m in thread["messages"])
    assert cli.main(["bot", "reply", ask["id"], "explicit", "--from", "helper"]) == 0
    capsys.readouterr()
    assert srv.hub.a2a.wait_idle()
    assert cli.main(["bot", "call", "helper", "do it", "--from", "default"]) == 0
    assert capsys.readouterr().out.strip() == "pong"

    # identity from FREEHAND_BOT_ID
    monkeypatch.setenv("FREEHAND_BOT_ID", "helper")
    assert cli.main(["bot", "inbox", "--json"]) == 0
    capsys.readouterr()
    assert cli.main(["schedule", "add", "daily", "--cron", "0 9 * * *", "--prompt", "run"]) == 0
    capsys.readouterr()
    assert (bots.bot_dir("helper") / "schedules" / "daily.json").is_file()
    assert cli.main(["schedule", "list"]) == 0
    assert "daily" in capsys.readouterr().out
    assert cli.main(["schedule", "toggle", "daily", "off"]) == 0
    assert "off" in capsys.readouterr().out
    srv.hub.scheduler.runner = lambda bot_id, sid, prompt: ("ok", "")
    assert cli.main(["schedule", "run", "daily"]) == 0
    assert "started" in capsys.readouterr().out
    assert srv.hub.scheduler.wait_idle()
    assert cli.main(["schedule", "history", "daily"]) == 0
    assert "ok" in capsys.readouterr().out
    assert cli.main(["schedule", "remove", "daily"]) == 0
    capsys.readouterr()
    assert cli.main(["schedule", "list"]) == 0
    assert "No schedules" in capsys.readouterr().out

    monkeypatch.delenv("FREEHAND_BOT_ID")
    assert cli.main(["bot", "msg", "helper", "x"]) == 1
    assert "Which bot" in capsys.readouterr().err
    assert cli.main(["schedule", "list"]) == 1
    assert "Which bot" in capsys.readouterr().err

    assert cli.main(["bot", "remove", "helper"]) == 0
    assert "Removed bot helper" in capsys.readouterr().out
    assert cli.main(["bot", "remove", "default"]) == 1
    assert "cannot be deleted" in capsys.readouterr().err
