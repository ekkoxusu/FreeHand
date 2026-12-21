"""The figures an interface shows next to its input: the latest model call and the session totals, how they are
derived, and how they reach a page while a turn runs."""
from __future__ import annotations

import json

import pytest

import test_server
from fakes import FakeResponses, call, load_runtime, say
from freehand import control, session
from repl_driver import wait_until


def new_agent(tmp_path):
    agent = load_runtime(tmp_path / "s").Agent(tmp_path / "s")
    agent.cfg.update(model="fake-model", context_window=10_000)
    return agent


def usage(inp, cached=0, written=0, out=0, reasoning=0):
    return {"input_tokens": inp, "output_tokens": out, "output_tokens_details": {"reasoning_tokens": reasoning},
            "input_tokens_details": {"cached_tokens": cached, "cache_write_tokens": written}}


def test_speed_and_cache_hit_come_from_the_latest_call_apart_from_the_totals(tmp_path):
    agent = new_agent(tmp_path)
    first, second = (1_000, 900, 50, 0.5), (2_000, 1_700, 330, 1.6)       # input, cached, output, latency
    for inp, cached, out, latency in (first, second):
        agent.account({"usage": usage(inp, cached=cached, out=out), "_latency_s": latency, "model": "served-as"})
    inp, cached, out, latency = second
    s = control.usage_stats(agent.meta, agent.cfg)
    # the call that was just accounted, on its own
    assert s["last_call"]["tokens_per_s"] == round(out / latency, 1)
    assert s["last_call"]["cache_hit_ratio"] == pytest.approx(cached / inp)
    assert s["last_call"]["new_tokens"] == inp - cached
    assert (s["last_call"]["input_tokens"], s["last_call"]["cached_tokens"], s["last_call"]["output_tokens"]) == \
        (inp, cached, out)
    assert s["last_call"]["context_tokens"] == inp and s["last_call"]["model"] == "served-as"
    assert s["last_call"]["latency_s"] == pytest.approx(latency)
    # the page's short form reads the same latest call
    assert s["tokens_per_s"] == s["last_call"]["tokens_per_s"]
    # the session's totals, and the share of all input that came from the cache
    total_in, total_cached = first[0] + second[0], first[1] + second[1]
    assert (s["input_tokens"], s["cached_tokens"], s["output_tokens"]) == (total_in, total_cached, first[2] + out)
    assert s["cache_hit_ratio"] == pytest.approx(total_cached / total_in)
    assert s["cache_hit_ratio"] != pytest.approx(s["last_call"]["cache_hit_ratio"])
    assert s["model_latency_s"] == pytest.approx(first[3] + latency)
    # the window after that call
    assert s["context_remaining_tokens"] == agent.cfg["context_window"] - inp


def test_nothing_is_divided_by_zero_and_sessions_without_a_latest_call_stay_blank(tmp_path):
    agent = new_agent(tmp_path)
    blank = {"tokens_per_s": None, "cache_hit_ratio": None, "new_tokens": 0}
    # a session that has not called the model yet
    s = control.usage_stats(agent.meta, agent.cfg)
    assert s["last_call"] == blank and s["tokens_per_s"] is None and s["cache_hit_ratio"] is None
    assert s["context_remaining_tokens"] == agent.cfg["context_window"]       # an empty window is all that is left
    # saved before last_call existed: what it does know is still shown, the latest call is not made up
    old = {**agent.meta, "input_tokens": 3_000, "cached_tokens": 1_500, "last_context_tokens": 2_000}
    old.pop("last_call", None)
    s = control.usage_stats(old, agent.cfg)
    assert s["last_call"] == blank and s["tokens_per_s"] is None
    assert s["input_tokens"] == 3_000 and s["cache_hit_ratio"] == pytest.approx(1_500 / 3_000)
    assert s["context_remaining_tokens"] == agent.cfg["context_window"] - 2_000
    # a call with no latency, or no input, has no rate to show
    agent.account({"usage": usage(0), "_latency_s": 0})
    s = control.usage_stats(agent.meta, agent.cfg)
    assert s["tokens_per_s"] is None and s["last_call"]["cache_hit_ratio"] is None
    agent.account({"usage": usage(500), "_latency_s": 2.0})
    s = control.usage_stats(agent.meta, agent.cfg)
    assert s["tokens_per_s"] == 0.0 and s["cache_hit_ratio"] == 0.0       # known: nothing generated, nothing cached
    # without a window configured, no remainder is invented
    agent.cfg.pop("context_window")
    assert control.usage_stats(agent.meta, agent.cfg)["context_remaining_tokens"] is None


def test_a_cache_keepalive_leaves_the_latest_call_and_is_saved_with_the_session(tmp_path):
    agent = new_agent(tmp_path)
    agent.account({"usage": usage(1_000, cached=900, out=50), "_latency_s": 1.0, "model": "m"})
    latest = dict(agent.meta["last_call"])
    agent.account({"usage": usage(2_000, cached=2_000)}, keepalive=True)
    assert agent.meta["last_call"] == latest and agent.meta["model_calls"] == 1
    agent.save_meta()
    saved = json.loads((tmp_path / "s" / ".state" / "meta.json").read_text())
    assert json.loads(json.dumps(saved["last_call"])) == latest   # the page can show it again after a restart


def test_the_latest_call_is_accounted_once_an_observer_can_tell_the_page(tmp_path):
    seen = []
    agent = new_agent(tmp_path)
    agent.observer = lambda kind, data: seen.append(kind)
    agent.account({"usage": usage(1_000, cached=900, out=50), "_latency_s": 1.0, "model": "m"})
    agent.account({"usage": usage(2_000, cached=2_000)}, keepalive=True)
    agent.account({"usage": {"output_tokens": 5}, "_latency_s": 0.1}, keepalive=True)
    assert seen == ["usage"]                      # once per model call, never for a keepalive


def test_the_page_hears_each_call_as_it_is_accounted_and_the_turn_once_it_ends(tmp_path, isolated_home):
    srv = FakeResponses([[call("bash", 1, command="echo hi > made.txt && cat made.txt")], [say("Made it.")]])
    client = test_server.Client(tmp_path)
    try:
        session.save_setting("api_base", srv.url)
        session.set_trust(tmp_path, True)
        _, made = client.request("/api/sessions", {})
        sid, seen = made["id"], []
        client.events(sid, seen)
        assert client.request(f"/api/sessions/{sid}/message", {"text": "make a file"}) == (200, {"result": "started"})
        wait_until(lambda: any(e["type"] == "idle" for e in seen), what="the turn to end")
        status, data = client.request(f"/api/sessions/{sid}")
    finally:
        client.close()
        srv.close()

    kinds = [e["type"] for e in seen]
    told_at = [i for i, kind in enumerate(kinds) if kind == "usage"]
    assert len(told_at) == 2 and told_at[0] < kinds.index("tool_start") < told_at[1]    # one after each call
    told = [e["state"] for e in seen if e["type"] == "usage"]
    # the first call is 1000 input (900 from the cache); the second 1001, as the fake reports
    for k, state in enumerate(told):
        inp, cached = 1000 + k, 900
        assert state["last_call"]["input_tokens"] == inp and state["last_call"]["tokens_per_s"] > 0
        assert state["last_call"]["cache_hit_ratio"] == pytest.approx(cached / inp)
        assert state["tokens_per_s"] == state["last_call"]["tokens_per_s"]
        assert state["cache_hit_ratio"] == pytest.approx(900 * (k + 1) / sum(1000 + j for j in range(k + 1)))
    assert told[0]["busy"] is True                  # told while the turn goes on, not once it is over
    assert told[0]["last_turn"] is None             # no turn has ended in this process yet

    assert status == 200
    state = data["state"]
    last, totals = state["last_call"], state
    assert (totals["input_tokens"], totals["cached_tokens"], totals["output_tokens"]) == (1000 + 1001, 1800, 100)
    assert totals["cache_write_tokens"] == 0 and totals["model_calls"] == 2
    assert last["output_tokens"] == 50 and last["context_tokens"] == 1001
    assert state["context_tokens"] == 1001 and state["context_window"] and state["context_remaining_tokens"] == \
        state["context_window"] - 1001
    assert state["context_share"] == pytest.approx(1001 / state["context_window"])
    assert state["last_turn"]["model_calls"] == 2 and state["last_turn"]["status"] == "replied"
    assert state["last_turn"]["elapsed_s"] >= 0
    ended = [e for e in seen if e["type"] == "idle"][-1]
    assert ended["state"]["last_turn"]["model_calls"] == 2 and ended["state"]["last_turn"]["elapsed_s"] >= 0
