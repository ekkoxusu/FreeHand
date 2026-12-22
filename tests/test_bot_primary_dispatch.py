"""Primary session per bot and FreeHand worker session dispatch tests."""
from __future__ import annotations

import json
import threading
import time

import pytest

from freehand import botmcp, bots, server, session


def _make_hub(tmp_path):
    hub = server.Hub(tmp_path)
    return hub


def test_primary_session_auto_created_idempotent_protected_and_resettable(tmp_path, isolated_home):
    isolated_home.mkdir(parents=True)
    hub = _make_hub(tmp_path)
    try:
        bots.ensure_default()
        pid1 = hub.ensure_primary_session("default")
        pid2 = hub.ensure_primary_session("default")
        assert pid1 == pid2

        info = session.info(session.sessions_dir() / pid1)
        assert info["role"] == "primary"
        assert info["bot"] == "default"
        assert hub._is_primary_session(pid1) is True

        # Reset archives the old primary session and binds a brand-new one
        new_pid = hub.reset_primary_session("default")
        assert new_pid != pid1
        old_info = session.info(session.sessions_dir() / pid1)
        assert old_info["archived"] is True
        assert old_info["role"] == "archived_primary"
        assert bots.get_bot("default")["primary_session_id"] == new_pid
    finally:
        hub.close()


def test_dispatch_session_runs_worker_notifies_parent_and_blocks_nesting(tmp_path, isolated_home, monkeypatch):
    isolated_home.mkdir(parents=True)
    hub = _make_hub(tmp_path)
    try:
        bots.ensure_default()
        primary_id = hub.ensure_primary_session("default")

        notified = threading.Event()
        received: list[dict] = []

        def fake_run_controller(sid: str, text: str, timeout: float | None = None):
            assert text == "audit disk usage"
            return "ok", "", "Disk usage is 42%"

        def fake_notify(parent_id, worker_id, title, status, error, reply):
            received.append({
                "parent_id": parent_id,
                "worker_id": worker_id,
                "title": title,
                "status": status,
                "reply": reply,
            })
            notified.set()

        monkeypatch.setattr(hub, "_run_controller", fake_run_controller)
        monkeypatch.setattr(hub, "_notify_parent_session", fake_notify)

        res = hub.dispatch_session("default", primary_id, task="audit disk usage", title="Disk audit")
        worker_id = res["session_id"]
        assert res["parent_session_id"] == primary_id
        assert res["status"] == "running"

        assert notified.wait(5.0), "parent session was not notified on completion"
        assert received[0]["parent_id"] == primary_id
        assert received[0]["worker_id"] == worker_id
        assert received[0]["status"] == "ok"
        assert "42%" in received[0]["reply"]

        winfo = session.info(session.sessions_dir() / worker_id)
        assert winfo["role"] == "worker"
        assert winfo["parent_session_id"] == primary_id
        assert winfo["dispatch_status"] == "done"

        listed = hub.list_dispatched_sessions("default", parent_session_id=primary_id)
        assert [r["id"] for r in listed] == [worker_id]
        assert listed[0]["dispatch_status"] == "done"

        summary = hub.read_session_summary(worker_id)
        assert summary["session_id"] == worker_id
        assert summary["role"] == "worker"
        assert summary["dispatch_status"] == "done"

        # Nested dispatch from a worker session must be rejected
        with pytest.raises(server.ApiError) as exc_info:
            hub.dispatch_session("default", worker_id, task="nested task")
        assert exc_info.value.status == 400
    finally:
        hub.close()


def test_botmcp_exposes_dispatch_tools_and_forwards_session_id(monkeypatch):
    names = {t["name"] for t in botmcp.TOOLS}
    assert {"dispatch_session", "session_list", "session_read", "session_send"} <= names

    calls: list[tuple[str, str, dict]] = []

    def fake_post(path: str, body: dict, timeout: float = 30.0):
        calls.append(("POST", path, body))
        return {"session_id": "w-1", "status": "running"}

    def fake_get(path: str, **params):
        calls.append(("GET", path, params))
        return {"sessions": [{"id": "w-1", "dispatch_status": "running"}]}

    monkeypatch.setenv("FREEHAND_BOT_ID", "default")
    monkeypatch.setenv("FREEHAND_SESSION_ID", "primary-123")
    monkeypatch.setattr(botmcp, "post", fake_post)
    monkeypatch.setattr(botmcp, "get", fake_get)

    out = json.loads(botmcp.call_tool("dispatch_session", {"task": "check logs", "title": "Logs"}))
    assert out["session_id"] == "w-1"
    assert calls[-1][0] == "POST"
    assert calls[-1][1] == "/api/sessions/dispatch"
    assert calls[-1][2]["parent_session_id"] == "primary-123"
    assert calls[-1][2]["bot"] == "default"

    listed = json.loads(botmcp.call_tool("session_list", {}))
    assert listed[0]["id"] == "w-1"
    assert calls[-1][2]["parent_session_id"] == "primary-123"
