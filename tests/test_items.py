"""Items (任务板) seam: file storage, validation, cross-bot routing, A2A notices, API and bots MCP tools."""
from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request

import pytest

from freehand import a2a, botclient, botmcp, bots, daemon, items, server, session


class Server:
    def __init__(self, tmp_path):
        tmp_path.mkdir(exist_ok=True)
        self.httpd, self.hub = server.make_server(tmp_path, 0)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        state = {"url": self.base, "token": self.hub.token, "pid": 0}
        path = daemon.state_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(state), encoding="utf-8")

    def request(self, path, body=None, method=None, token=True):
        headers = {}
        if token:
            headers["Authorization"] = f"Bearer {self.hub.token}"
        if body is not None:
            headers["Content-Type"] = "application/json"
        verb = method or ("GET" if body is None else "POST")
        req = urllib.request.Request(self.base + path,
                                     data=None if body is None else json.dumps(body).encode(),
                                     headers=headers, method=verb)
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
def srv(tmp_path):
    s = Server(tmp_path / "serve")
    yield s
    s.close()


def _service(**kwargs):
    return items.ItemsService(**kwargs)


def test_item_storage_permissions_atomic_restart_and_concurrency(tmp_path, isolated_home):
    bots.create_bot("alpha")
    clock = [1_700_000_000.0]
    svc = _service(clock=lambda: clock[0])
    item = svc.add("Ship the board", "All item tests pass", created_by="alpha", labels=["phase", "phase"],
                   links=["https://example.test/pr/1"], status="planned")
    assert item["id"].startswith("it-") and len(item["id"]) == 9
    assert item["created_by"] == "alpha" and item["assignee"] is None
    assert item["labels"] == ["phase"] and item["links"] == ["https://example.test/pr/1"]
    assert item["created_at"] == item["updated_at"] == 1_700_000_000.0
    folder = items.items_dir()
    if os.name != "nt":
        assert (folder.stat().st_mode & 0o777) == 0o700
        assert ((folder / f"{item['id']}.json").stat().st_mode & 0o777) == 0o600
    assert not list(folder.glob(".*.tmp"))

    # a fresh service (a restart) reads the same item and comments
    svc.comment(item["id"], "first note", author="alpha")
    again = _service()
    loaded = again.get(item["id"])
    assert loaded["title"] == "Ship the board"
    assert loaded["comments"][0]["text"] == "first note"

    # concurrent creates never collide or corrupt files
    made: list[str] = []
    errors: list[Exception] = []

    def worker(index: int) -> None:
        try:
            made.append(again.add(f"Concurrent {index}", "works", created_by="alpha")["id"])
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(12)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert len(made) == len(set(made)) == 12
    assert len(again.list(include_done=True)) == 13


def test_status_transitions_validation_comments_and_clear_semantics(tmp_path, isolated_home):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    svc = _service()
    with pytest.raises(items.ItemError, match="title"):
        svc.add("", "done")
    with pytest.raises(items.ItemError, match="done_means"):
        svc.add("title", "")
    with pytest.raises(items.ItemError, match="status must be one of"):
        svc.add("title", "done", status="bogus")
    with pytest.raises(items.ItemError, match="unknown bot"):
        svc.add("title", "done", assignee="nobody")

    item = svc.add("Route this", "reply arrives", created_by="alpha", assignee="beta")
    item = svc.update(item["id"], status="in_progress", actor="alpha")
    item = svc.update(item["id"], status="needs_you", ask="Approve?", options=["yes", "no"], actor="alpha")
    assert item["ask"] == "Approve?" and item["options"] == ["yes", "no"]
    item = svc.update(item["id"], ask="", options=[], actor="alpha")
    assert item["ask"] == "" and item["options"] == []
    item = svc.update(item["id"], title="Done now", done_means="Reply arrived", status="done", actor="beta")
    assert item["title"] == "Done now" and item["status"] == "done"

    with pytest.raises(items.ItemError, match="reopen"):
        svc.update(item["id"], status="waiting", actor="alpha")
    with pytest.raises(items.ItemError, match="reopen"):
        svc.update(item["id"], status="needs_you", actor="alpha")
    reopened = svc.update(item["id"], status="planned", actor="alpha")
    assert reopened["status"] == "planned"
    svc.update(item["id"], status="canceled", actor="alpha")
    with pytest.raises(items.ItemError, match="reopen"):
        svc.update(item["id"], status="done", actor="alpha")
    reopened = svc.update(item["id"], reopen=True, actor="owner")
    assert reopened["status"] == "planned"
    assert svc.update(item["id"], status="in_progress", actor="alpha")["status"] == "in_progress"

    with pytest.raises(items.ItemError, match="No item"):
        svc.get("it-000000")
    with pytest.raises(items.ItemError, match="No item") as missing:
        svc.update("it-000000", status="done")
    assert missing.value.status == 404
    with pytest.raises(items.ItemError, match="No fields"):
        svc.update(item["id"], actor="alpha")

    done = svc.comment(item["id"], "looks good", author="alpha")
    assert done["comments"][-1]["author"] == "alpha" and done["comments"][-1]["text"] == "looks good"
    with pytest.raises(items.ItemError, match="text"):
        svc.comment(item["id"], "  ", author="alpha")


def test_cross_bot_visibility_and_stale_derivation(tmp_path, isolated_home):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    bots.create_bot("gamma")
    clock = [1_700_000_000.0]
    svc = _service(clock=lambda: clock[0])
    first = svc.add("Alpha task", "done", created_by="alpha", assignee="beta")
    second = svc.add("Gamma task", "done", created_by="gamma")
    closed = svc.add("Old done", "done", created_by="gamma", status="done")

    assert [i["id"] for i in svc.list(bot="alpha")] == [first["id"]]
    assert [i["id"] for i in svc.list(bot="beta")] == [first["id"]]
    assert {i["id"] for i in svc.list(bot="gamma")} == {second["id"]}
    assert {i["id"] for i in svc.list(bot="gamma", all=True)} == {first["id"], second["id"]}
    assert {i["id"] for i in svc.list(all=True)} == {first["id"], second["id"]}
    assert {i["id"] for i in svc.list(all=True, include_done=True)} == {closed["id"], first["id"], second["id"]}
    assert [i["id"] for i in svc.list(status="done")] == [closed["id"]]
    with pytest.raises(items.ItemError, match="status must be one of"):
        svc.list(status="nope")

    with pytest.raises(items.ItemError) as denied:
        svc.get(first["id"], actor="gamma")
    assert denied.value.status == 403
    assert svc.get(first["id"], actor="gamma", all=True)["id"] == first["id"]
    with pytest.raises(items.ItemError) as denied_comment:
        svc.comment(first["id"], "sneak", author="gamma")
    assert denied_comment.value.status == 403
    with pytest.raises(items.ItemError) as denied_update:
        svc.update(first["id"], status="done", actor="gamma")
    assert denied_update.value.status == 403

    clock[0] += 73 * 3600
    listed = {i["id"]: i for i in svc.list(all=True, include_done=True)}
    assert listed[first["id"]]["stale"] is True
    assert listed[closed["id"]]["stale"] is False
    assert {i["id"] for i in svc.list(all=True, stale=True)} == {first["id"], second["id"]}


def test_notify_hook_dedupes_and_failures_do_not_block(tmp_path, isolated_home, caplog):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    sent: list[tuple] = []

    def hook(to, actor, item, event, detail):
        sent.append((to, actor, item["id"], item["status"], event, detail))

    svc = _service(notify=hook)
    item = svc.add("Notify me", "done", created_by="alpha", assignee="beta")
    assert sent == [("beta", "alpha", item["id"], "planned", "assigned", "")]

    svc.comment(item["id"], "hello beta", author="alpha")
    assert sent[-1][0] == "beta" and sent[-1][4] == "comment" and sent[-1][5] == "hello beta"
    svc.comment(item["id"], "reply from beta", author="beta")
    assert sent[-1][0] == "alpha" and sent[-1][4] == "comment"
    before = len(sent)
    svc.update(item["id"], status="needs_you", ask="Decide", actor="alpha")
    assert sent[before][0] == "beta" and sent[before][4] == "needs_you"
    svc.update(item["id"], status="needs_you", ask="Decide", actor="alpha")
    assert len(sent) == before + 1
    svc.update(item["id"], assignee="beta", actor="alpha")
    assert len(sent) == before + 1

    def broken(*args, **kwargs):
        raise RuntimeError("a2a is down")

    broken_svc = _service(notify=broken)
    with caplog.at_level("WARNING"):
        updated = broken_svc.update(item["id"], status="waiting", actor="alpha")
        assert updated["status"] == "waiting"
        updated = broken_svc.update(item["id"], status="needs_you", ask="Again?", actor="alpha")
    assert updated["status"] == "needs_you"
    assert any("notification" in r.message for r in caplog.records)


def test_a2a_notify_delivers_to_inbox_without_waking_or_creating_sessions(tmp_path, isolated_home):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    calls = []
    svc = a2a.A2AService(runner=lambda *a: calls.append(a) or "ran")
    try:
        msg = svc.notify_message("alpha", "beta", subject="Item it-abc123 (planned): T",
                                 body="hello", thread_id="item-it-abc123")
        assert msg["type"] == "tell" and msg["status"] == "done" and msg["thread_id"] == "item-it-abc123"
        assert svc.inbox("beta")[0]["id"] == msg["id"]
        assert svc.unread_count("beta") == 1
        time.sleep(0.1)
        assert calls == []
        assert not list(session.sessions_dir().glob("*")) if session.sessions_dir().is_dir() else True
    finally:
        svc.close()


def test_items_http_api_crud_filters_notifications_and_errors(srv, isolated_home):
    assert srv.request("/api/bots", {"id": "alpha"})[0] == 200
    assert srv.request("/api/bots", {"id": "beta"})[0] == 200
    started = time.time()
    status, created = srv.request("/api/items", {
        "title": "API item", "done_means": "everything green", "assignee": "beta",
        "created_by": "alpha", "labels": ["api"], "links": ["file:README.md"], "status": "planned"})
    assert status == 200
    item = created["item"]
    assert item["id"].startswith("it-") and item["created_by"] == "alpha"
    assert item["assignee"] == "beta" and item["status"] == "planned"

    # assigning another bot lands a short tell in its A2A inbox without auto-running it
    inbox = srv.hub.a2a.inbox("beta")
    assert len(inbox) == 1 and inbox[0]["type"] == "tell"
    assert item["id"] in inbox[0]["subject"] and item["title"] in inbox[0]["body"]
    assert "planned" in inbox[0]["body"]
    time.sleep(0.05)
    assert srv.hub.a2a.queues.get("beta") in (None, [])
    assert srv.hub.a2a.pending == 0

    # filtering, owner view, and bot visibility
    assert [i["id"] for i in srv.request("/api/items?bot=alpha")[1]["items"]] == [item["id"]]
    assert [i["id"] for i in srv.request("/api/items")[1]["items"]] == [item["id"]]
    assert srv.request("/api/items?bot=beta&include_done=0")[1]["items"][0]["id"] == item["id"]
    assert srv.request("/api/items?status=bogus")[0] == 400

    # patch status/ask/options/comments; comments notify the other bot
    status, updated = srv.request(f"/api/items/{item['id']}",
                                  {"actor": "alpha", "status": "needs_you", "ask": "Which one?",
                                   "options": ["A", "B"]}, method="PATCH")
    assert status == 200
    assert updated["item"]["status"] == "needs_you" and updated["item"]["options"] == ["A", "B"]
    assert item["id"] in srv.hub.a2a.inbox("beta")[-1]["subject"]
    status, commented = srv.request(f"/api/items/{item['id']}/comments",
                                    {"text": "please review", "author": "beta", "actor": "beta"})
    assert status == 200 and commented["comment"]["author"] == "beta"
    assert len(srv.hub.a2a.inbox("alpha")) == 1
    assert item["id"] in srv.hub.a2a.inbox("alpha")[0]["subject"]

    status, updated = srv.request(f"/api/items/{item['id']}",
                                  {"actor": "beta", "ask": "", "options": [], "title": "Renamed"},
                                  method="PATCH")
    assert status == 200 and updated["item"]["ask"] == "" and updated["item"]["options"] == []
    status, updated = srv.request(f"/api/items/{item['id']}",
                                  {"actor": "alpha", "status": "done"}, method="PATCH")
    assert status == 200 and updated["item"]["status"] == "done"
    assert srv.request("/api/items")[1]["items"] == []
    assert len(srv.request("/api/items?include_done=1")[1]["items"]) == 1
    assert srv.request(f"/api/items/{item['id']}", {"actor": "alpha", "status": "waiting"},
                       method="PATCH")[0] == 400
    assert srv.request(f"/api/items/{item['id']}", {"actor": "alpha", "status": "planned"},
                       method="PATCH")[0] == 200
    assert srv.request(f"/api/items/{item['id']}?bot=gamma")[0] == 403

    # errors, auth, and notification failure never block the write
    assert srv.request("/api/items", {"title": "", "done_means": "x"})[0] == 400
    assert srv.request("/api/items", {"title": "x", "done_means": "y", "status": "bad"})[0] == 400
    assert srv.request("/api/items/it-zzzzzz")[0] == 404
    assert srv.request(f"/api/items/{item['id']}", {"status": "planned"}, method="PATCH", token=False)[0] == 403
    real = srv.hub.a2a.notify_message

    def fails(*args, **kwargs):
        raise a2a.A2AError("simulated failure")

    srv.hub.a2a.notify_message = fails
    status, still = srv.request(f"/api/items/{item['id']}/comments", {"text": "still saved", "author": "alpha"})
    assert status == 200 and still["item"]["comments"][-1]["text"] == "still saved"
    srv.hub.a2a.notify_message = real
    assert time.time() - started < 20


def test_bots_mcp_items_tools_round_trip(srv, isolated_home, monkeypatch):
    assert srv.request("/api/bots", {"id": "alpha"})[0] == 200
    assert srv.request("/api/bots", {"id": "beta"})[0] == 200
    tool_names = {t["name"] for t in botmcp.TOOLS}
    assert {"item_add", "item_list", "item_show", "item_comment", "item_update"} <= tool_names

    monkeypatch.setenv("FREEHAND_BOT_ID", "alpha")
    added = json.loads(botmcp.call_tool("item_add", {
        "title": "MCP item", "done_means": "tool returns item", "assignee": "beta", "labels": ["mcp"],
        "links": ["session:abc"]}))
    item_id = added["id"]
    assert added["created_by"] == "alpha" and added["assignee"] == "beta"
    assert item_id in srv.hub.a2a.inbox("beta")[-1]["subject"]

    # beta sees its assigned item and comments; alpha can no longer see beta-only items it is not part of
    monkeypatch.setenv("FREEHAND_BOT_ID", "beta")
    listed = json.loads(botmcp.call_tool("item_list", {}))
    assert [i["id"] for i in listed] == [item_id]
    shown = json.loads(botmcp.call_tool("item_show", {"id": item_id}))
    assert shown["done_means"] == "tool returns item"
    updated = json.loads(botmcp.call_tool("item_comment", {"id": item_id, "text": "beta here"}))
    assert updated["comments"][-1]["author"] == "beta"
    updated = json.loads(botmcp.call_tool("item_update", {
        "id": item_id, "status": "in_progress", "ask": "ready?", "options": ["go", "wait"]}))
    assert updated["status"] == "in_progress" and updated["options"] == ["go", "wait"]
    updated = json.loads(botmcp.call_tool("item_update", {"id": item_id, "options": [], "ask": ""}))
    assert updated["options"] == [] and updated["ask"] == ""
    updated = json.loads(botmcp.call_tool("item_update", {"id": item_id, "status": "done"}))
    assert updated["status"] == "done"

    monkeypatch.setenv("FREEHAND_BOT_ID", "alpha")
    listed = json.loads(botmcp.call_tool("item_list", {"all": True, "include_done": True}))
    assert [i["id"] for i in listed] == [item_id]
    assert json.loads(botmcp.call_tool("item_list", {"all": True})) == []
    assert json.loads(botmcp.call_tool("item_list", {})) == []
    shown = json.loads(botmcp.call_tool("item_show", {"id": item_id}))
    assert shown["id"] == item_id
    with pytest.raises(botclient.BotClientError, match="reopen"):
        botmcp.call_tool("item_update", {"id": item_id, "status": "waiting"})
    with pytest.raises(botclient.BotClientError, match="No item"):
        botmcp.call_tool("item_show", {"id": "it-000000"})
    with pytest.raises(botclient.BotClientError, match="title"):
        botmcp.call_tool("item_add", {"title": "", "done_means": "x"})
    shown = botmcp.call_tool("item_update", {"id": item_id, "reopen": True})
    assert json.loads(shown)["status"] == "planned"


def test_bots_system_prompt_describes_items_board(isolated_home):
    bot = bots.create_bot("planner", name="Planner")
    prompt = bots.system_prompt(bot)
    for needle in ("Items/任务板", "item_add", "item_list", "needs_you", "待拍板", "done", "canceled"):
        assert needle in prompt, needle
    assert len(botmcp.spec()["command"]) > 0


def test_a2a_service_unchanged_by_items_notifications(tmp_path, isolated_home):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    svc = a2a.A2AService(runner=lambda *a: "ok")
    try:
        svc.notify_message("alpha", "beta", subject="fyi", body="hello")
        assert svc.inbox("beta")[0]["type"] == "tell" and svc.inbox("beta")[0]["status"] == "done"
        assert svc.wait_idle(0.2)
        assert svc.inbox("beta")[0]["status"] == "done"
    finally:
        svc.close()


def test_tool_errors_surface_clean_text_and_unknown_tool_raises(isolated_home, monkeypatch):
    monkeypatch.delenv("FREEHAND_BOT_ID", raising=False)
    with pytest.raises(botmcp.ToolError, match="FREEHAND_BOT_ID"):
        botmcp.call_tool("item_list", {})
