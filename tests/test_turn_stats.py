"""Turn-level journal facts, stable tool callIds, and AG-UI / Session SSE parity."""
from __future__ import annotations

import json
import threading
import urllib.request

import pytest

from fakes import FakeResponses, call, say
from repl_driver import wait_until
from test_server import Client
from freehand import control, session


@pytest.fixture()
def client(tmp_path):
    c = Client(tmp_path)
    yield c
    c.close()


def _agui(base: str, token: str, body: dict) -> list[dict]:
    req = urllib.request.Request(base + "/ag-ui", data=json.dumps(body).encode(), method="POST", headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    events: list[dict] = []
    with urllib.request.urlopen(req, timeout=60) as res:
        for raw in res:
            if raw.startswith(b"data: "):
                events.append(json.loads(raw[6:]))
    return events


def test_tool_call_ids_and_turn_stats_are_persisted_and_exposed(tmp_path, client):
    srv = FakeResponses([
        [call("bash", 1, command="echo hello > made.txt"), call("bash", 2, command="exit 7")],
        [say("Done.")],
    ])
    try:
        session.save_setting("api_base", srv.url)
        session.set_trust(tmp_path, True)
        sid = client.request("/api/sessions", {})[1]["id"]
        seen: list[dict] = []
        client.events(sid, seen)
        assert client.request(f"/api/sessions/{sid}/message", {"text": "run two commands"}) == (200, {"result": "started"})
        wait_until(lambda: any(e["type"] == "idle" for e in seen), what="the turn to end")
    finally:
        srv.close()

    starts = [e for e in seen if e["type"] == "tool_start"]
    ends = [e for e in seen if e["type"] == "tool_end"]
    assert len(starts) == len(ends) == 2
    assert [e["callId"] for e in starts] == [e["callId"] for e in ends] == ["call_bash_1", "call_bash_2"]
    assert ends[0]["ok"] is True and ends[1]["ok"] is False
    assert "exit 7" in ends[1]["status"]

    end = next(e for e in seen if e["type"] == "turn_end")
    for key in ("elapsed_s", "model_calls", "tool_calls", "bash_calls", "failed_calls"):
        assert key in end and isinstance(end[key], (int, float))
    assert end["status"] == "replied" and end["tool_calls"] == 2 and end["bash_calls"] == 2
    assert end["failed_calls"] == 1 and end["model_calls"] == 2

    data = client.request(f"/api/sessions/{sid}")[1]
    assert data["state"]["last_turn"]["tool_calls"] == 2
    assert data["state"]["last_turn"]["failed_calls"] == 1
    saved = next(h for h in data["history"] if h["type"] == "turn_end")
    for key in ("elapsed_s", "model_calls", "tool_calls", "bash_calls", "failed_calls"):
        assert saved[key] == end[key]
    tools = [h for h in data["history"] if h["type"] == "tool"]
    assert [(t["callId"], t["ok"]) for t in tools] == [("call_bash_1", True), ("call_bash_2", False)]

    records = [json.loads(line) for line in (session.sessions_dir() / sid / "log" / "journal.jsonl").read_text().splitlines()]
    journal_end = next(r for r in records if r["kind"] == "turn_end")
    assert journal_end["elapsed_s"] == end["elapsed_s"]
    assert journal_end["failed_calls"] == 1 and journal_end["tool_calls"] == 2

    changes = next(h for h in data["history"] if h["type"] == "changes")
    made = next(f for f in changes["files"] if f["path"] == "made.txt")
    assert made["added"] == 1 and made["deleted"] == 0
    api_changes = client.request(
        f"/api/sessions/{sid}/changes?commit={changes['commit']}&to={changes['to']}"
    )[1]
    assert api_changes["files"] == changes["files"]


def test_agui_and_session_sse_agree_on_tool_outcomes_and_stats(tmp_path, client):
    srv = FakeResponses([
        [call("bash", 1, command="echo ok > agui.txt"), call("bash", 2, command="exit 9")],
        [say("AG-UI done.")],
    ])
    try:
        session.save_setting("api_base", srv.url)
        session.set_trust(tmp_path, True)
        sid = client.request("/api/sessions", {})[1]["id"]
        seen: list[dict] = []
        client.events(sid, seen)
        events = _agui(client.base, client.hub.token, {
            "threadId": sid, "runId": "run-stats", "protocolVersion": "1.0",
            "messages": [{"id": "m1", "role": "user", "content": "run both"}],
            "tools": [], "context": [], "state": {},
        })
        wait_until(lambda: any(e["type"] == "idle" for e in seen), what="the session stream to end")
    finally:
        srv.close()

    sse_ends = [e for e in seen if e["type"] == "tool_end"]
    agui_starts = [e for e in events if e["type"] == "TOOL_CALL_START"]
    agui_results = [e for e in events if e["type"] == "TOOL_CALL_RESULT"]
    assert [e["toolCallId"] for e in agui_starts] == [e["callId"] for e in sse_ends]
    assert [e["toolCallId"] for e in agui_results] == [e["callId"] for e in sse_ends]
    assert [e["ok"] for e in agui_results] == [e["ok"] for e in sse_ends] == [True, False]
    assert "exit 9" in agui_results[1]["status"]
    assert agui_results[1]["status"] == sse_ends[1]["status"]

    finished = next(e for e in events if e["type"] == "RUN_FINISHED")
    turn_end = next(e for e in seen if e["type"] == "turn_end")
    for key in ("elapsed_s", "model_calls", "tool_calls", "bash_calls", "failed_calls"):
        assert finished[key] == turn_end[key]


def test_agui_preserves_interrupted_tool_semantics(monkeypatch):
    from freehand import agui

    class Controller:
        def __init__(self):
            self.lock = threading.Lock()
            self.listeners = []

        def emit(self, event):
            for listener in list(self.listeners):
                listener(event)

        def send(self, text, images, mode="steer"):
            def run():
                c.emit({"type": "tool_start", "callId": "call-1", "name": "bash", "args": {"command": "sleep 10"}})
                c.emit({"type": "tool_end", "callId": "call-1", "name": "bash", "output": "cut",
                        "ok": False, "status": "interrupted", "interrupted": True})
                c.emit({"type": "turn_end", "status": "interrupted", "summary": "",
                        "elapsed_s": 3.2, "tool_calls": 1, "failed_calls": 0, "interrupted_calls": 1})
                c.emit({"type": "idle"})
            threading.Thread(target=run, daemon=True).start()

    c = Controller()
    hub = type("Hub", (), {"expand": lambda self, ctrl, text: text})()
    monkeypatch.setattr(agui, "_controller_for_thread", lambda h, tid, bot=None: c)
    events = list(agui.stream_events(hub, {"threadId": "t1", "runId": "r1",
                                           "messages": [{"role": "user", "content": "stop"}]}))
    result = next(e for e in events if e and e["type"] == "TOOL_CALL_RESULT")
    assert result["toolCallId"] == "call-1"
    assert result["ok"] is False and result["status"] == "interrupted" and result["interrupted"] is True
    finished = next(e for e in events if e and e["type"] == "RUN_FINISHED")
    assert finished["outcome"] == {"type": "cancelled"}
    assert finished["interrupted_calls"] == 1 and finished["elapsed_s"] == 3.2


def test_legacy_journal_without_turn_stats_reads_back_cleanly(tmp_path):
    d = tmp_path / "legacy"
    (d / "log").mkdir(parents=True)
    records = [
        {"ts": 1000.0, "kind": "user", "text": "old question"},
        {"ts": 1001.0, "kind": "reasoning", "text": "old thinking"},
        {"ts": 1002.0, "kind": "tool_call", "tool": "bash", "args": "{\"command\": \"false\"}"},
        {"ts": 1003.0, "kind": "tool_result", "tool": "bash", "exit_code": 1, "killed": False,
         "duration_s": 0.1, "chars": 0, "output": "out"},
        {"ts": 1005.0, "kind": "assistant", "text": "old answer"},
    ]
    (d / "log" / "journal.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
    hist = control.history(d)
    assert [h["type"] for h in hist] == ["user", "thought", "tool", "assistant"]
    assert all("elapsed_s" not in h and "failed_calls" not in h for h in hist)
