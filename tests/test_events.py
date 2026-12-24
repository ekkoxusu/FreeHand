"""Event triggers (webhook): config loading, auth isolation, body limits, rate limit, idempotency, audit, actions."""
from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request

import pytest

from freehand import bots, events, schedules, server, session

TOKEN = "test-event-token-123456"


class Clock:
    def __init__(self, now):
        self.now = now

    def __call__(self):
        return self.now


class FakeScheduler:
    def __init__(self):
        self.schedule_calls = []
        self.prompt_calls = []

    def run_now(self, bot_id, name):
        self.schedule_calls.append((bot_id, name))
        return {"status": "started", "task": name, "time": 100.0}

    def run_prompt(self, bot_id, text, *, title="", task="event"):
        self.prompt_calls.append((bot_id, text, title, task))
        return {"status": "started", "task": task, "time": 100.0, "session_id": "sid-event-1"}


class Client:
    def __init__(self, root):
        root.mkdir(parents=True, exist_ok=True)
        self.httpd, self.hub = server.make_server(root, 0)
        self.base = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def request(self, path, *, method="POST", body=None, raw=None, headers=None):
        hdrs = dict(headers or {})
        data = None
        if raw is not None:
            data = raw
        elif body is not None:
            data = json.dumps(body).encode("utf-8")
        elif method != "GET":
            data = b""
        if data and not any(k.lower() == "content-type" for k in hdrs):
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(self.base + path, data=None if method == "GET" else data,
                                     headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as exc:
            raw_body = exc.read()
            return exc.code, json.loads(raw_body) if raw_body.startswith(b"{") else {"text": raw_body.decode()}

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


@pytest.fixture()
def client(tmp_path):
    c = Client(tmp_path / "serve")
    yield c
    c.close()


def event(client, source, body=None, *, token=None, event_id=None, headers=None, raw=None, method="POST"):
    hdrs = dict(headers or {})
    if token is not None:
        hdrs["Authorization"] = f"Bearer {token}"
    if event_id is not None:
        hdrs["X-Event-Id"] = event_id
    return client.request(f"/api/events/{source}", method=method, body=body, raw=raw, headers=hdrs)


def audit_rows():
    path = events.audit_path()
    if not path.is_file():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def wait_for(cond, timeout=5.0, what="condition"):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return
        time.sleep(0.01)
    raise AssertionError(f"timed out waiting for {what}")


def _source(client, monkeypatch, *, action="schedule", schedule="daily", **extra):
    bots.create_bot("helper")
    schedules.add_schedule("helper", "daily", cron="0 9 * * *", prompt="daily report")
    monkeypatch.setenv("CI_TOKEN", TOKEN)
    data = {"token_env": "CI_TOKEN", "action": action, "bot": "helper", **extra}
    if action == "schedule":
        data.setdefault("schedule", schedule)
    events.write_source("ci", data)
    return data


def test_write_source_permissions_and_validation(tmp_path, isolated_home, monkeypatch):
    for bad in ("", "Bad", "../ci", "a" * 33, "ci.git"):
        with pytest.raises(events.EventError) as err:
            events.write_source(bad, {})
        assert err.value.status == 400
    path = events.write_source("ci", {"action": "schedule", "bot": "helper", "schedule": "daily"})
    if os.name != "nt":
        assert (events.events_dir().stat().st_mode & 0o777) == 0o700
        assert (path.stat().st_mode & 0o777) == 0o600
    assert not list(events.events_dir().glob(".*.tmp"))
    assert events.load_source("ci")["action"] == "schedule"

    bots.create_bot("helper")
    schedules.add_schedule("helper", "daily", cron="0 9 * * *", prompt="x")
    with pytest.raises(events.EventError, match="No bot") as err:
        events.normalize_source("ci", {"token": TOKEN, "action": "schedule", "bot": "nobody",
                                       "schedule": "daily"})
    assert err.value.status == 400
    with pytest.raises(events.EventError, match="No schedule"):
        events.normalize_source("ci", {"token": TOKEN, "action": "schedule", "bot": "helper",
                                       "schedule": "missing"})
    with pytest.raises(events.EventError, match="action"):
        events.normalize_source("ci", {"token": TOKEN, "action": "other", "bot": "helper"})
    with pytest.raises(events.EventError, match="enabled"):
        events.normalize_source("ci", {"token": TOKEN, "enabled": "yes", "action": "session", "bot": "helper",
                                       "prompt": "hi"})
    with pytest.raises(events.EventError, match="either prompt or command"):
        events.normalize_source("ci", {"token": TOKEN, "action": "session", "bot": "helper"})
    with pytest.raises(events.EventError, match="either prompt or command"):
        events.normalize_source("ci", {"token": TOKEN, "action": "session", "bot": "helper",
                                       "prompt": "hi", "command": "cmd"})
    with pytest.raises(events.EventError, match="rate_limit_per_min"):
        events.normalize_source("ci", {"token": TOKEN, "action": "session", "bot": "helper", "prompt": "hi",
                                       "rate_limit_per_min": 0})
    with pytest.raises(events.EventError, match="idempotency_ttl_s"):
        events.normalize_source("ci", {"token": TOKEN, "action": "session", "bot": "helper", "prompt": "hi",
                                       "idempotency_ttl_s": -1})
    cfg = events.normalize_source("ci", {"token": TOKEN, "action": "session", "bot": "helper", "prompt": "hi"})
    assert cfg["allow_payload"] is False and cfg["idempotency_ttl_s"] == 86400.0
    assert cfg["rate_limit_per_min"] == 30


def test_http_auth_disabled_unknown_source_and_api_isolation(tmp_path, isolated_home, monkeypatch, client):
    bots.create_bot("helper")
    schedules.add_schedule("helper", "daily", cron="0 9 * * *", prompt="daily report")
    monkeypatch.setenv("CI_TOKEN", TOKEN)
    events.write_source("ci", {"token_env": "CI_TOKEN", "action": "schedule", "bot": "helper",
                               "schedule": "daily"})
    client.hub.scheduler = FakeScheduler()

    events.write_source("off", {"enabled": False, "token": TOKEN, "action": "schedule", "bot": "helper",
                                "schedule": "daily"})
    status, body = event(client, "off", {"x": 1}, token=TOKEN)
    assert status == 403 and "disabled" in body["error"]

    status, body = event(client, "missing", {"x": 1}, token=TOKEN)
    assert status == 404
    status, body = event(client, "Bad", {"x": 1}, token=TOKEN)
    assert status == 400
    status, body = event(client, "ci", {"x": 1})
    assert status == 401
    status, body = event(client, "ci", {"x": 1}, token="wrong")
    assert status == 401
    status, body = event(client, "ci", {"x": 1}, headers={"X-Event-Token": "wrong"})
    assert status == 401

    # both token headers work, and the response never echoes the token
    status, body = event(client, "ci", {"x": 1}, token=TOKEN)
    assert status == 200 and body["ok"] is True and body["duplicate"] is False
    status, body = event(client, "ci", {"x": 1}, headers={"X-Event-Token": TOKEN})
    assert status == 200 and body["ok"] is True
    assert TOKEN not in json.dumps(body)
    assert len(client.hub.scheduler.schedule_calls) == 2

    # event tokens do not open any other /api route, and event routes reject other methods
    assert client.request("/api/state", method="GET")[0] == 403
    assert client.request("/api/settings", body={}, headers={"X-Event-Token": TOKEN})[0] == 403
    assert client.request("/api/state", body={}, headers={"Authorization": f"Bearer {TOKEN}"})[0] == 403
    assert event(client, "ci", method="GET")[0] == 405
    assert event(client, "ci", method="PUT")[0] == 405
    assert event(client, "ci", method="PATCH")[0] == 405
    # path tricks stay inside the events handler and never reach another API
    assert client.request("/api/events/..%2Fapi%2Fstate", body={}, headers={"X-Event-Token": TOKEN})[0] == 400
    assert client.request("/api/state", method="GET")[0] == 403

    rows = audit_rows()
    assert [r["status"] for r in rows][:6] == [403, 404, 400, 401, 401, 401]
    assert all(TOKEN not in json.dumps(r) for r in rows)
    assert all("x" not in r for r in rows)                    # no body content in audit


def test_token_fallback_env_missing_and_disabled_check_order(tmp_path, isolated_home, monkeypatch, client):
    bots.create_bot("helper")
    schedules.add_schedule("helper", "daily", cron="0 9 * * *", prompt="daily report")
    client.hub.scheduler = FakeScheduler()
    events.write_source("global", {"action": "schedule", "bot": "helper", "schedule": "daily"})
    monkeypatch.delenv("FREEHAND_EVENT_TOKEN", raising=False)
    status, body = event(client, "global", {}, token=TOKEN)
    assert status == 500 and "token" in body["error"].lower() and TOKEN not in json.dumps(body)
    monkeypatch.setenv("FREEHAND_EVENT_TOKEN", TOKEN)
    status, body = event(client, "global", {}, token=TOKEN)
    assert status == 200

    events.write_source("envmissing", {"token_env": "NO_SUCH_EVENT_TOKEN_VAR", "action": "schedule",
                                       "bot": "helper", "schedule": "daily"})
    status, body = event(client, "envmissing", {}, token=TOKEN)
    assert status == 500 and "NO_SUCH_EVENT_TOKEN_VAR" in body["error"]

    # disabled wins over a broken token configuration
    events.write_source("off", {"enabled": False, "token_env": "NO_SUCH_EVENT_TOKEN_VAR", "action": "schedule",
                                "bot": "helper", "schedule": "daily"})
    status, body = event(client, "off", {}, token="wrong")
    assert status == 403


def test_body_limits_json_content_type_and_bad_methods(tmp_path, isolated_home, monkeypatch, client):
    _source(client, monkeypatch)
    client.hub.scheduler = FakeScheduler()
    assert event(client, "ci", raw=b"{bad", token=TOKEN)[0] == 400
    assert event(client, "ci", raw=b"[]", token=TOKEN)[0] == 400
    assert event(client, "ci", raw=b'{"a":1}',
                 headers={"Content-Type": "text/plain", "Authorization": f"Bearer {TOKEN}"})[0] == 400
    status, body = event(client, "ci", raw=b"", token=TOKEN)
    assert status == 200 and body["ok"] is True                   # empty body is treated as {}
    assert len(client.hub.scheduler.schedule_calls) == 1
    huge = json.dumps({"payload": "x" * (events.MAX_BODY + 100)}).encode("utf-8")
    status, body = event(client, "ci", raw=huge, token=TOKEN)
    assert status == 413 and "too large" in body["error"].lower()
    assert len(client.hub.scheduler.schedule_calls) == 1
    big_ok = json.dumps({"payload": "x" * (events.MAX_BODY - 200)}).encode("utf-8")
    assert event(client, "ci", raw=big_ok, token=TOKEN)[0] == 200


def test_rate_limit_sliding_window_and_restart_persistence(tmp_path, isolated_home, monkeypatch):
    root = tmp_path / "serve"
    c1 = Client(root)
    try:
        _source(c1, monkeypatch, rate_limit_per_min=2)
        fake = FakeScheduler()
        c1.hub.scheduler = fake
        clock = Clock(1000.0)
        c1.hub.events.clock = clock
        assert event(c1, "ci", {}, token=TOKEN, event_id="a")[0] == 200
        clock.now = 1000.5
        assert event(c1, "ci", {}, token=TOKEN, event_id="b")[0] == 200
        clock.now = 1000.9
        status, body = event(c1, "ci", {}, token=TOKEN, event_id="c")
        assert status == 429 and body["code"] == "rate_limited"
        assert len(fake.schedule_calls) == 2
        assert audit_rows()[-1]["status"] == 429
        if os.name != "nt":
            assert (events.state_path().stat().st_mode & 0o777) == 0o600
    finally:
        c1.close()

    # a fresh server on the same home still sees the persisted rate window
    c2 = Client(root)
    try:
        fake2 = FakeScheduler()
        c2.hub.scheduler = fake2
        c2.hub.events.clock = Clock(1000.95)
        assert event(c2, "ci", {}, token=TOKEN, event_id="d")[0] == 429
        c2.hub.events.clock = Clock(1060.1)                    # the first slot expires, the second remains
        assert event(c2, "ci", {}, token=TOKEN, event_id="e")[0] == 200
        assert event(c2, "ci", {}, token=TOKEN, event_id="f")[0] == 429
        assert len(fake2.schedule_calls) == 1
    finally:
        c2.close()


def test_idempotency_duplicates_ttl_restart_and_failed_attempts(tmp_path, isolated_home, monkeypatch):
    root = tmp_path / "serve"
    c1 = Client(root)
    try:
        _source(c1, monkeypatch, idempotency_ttl_s=100, rate_limit_per_min=100)
        fake = FakeScheduler()
        c1.hub.scheduler = fake
        clock = Clock(2000.0)
        c1.hub.events.clock = clock
        status, first = event(c1, "ci", {}, token=TOKEN, event_id="evt-1")
        assert status == 200 and first["duplicate"] is False and first["schedule"] == "daily"
        status, dup = event(c1, "ci", {}, token=TOKEN, event_id="evt-1")
        assert status == 200 and dup["duplicate"] is True and len(fake.schedule_calls) == 1
        # event_id from the body works too
        status, by_body = event(c1, "ci", {"event_id": "evt-2"}, token=TOKEN)
        assert status == 200 and by_body["event_id"] == "evt-2" and by_body["duplicate"] is False
        assert event(c1, "ci", {"event_id": "evt-2"}, token=TOKEN)[0] == 200
        assert len(fake.schedule_calls) == 2

        # after the TTL the same id triggers again instead of returning duplicate
        clock.now = 2101.0
        status, again = event(c1, "ci", {}, token=TOKEN, event_id="evt-1")
        assert status == 200 and again["duplicate"] is False and len(fake.schedule_calls) == 3

        # a synchronously failed action is not remembered as handled
        schedules.remove_schedule("helper", "daily")
        status, failed = event(c1, "ci", {}, token=TOKEN, event_id="evt-fail")
        assert status == 400 and "No schedule" in failed["error"]
        schedules.add_schedule("helper", "daily", cron="0 9 * * *", prompt="daily report")
        status, retried = event(c1, "ci", {}, token=TOKEN, event_id="evt-fail")
        assert status == 200 and retried["duplicate"] is False and len(fake.schedule_calls) == 4
        state_text = events.state_path().read_text(encoding="utf-8")
        assert "evt-1" in state_text and TOKEN not in state_text
    finally:
        c1.close()

    c2 = Client(root)
    try:
        fake2 = FakeScheduler()
        c2.hub.scheduler = fake2
        c2.hub.events.clock = Clock(2101.5)
        status, dup = event(c2, "ci", {}, token=TOKEN, event_id="evt-fail")
        assert status == 200 and dup["duplicate"] is True and fake2.schedule_calls == []
    finally:
        c2.close()


def test_schedule_action_reuses_run_now_and_real_scheduler_path(tmp_path, isolated_home, monkeypatch, client):
    _source(client, monkeypatch)
    fake = FakeScheduler()
    client.hub.scheduler = fake
    status, body = event(client, "ci", {}, token=TOKEN, event_id="sched-fake")
    assert status == 200 and body["action"] == "schedule" and body["schedule"] == "daily"
    assert body["run"]["status"] == "started"
    assert fake.schedule_calls == [("helper", "daily")]

    # with the real scheduler and a fake runner: no model API is called, runs.jsonl is written as usual
    calls = []

    def runner(bot_id, session_id, prompt):
        calls.append((bot_id, session_id, prompt))
        return ("ok", "")

    client.hub.scheduler = schedules.Scheduler(runner=runner)
    client.hub.scheduler.start()
    try:
        status, body = event(client, "ci", {}, token=TOKEN, event_id="sched-real")
        assert status == 200 and body["run"]["status"] == "started"
        client.hub.scheduler.wait_idle()
        assert len(calls) == 1 and calls[0][0] == "helper" and calls[0][2] == "daily report"
        runs = schedules.runs("helper")
        assert runs[-1]["task"] == "daily" and runs[-1]["status"] == "ok"
    finally:
        client.hub.scheduler.stop()


def test_session_action_uses_shared_runner_command_payload_and_errors(tmp_path, isolated_home, monkeypatch,
                                                                       client):
    bots.create_bot("helper")
    commands = bots.bot_dir("helper") / "commands"
    commands.mkdir(parents=True, exist_ok=True)
    (commands / "weekly.md").write_text("write the weekly summary", encoding="utf-8")
    monkeypatch.setenv("CI_TOKEN", TOKEN)
    events.write_source("ci", {"token_env": "CI_TOKEN", "action": "session", "bot": "helper", "command": "weekly"})
    calls = []

    def runner(bot_id, session_id, prompt):
        calls.append((bot_id, session_id, prompt))
        return ("ok", "")

    sched = schedules.Scheduler(runner=runner)
    sched.start()
    client.hub.scheduler = sched
    try:
        status, body = event(client, "ci", {"payload": {"repo": "app", "tag": "body-secret"}},
                             token=TOKEN, event_id="sess-1")
        assert status == 200 and body["action"] == "session" and body["session_id"] == body["run"]["session_id"]
        assert body["session_id"]
        assert sched.wait_idle()
        assert len(calls) == 1 and calls[0][0] == "helper" and calls[0][2] == "write the weekly summary"
        info = session.info(session.sessions_dir() / body["session_id"])
        assert info["bot"] == "helper" and "ci" in info["title"]
        assert schedules.runs("helper")[-1]["task"] == "event:ci"
        assert schedules.runs("helper")[-1]["status"] == "ok"
        assert "body-secret" not in calls[0][2]
    finally:
        sched.stop()

    # allow_payload (and the include_payload alias) append the request payload as context
    events.write_source("ci-payload", {"token_env": "CI_TOKEN", "action": "session", "bot": "helper",
                                       "prompt": "check this", "allow_payload": True})
    events.write_source("ci-alias", {"token_env": "CI_TOKEN", "action": "session", "bot": "helper",
                                     "prompt": "check this", "include_payload": True})
    payload_calls = []

    def runner2(bot_id, session_id, prompt):
        payload_calls.append(prompt)
        return ("ok", "")

    sched2 = schedules.Scheduler(runner=runner2)
    sched2.start()
    client.hub.scheduler = sched2
    try:
        for source, event_id in (("ci-payload", "p1"), ("ci-alias", "p2")):
            status, body = event(client, source, {"payload": {"branch": "main"}}, token=TOKEN, event_id=event_id)
            assert status == 200 and sched2.wait_idle()
        assert payload_calls == ["check this\n\n[Event payload]\n{\"branch\": \"main\"}"] * 2
    finally:
        sched2.stop()

    # a missing command file is a clear 4xx and creates no session
    events.write_source("ci-missing", {"token_env": "CI_TOKEN", "action": "session", "bot": "helper",
                                       "command": "nope"})
    fake = FakeScheduler()
    client.hub.scheduler = fake
    status, body = event(client, "ci-missing", {}, token=TOKEN, event_id="missing-1")
    assert status == 400 and "nope" in body["error"] and fake.prompt_calls == []
    assert audit_rows()[-1]["status"] == 400
    # unknown bot in config fails clearly at load time
    events.write_source("ci-badbot", {"token_env": "CI_TOKEN", "action": "session", "bot": "ghost", "prompt": "hi"})
    status, body = event(client, "ci-badbot", {}, token=TOKEN)
    assert status == 400 and "No bot" in body["error"]


def test_state_corruption_and_audit_failure_do_not_break_requests(tmp_path, isolated_home, monkeypatch, client,
                                                                  capsys):
    _source(client, monkeypatch)
    fake = FakeScheduler()
    client.hub.scheduler = fake
    events.events_dir().mkdir(parents=True, exist_ok=True)
    events.state_path().write_text("{not json", encoding="utf-8")
    status, body = event(client, "ci", {}, token=TOKEN, event_id="corrupt-1")
    assert status == 200 and body["ok"] is True and len(fake.schedule_calls) == 1
    err = capsys.readouterr().err
    assert "state.json is not valid JSON" in err
    assert json.loads(events.state_path().read_text(encoding="utf-8"))["events"]

    audit = events.audit_path()
    if audit.exists():
        audit.unlink()
    audit.mkdir()
    try:
        status, body = event(client, "ci", {}, token=TOKEN, event_id="corrupt-2")
        assert status == 200 and body["ok"] is True
        err = capsys.readouterr().err
        assert "audit.jsonl could not be appended" in err
    finally:
        audit.rmdir()
    status, body = event(client, "ci", {}, token=TOKEN, event_id="corrupt-2")
    assert status == 200 and body["duplicate"] is True
    rows = audit_rows()
    assert rows and rows[-1]["status"] == 200 and rows[-1]["duplicate"] is True
    if os.name != "nt":
        assert (events.audit_path().stat().st_mode & 0o777) == 0o600
