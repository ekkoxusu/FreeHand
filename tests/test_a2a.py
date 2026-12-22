"""A2A service seam: queues, sync/async delivery, thread sessions, limits and restart recovery."""
from __future__ import annotations

import json
import threading
import time
from pathlib import Path

import pytest

from freehand import a2a, bots, session


class Clock:
    def __init__(self, now=1_700_000_000.0):
        self.now = now

    def __call__(self):
        return self.now


def wait_for(cond, timeout=5.0, what="condition"):
    end = time.time() + timeout
    while time.time() < end:
        if cond():
            return
        time.sleep(0.01)
    raise AssertionError(f"timed out waiting for {what}")


def test_ask_wakes_recipient_auto_replies_and_wakes_sender_reusing_thread_sessions(tmp_path, isolated_home):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    calls = []

    def runner(bot_id, session_id, text):
        calls.append((bot_id, session_id, text))
        return "beta answer" if bot_id == "beta" else "alpha noted"

    svc = a2a.A2AService(runner=runner)
    try:
        sent = svc.send_message("alpha", "beta", type="ask", subject="Hello", body="what is up?")
        assert sent["type"] == "ask" and sent["from"] == "alpha" and sent["to"] == "beta"
        assert sent["thread_id"] and sent["id"]
        assert svc.wait_idle()
        # beta ran once, alpha woke once with the auto reply
        assert [c[0] for c in calls] == ["beta", "alpha"]
        assert "what is up?" in calls[0][2]
        assert "beta answer" in calls[1][2]
        thread = svc.read_thread("alpha", sent["thread_id"])
        assert set(thread["sessions"]) == {"alpha", "beta"}
        # both bots got their own persistent session, titled after the thread
        for bot_id, sid in thread["sessions"].items():
            d = session.sessions_dir() / sid
            assert session.info(d)["bot"] == bot_id
            assert session.info(d)["title"].startswith("↔ ")
            assert "Hello" in session.info(d)["title"]
        types = [(m["from"], m["to"], m["type"], m["status"]) for m in thread["messages"]]
        assert types == [("alpha", "beta", "ask", "done"), ("beta", "alpha", "reply", "done")]

        # a second ask in the same thread appends to the same sessions
        again = svc.send_message("alpha", "beta", type="ask", subject="More", body="second", thread_id=sent["thread_id"])
        assert again["thread_id"] == sent["thread_id"]
        assert svc.wait_idle()
        assert svc.unread_count("alpha") >= 1
        thread = svc.read_thread("alpha", sent["thread_id"])
        assert svc.unread_count("alpha") == 0
        assert thread["sessions"] == json.loads(
            (Path(a2a.messages_dir()) / f"{sent['thread_id']}.json").read_text())["sessions"]
        assert calls[2][0] == "beta" and calls[2][1] == calls[0][1]
        assert calls[3][0] == "alpha" and calls[3][1] == calls[1][1]
        inbox = svc.inbox("alpha")
        assert len([m for m in inbox if m["type"] == "reply"]) == 2
    finally:
        svc.close()


def test_tell_wakes_recipient_without_a_reply(tmp_path, isolated_home):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    calls = []

    def runner(bot_id, session_id, text):
        calls.append((bot_id, text))
        return "done"

    svc = a2a.A2AService(runner=runner)
    try:
        svc.send_message("alpha", "beta", type="tell", subject="FYI", body="just so you know")
        assert svc.wait_idle()
        assert [c[0] for c in calls] == ["beta"]
        thread = svc.read_thread("beta", svc.inbox("beta")[0]["thread_id"])
        assert [m["type"] for m in thread["messages"]] == ["tell"]
        assert thread["messages"][0]["status"] == "done"
    finally:
        svc.close()


def test_queue_is_serial_per_bot_and_rejects_when_full(tmp_path, isolated_home):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    gate = threading.Event()
    started = threading.Event()
    calls = []

    def runner(bot_id, session_id, text):
        calls.append(text)
        started.set()
        gate.wait(5)
        return "ok"

    svc = a2a.A2AService(runner=runner, queue_limit=2)
    try:
        svc.send_message("alpha", "beta", type="tell", subject="1", body="one")
        assert started.wait(5)
        wait_for(lambda: svc.inbox("beta") and svc.inbox("beta")[0]["status"] == "processing", what="processing")
        svc.send_message("alpha", "beta", type="tell", subject="2", body="two")
        svc.send_message("alpha", "beta", type="tell", subject="3", body="three")
        with pytest.raises(a2a.A2AError, match="queue"):
            svc.send_message("alpha", "beta", type="tell", subject="4", body="four")
        gate.set()
        assert svc.wait_idle()
        assert len(calls) == 3
        audit = (Path(a2a.messages_dir()) / "audit.jsonl").read_text()
        assert "queue" in audit
    finally:
        gate.set()
        svc.close()


def test_global_auto_run_concurrency_is_capped(tmp_path, isolated_home):
    bots.ensure_default()
    for name in ("a", "b", "c"):
        bots.create_bot(name)
    lock = threading.Lock()
    active = 0
    peak = 0
    gate = threading.Event()
    started = []

    def runner(bot_id, session_id, text):
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
            started.append(bot_id)
        gate.wait(5)
        with lock:
            active -= 1
        return "ok"

    svc = a2a.A2AService(runner=runner, concurrency=2)
    try:
        for to in ("a", "b", "c"):
            svc.send_message("default", to, type="tell", subject="s", body="go")
        wait_for(lambda: len(started) == 2, what="two concurrent runs")
        time.sleep(0.05)
        assert peak == 2
        gate.set()
        assert svc.wait_idle()
        assert peak <= 2 and len(started) == 3
    finally:
        gate.set()
        svc.close()


def test_call_bot_waits_for_the_reply_and_times_out_without_waking_later(tmp_path, isolated_home):
    bots.create_bot("caller")
    bots.create_bot("worker")
    calls = []
    gate = threading.Event()
    block = {"on": False}

    def runner(bot_id, session_id, text):
        calls.append((bot_id, text))
        if bot_id == "worker" and block["on"]:
            gate.wait(5)
        return "sync answer"

    svc = a2a.A2AService(runner=runner, call_timeout=5, call_timeout_max=10)
    try:
        result = svc.call_bot("caller", "worker", "do the thing")
        assert result["status"] == "ok" and "sync answer" in result["reply"]
        assert [c[0] for c in calls] == ["worker"]          # the caller's session is not woken

        block["on"] = True
        timed_out = svc.call_bot("caller", "worker", "slow thing", timeout_s=0.05)
        assert timed_out["status"] == "timeout"
        gate.set()
        assert svc.wait_idle()
        # the late reply is stored and visible, but the caller is not woken
        assert [c[0] for c in calls] == ["worker", "worker"]
        inbox = svc.inbox("caller")
        assert any("sync answer" in m["body"] and m["type"] == "reply" for m in inbox)
        thread = svc.read_thread("caller", timed_out["thread_id"])
        assert [m["status"] for m in thread["messages"] if m["type"] == "ask"] == ["timeout"]
    finally:
        gate.set()
        svc.close()


def test_explicit_reply_during_a_run_suppresses_the_auto_reply(tmp_path, isolated_home):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    seen = []
    svc = a2a.A2AService(runner=None)
    def runner(bot_id, session_id, text):
        seen.append(bot_id)
        if bot_id == "beta":
            inbox = svc.inbox("beta")
            ask = next(m for m in inbox if m["type"] == "ask" and m["status"] == "processing")
            svc.reply("beta", ask["id"], "explicit reply")
            return "ignored final text"
        return "noted"
    svc.runner = runner
    try:
        sent = svc.send_message("alpha", "beta", type="ask", subject="Q", body="body")
        assert svc.wait_idle()
        thread = svc.read_thread("alpha", sent["thread_id"])
        replies = [m for m in thread["messages"] if m["type"] == "reply"]
        assert [m["body"] for m in replies] == ["explicit reply"]
        assert seen == ["beta", "alpha"]
        assert "explicit reply" in svc.inbox("alpha")[0]["body"]
    finally:
        svc.close()


def test_hop_limit_is_refused_and_recorded(tmp_path, isolated_home):
    for name in ("a", "b", "c"):
        bots.create_bot(name)
    outcomes = {}

    def runner(bot_id, session_id, text):
        if bot_id == "b":
            svc.send_message("b", "c", type="tell", subject="next", body="chain")
        elif bot_id == "c":
            try:
                svc.send_message("c", "a", type="tell", subject="loop", body="too far")
            except Exception as exc:  # noqa: BLE001
                outcomes["c_send"] = str(exc)
        return "ok"

    svc = a2a.A2AService(runner=runner, max_hops=2)
    try:
        svc.send_message("a", "b", type="tell", subject="start", body="hop one")
        assert svc.wait_idle()
        assert "hop" in outcomes["c_send"] and "limit" in outcomes["c_send"]
        audit = (Path(a2a.messages_dir()) / "audit.jsonl").read_text()
        assert "hop" in audit
    finally:
        svc.close()


def test_rate_limit_is_per_bot_and_resets_with_the_clock(tmp_path, isolated_home):
    bots.create_bot("a")
    bots.create_bot("b")
    clock = Clock()
    svc = a2a.A2AService(runner=lambda *a: "ok", rate_limit=2, clock=clock)
    try:
        svc.send_message("a", "b", type="tell", subject="r1", body="one")
        svc.send_message("a", "b", type="tell", subject="r2", body="two")
        with pytest.raises(a2a.A2AError, match="rate"):
            svc.send_message("a", "b", type="tell", subject="r3", body="three")
        assert svc.wait_idle()
        clock.now += 61
        svc.send_message("a", "b", type="tell", subject="r4", body="four")
        assert svc.wait_idle()
        assert "rate" in (Path(a2a.messages_dir()) / "audit.jsonl").read_text()
    finally:
        svc.close()


def test_sync_call_bot_back_into_the_same_thread_is_refused(tmp_path, isolated_home):
    bots.create_bot("a")
    bots.create_bot("b")
    outcomes = {}

    def runner(bot_id, session_id, text):
        if bot_id == "b":
            try:
                svc.call_bot("b", "a", "call back")
            except Exception as exc:  # noqa: BLE001
                outcomes["mutual"] = str(exc)
        return "ok"

    svc = a2a.A2AService(runner=runner)
    try:
        svc.send_message("a", "b", type="ask", subject="Q", body="call")
        assert svc.wait_idle()
        assert "same thread" in outcomes["mutual"]
    finally:
        svc.close()


def test_restart_marks_processing_failed_and_requeues_queued(tmp_path, isolated_home):
    bots.create_bot("alpha")
    bots.create_bot("beta")
    gate = threading.Event()
    started = threading.Event()

    def blocking_runner(bot_id, session_id, text):
        started.set()
        gate.wait(30)
        return "late"

    first = a2a.A2AService(runner=blocking_runner, concurrency=1)
    sent = first.send_message("alpha", "beta", type="tell", subject="one", body="first")
    assert started.wait(5)
    wait_for(lambda: first.inbox("beta") and first.inbox("beta")[0]["status"] == "processing", what="processing")
    queued = first.send_message("alpha", "beta", type="tell", subject="two", body="second",
                                    thread_id=sent["thread_id"])
    first.close()                                        # leaves the first job "processing", second "queued"

    processed = []

    def runner(bot_id, session_id, text):
        processed.append((bot_id, text))
        return "ok"

    second = a2a.A2AService(runner=runner)
    try:
        assert second.wait_idle()
        assert len(processed) == 1 and "second" in processed[0][1]
        thread = second.read_thread("beta", sent["thread_id"])
        by_id = {m["id"]: m for m in thread["messages"]}
        assert by_id[sent["id"]]["status"] == "failed"
        assert "restart" in by_id[sent["id"]].get("error", "")
        assert by_id[queued["id"]]["status"] == "done"
    finally:
        second.close()
        gate.set()
