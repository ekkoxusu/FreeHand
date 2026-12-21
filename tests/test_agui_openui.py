"""AG-UI endpoint, native render_ui tool, json-render prompt and server wiring."""
from __future__ import annotations

import json
import urllib.error
import urllib.request

from fake_providers import FakeChat
from freehand import server, session
from freehand.runtime.agent import tool_specs, invalid_arguments

JSONRENDER_SPEC = {
    "root": "card",
    "elements": {
        "card": {"type": "Card", "props": {"title": "Hello", "description": "World"}, "children": ["body"]},
        "body": {"type": "Text", "props": {"text": "Body"}, "children": []},
    },
}


def _call(base: str, token: str, method: str, path: str, body=None, timeout=30):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(base + path, data=data, method=method, headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    return urllib.request.urlopen(req, timeout=timeout)


def test_tool_specs_render_ui_only_when_enabled():
    assert [t["name"] for t in tool_specs("root")] == ["bash"]
    specs = tool_specs("root", ui_tool=True)
    assert [t["name"] for t in specs] == ["bash", "render_ui"]
    ui = specs[1]
    params = ui["parameters"]
    assert params["required"] == ["spec"]
    assert params["properties"]["spec"]["type"] == "object"
    assert params["properties"]["title"]["type"] == "string"
    assert params["additionalProperties"] is False
    description = ui["description"]
    assert "json-render" in description and "render_ui" in description
    for expected in ("Card:", "Stack:", "Table:", "Metric:", "continueConversation", "openUrl",
                     "Integrity rules", "root", "elements"):
        assert expected in description, expected
    assert invalid_arguments("render_ui", {}) is not None
    assert "spec" in invalid_arguments("render_ui", {})
    assert invalid_arguments("render_ui", {"spec": {}}) is not None
    assert invalid_arguments("render_ui", {"spec": "root = Card(...)"}) is not None
    assert invalid_arguments("render_ui", {"spec": JSONRENDER_SPEC, "title": 7}) is not None
    assert invalid_arguments("render_ui", {"spec": JSONRENDER_SPEC}) is None
    assert invalid_arguments("render_ui", {"spec": JSONRENDER_SPEC, "title": "Demo"}) is None


def test_agui_stream_render_ui_and_settings_toggle(tmp_path, isolated_home):
    srv = FakeChat([
        {"content": "先看卡片", "tool_calls": [("render_ui", {"spec": JSONRENDER_SPEC, "title": "Demo"})]},
        {"content": "卡片已展示。"},
        {"content": "新会话"},
    ])
    work = tmp_path / "work"
    work.mkdir()
    isolated_home.mkdir(parents=True, exist_ok=True)
    (isolated_home / "config.json").write_text(json.dumps({
        "provider": "openai-chat", "model": "fake", "api_base": srv.url + "/v1",
        "auth": "api_key", "api_key_env": "TEST_KEY"}))
    (isolated_home / "auth.json").write_text(json.dumps({"api_keys": {"TEST_KEY": "k"}}))
    httpd, hub = server.make_server(work, 0)
    import threading
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    token = hub.token
    try:
        session.set_trust(work, True)
        sid = json.loads(_call(base, token, "POST", "/api/sessions", {"cwd": str(work)}).read())["id"]
        assert json.loads((session.sessions_dir() / sid / "config.json").read_text())["ui_tool"] is True
        run_body = {"threadId": sid, "runId": "r1", "protocolVersion": "1.0",
                    "messages": [{"id": "m1", "role": "user", "content": "给我一张卡片"}],
                    "tools": [], "context": [], "state": {}}
        events = []
        with _call(base, token, "POST", "/ag-ui", run_body, timeout=60) as res:
            assert res.headers.get("Content-Type", "").startswith("text/event-stream")
            for raw in res:
                line = raw.decode("utf-8", "replace").strip()
                if line.startswith("data:"):
                    events.append(json.loads(line[5:].strip()))
        assert events[0]["type"] == "RUN_STARTED" and events[-1]["type"] == "RUN_FINISHED"
        starts = [e for e in events if e["type"] == "TOOL_CALL_START"]
        assert [e["toolCallName"] for e in starts] == ["render_ui"]
        args = json.loads("".join(e["delta"] for e in events if e["type"] == "TOOL_CALL_ARGS"))
        assert args == {"spec": JSONRENDER_SPEC, "title": "Demo"}
        assert any(e["type"] == "TOOL_CALL_RESULT" and "submitted" in str(e.get("content", "")) for e in events)
        assert "卡片已展示。" in "".join(e.get("delta", "") for e in events if e["type"] == "TEXT_MESSAGE_CONTENT")
        # the first model request carried the bash and render_ui tools
        names = [t["function"]["name"] for t in srv.requests[0]["tools"]]
        assert names == ["bash", "render_ui"]
        assert srv.requests[0]["messages"][0]["content"].count("render_ui") >= 1

        hist = json.loads(_call(base, token, "GET", f"/api/sessions/{sid}?history=recent").read())["history"]
        assert any(h.get("type") == "render_ui" and h["args"]["spec"] == JSONRENDER_SPEC for h in hist)

        # turning ui_tool off affects new sessions, not the one already created
        res = _call(base, token, "POST", "/api/settings", {"key": "ui_tool", "value": False}).read()
        assert json.loads(res)["values"]["ui_tool"] is False
        sid2 = json.loads(_call(base, token, "POST", "/api/sessions", {"cwd": str(work)}).read())["id"]
        assert json.loads((session.sessions_dir() / sid2 / "config.json").read_text())["ui_tool"] is False
        assert json.loads(_call(base, token, "GET", f"/api/sessions/{sid2}").read())["state"]["id"] == sid2
    finally:
        httpd.shutdown()
        srv.close()


def test_opencode_chat_headers_include_session_and_user_agent(monkeypatch, isolated_home):
    from freehand.runtime import providers

    captured = {}

    def fake_post(agent, url, headers, body, read_stream):
        captured.update(url=url, headers=headers, body=body)
        return {"output": {"role": "assistant", "content": "ok"}, "usage": {}, "model": "m", "status": "completed"}

    monkeypatch.setattr(providers, "_post", fake_post)

    class Dummy:
        cfg = {"api_base": "https://opencode.ai/inference/go/openai/v1", "model": "deepseek-v4.1-flash"}
        prompt = ""
        items = []
        tools = []
        meta = {"session_id": "12345678-1234-5678-1234-567812345678"}
        user_agent = "freehand/0.1.6"
        def sending(self, body, kind): pass
        def _check_cancel(self): pass

    out = providers.get(providers.CHAT).send(Dummy(), "tok", "api_key")
    assert out["output"]["content"] == "ok"
    assert captured["url"] == "https://opencode.ai/inference/go/openai/v1/chat/completions"
    assert captured["headers"]["x-opencode-session"] == "12345678-1234-5678-1234-567812345678"
    assert captured["headers"]["User-Agent"] == "freehand/0.1.6"
    assert captured["headers"]["Authorization"] == "Bearer tok"
