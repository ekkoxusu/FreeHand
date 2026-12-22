"""Scheduler seam: cron/at triggers in Asia/Shanghai, overlap skip, missed runs, one-shots and run records."""
from __future__ import annotations

from datetime import datetime, timezone

import pytest

from freehand import bots, schedules, session


def utc(y, m, d, hh, mm, ss=0):
    return datetime(y, m, d, hh, mm, ss, tzinfo=timezone.utc).timestamp()


class Clock:
    def __init__(self, now):
        self.now = now

    def __call__(self):
        return self.now


def test_cron_runs_in_shanghai_time_and_records_the_run(tmp_path, isolated_home):
    bots.create_bot("helper")
    calls = []

    def runner(bot_id, session_id, prompt):
        calls.append((bot_id, session_id, prompt))
        return ("ok", "")

    clock = Clock(utc(2026, 1, 1, 0, 59, 50))
    sched = schedules.Scheduler(runner=runner, clock=clock)
    schedules.add_schedule("helper", "morning", cron="0 9 * * *", prompt="daily report")
    try:
        sched.step(clock.now)                       # baseline: no trigger
        assert calls == []
        clock.now = utc(2026, 1, 1, 1, 0, 0)        # 09:00 in Asia/Shanghai
        sched.step(clock.now)
        assert sched.wait_idle()
        assert len(calls) == 1 and calls[0][0] == "helper" and calls[0][2] == "daily report"
        sid = calls[0][1]
        info = session.info(session.sessions_dir() / sid)
        assert info["bot"] == "helper" and "morning" in info["title"] and "2026-01-01" in info["title"]
        runs = schedules.runs("helper")
        assert len(runs) == 1
        run = runs[0]
        assert run["task"] == "morning" and run["status"] == "ok" and run["session_id"] == sid
        assert run["error"] == "" and run["duration_s"] >= 0
        # stepping inside the same minute does not fire twice
        clock.now = utc(2026, 1, 1, 1, 0, 30)
        sched.step(clock.now)
        assert sched.wait_idle() and len(calls) == 1
        # and a different UTC time that is not 09:00 Shanghai does not fire
        clock.now = utc(2026, 1, 1, 1, 1, 0)
        sched.step(clock.now)
        assert sched.wait_idle() and len(calls) == 1
    finally:
        sched.stop()


def test_one_time_at_fires_once_and_never_again(tmp_path, isolated_home):
    bots.create_bot("helper")
    calls = []

    def runner(bot_id, session_id, prompt):
        calls.append(prompt)
        return ("ok", "")

    clock = Clock(utc(2026, 1, 1, 0, 0, 0))
    sched = schedules.Scheduler(runner=runner, clock=clock)
    schedules.add_schedule("helper", "once", at="2026-01-01T09:30:00", prompt="one shot")
    try:
        sched.step(clock.now)
        clock.now = utc(2026, 1, 1, 1, 30, 0)
        sched.step(clock.now)
        assert sched.wait_idle() and calls == ["one shot"]
        clock.now = utc(2026, 1, 1, 2, 0, 0)
        sched.step(clock.now)
        assert sched.wait_idle() and calls == ["one shot"]
        assert schedules.list_schedules("helper")[0]["fired_at"]
    finally:
        sched.stop()


def test_missed_triggers_are_not_caught_up_on_startup(tmp_path, isolated_home):
    bots.create_bot("helper")
    calls = []
    clock = Clock(utc(2026, 1, 1, 2, 0, 0))         # 10:00 Shanghai, after the 09:00 trigger
    sched = schedules.Scheduler(runner=lambda *a: calls.append(a) or ("ok", ""), clock=clock)
    schedules.add_schedule("helper", "morning", cron="0 9 * * *", prompt="missed")
    schedules.add_schedule("helper", "past", at="2026-01-01T09:15:00", prompt="also missed")
    try:
        sched.step(clock.now)
        assert sched.wait_idle()
        assert calls == []
        clock.now = utc(2026, 1, 2, 1, 0, 0)        # next day 09:00 Shanghai fires normally
        sched.step(clock.now)
        assert sched.wait_idle() and len(calls) == 1 and calls[0][2] == "missed"
    finally:
        sched.stop()


def test_overlapping_run_is_recorded_as_skipped(tmp_path, isolated_home):
    import threading
    bots.create_bot("helper")
    gate = threading.Event()
    started = threading.Event()
    calls = []

    def runner(bot_id, session_id, prompt):
        calls.append(prompt)
        started.set()
        gate.wait(5)
        return ("ok", "")

    clock = Clock(utc(2026, 1, 1, 0, 59, 0))
    sched = schedules.Scheduler(runner=runner, clock=clock)
    schedules.add_schedule("helper", "busy", cron="0 9 * * *", prompt="first")
    try:
        sched.step(clock.now)
        clock.now = utc(2026, 1, 1, 1, 0, 0)
        sched.step(clock.now)
        assert started.wait(5)
        # run_now while the job is still running is skipped, with a run record
        result = sched.run_now("helper", "busy")
        assert result["status"] == "skipped"
        gate.set()
        assert sched.wait_idle()
        assert calls == ["first"]
        runs = schedules.runs("helper")
        assert [r["status"] for r in runs] == ["skipped", "ok"] or [r["status"] for r in runs] == ["ok", "skipped"]
        assert any(r["status"] == "skipped" and "running" in r["error"] for r in runs)
    finally:
        gate.set()
        sched.stop()


def test_failure_is_recorded_without_retry_and_command_files_are_used(tmp_path, isolated_home):
    bots.create_bot("helper")
    commands_dir = bots.bot_dir("helper") / "commands"
    commands_dir.mkdir(parents=True, exist_ok=True)
    (commands_dir / "weekly.md").write_text("write the weekly summary", encoding="utf-8")
    calls = []

    def runner(bot_id, session_id, prompt):
        calls.append(prompt)
        return ("failed", "model exploded")

    clock = Clock(utc(2026, 1, 1, 0, 59, 0))
    sched = schedules.Scheduler(runner=runner, clock=clock)
    schedules.add_schedule("helper", "weekly", at="2026-01-01T09:00:00", command="weekly")
    try:
        sched.step(clock.now)
        clock.now = utc(2026, 1, 1, 1, 0, 0)
        sched.step(clock.now)
        assert sched.wait_idle()
        assert calls == ["write the weekly summary"]
        clock.now = utc(2026, 1, 1, 1, 1, 0)
        sched.step(clock.now)
        assert sched.wait_idle() and calls == ["write the weekly summary"]   # one-shot: no retry
        run = schedules.runs("helper")[0]
        assert run["status"] == "failed" and "model exploded" in run["error"] and run["session_id"]

        # a missing command file fails clearly
        schedules.add_schedule("helper", "broken", at="2026-01-01T09:05:00", command="missing")
        clock.now = utc(2026, 1, 1, 1, 5, 0)
        sched.step(clock.now)
        assert sched.wait_idle()
        broken = [r for r in schedules.runs("helper") if r["task"] == "broken"][0]
        assert broken["status"] == "failed" and "missing" in broken["error"]
    finally:
        sched.stop()


def test_schedule_crud_and_validation(tmp_path, isolated_home):
    bots.create_bot("helper")
    s = schedules.add_schedule("helper", "daily", cron="*/5 9-17 * * 1-5", prompt="check")
    assert s["name"] == "daily" and s["enabled"] is True
    assert [x["name"] for x in schedules.list_schedules("helper")] == ["daily"]
    schedules.toggle_schedule("helper", "daily", False)
    assert schedules.list_schedules("helper")[0]["enabled"] is False
    schedules.remove_schedule("helper", "daily")
    assert schedules.list_schedules("helper") == []
    with pytest.raises(schedules.ScheduleError):
        schedules.add_schedule("helper", "bad", cron="not a cron", prompt="x")
    with pytest.raises(schedules.ScheduleError):
        schedules.add_schedule("helper", "bad", prompt="x")
    with pytest.raises(schedules.ScheduleError):
        schedules.add_schedule("helper", "bad", cron="* * * * *")
    with pytest.raises(schedules.ScheduleError):
        schedules.add_schedule("helper", "bad", at="not a date", prompt="x")
    with pytest.raises(schedules.ScheduleError):
        schedules.add_schedule("helper", "bad", cron="* * * * *", prompt="x", command="y")
    assert schedules.cron_matches("0 9 * * *", datetime(2026, 1, 1, 1, 0, tzinfo=timezone.utc))
    assert not schedules.cron_matches("0 9 * * *", datetime(2026, 1, 1, 2, 0, tzinfo=timezone.utc))
    assert schedules.cron_matches("0 9 * * *", datetime(2026, 1, 1, 9, 0))
