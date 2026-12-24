"""Per-bot schedules: cron or one-time triggers in Asia/Shanghai, run history, in-process scheduler thread."""
from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any, Callable

from freehand import bots, session

try:
    from zoneinfo import ZoneInfo
    SHANGHAI = ZoneInfo("Asia/Shanghai")
except Exception:  # noqa: BLE001 - no tzdata: China has no DST, fixed UTC+8 is the same
    SHANGHAI = timezone(timedelta(hours=8))

NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
RUNS_LOCK = threading.Lock()


class ScheduleError(ValueError):
    """A schedule the person has to know about; the message is for them."""


def schedules_dir(bot_id: str) -> Path:
    if not bots.valid_id(bot_id):
        raise ScheduleError(f"Invalid bot id {bot_id!r}.")
    path = bots.bot_dir(bot_id) / "schedules"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _shanghai(when: float | datetime | None = None) -> datetime:
    if when is None:
        when = time.time()
    if isinstance(when, datetime):
        if when.tzinfo is None:
            return when.replace(tzinfo=SHANGHAI)
        return when.astimezone(SHANGHAI)
    return datetime.fromtimestamp(float(when), SHANGHAI)


def _parse_field(text: str, lo: int, hi: int, *, dow: bool = False) -> set[int]:
    values: set[int] = set()
    if not text:
        raise ScheduleError("cron field is empty.")
    for part in text.split(","):
        step = 1
        base = part
        if "/" in part:
            base, _, raw_step = part.partition("/")
            if not raw_step.isdigit() or int(raw_step) <= 0:
                raise ScheduleError(f"invalid cron step {part!r}.")
            step = int(raw_step)
        if base == "*":
            start, end = lo, hi
        elif "-" in base:
            a, _, b = base.partition("-")
            if not (a.isdigit() and b.isdigit()):
                raise ScheduleError(f"invalid cron range {part!r}.")
            start, end = int(a), int(b)
        elif base.isdigit():
            start = end = int(base)
        else:
            raise ScheduleError(f"invalid cron field {part!r}.")
        if start < lo or end > hi or start > end:
            raise ScheduleError(f"cron value out of range: {part!r}.")
        for value in range(start, end + 1, step):
            values.add(0 if dow and value == 7 else value)
    return values


@lru_cache(maxsize=128)
def _cron(expr: str) -> tuple[set[int], set[int], set[int], set[int], set[int], bool, bool]:
    parts = str(expr).split()
    if len(parts) != 5:
        raise ScheduleError("cron must have 5 fields: minute hour day month weekday.")
    minute = _parse_field(parts[0], 0, 59)
    hour = _parse_field(parts[1], 0, 23)
    dom = _parse_field(parts[2], 1, 31)
    month = _parse_field(parts[3], 1, 12)
    dow = _parse_field(parts[4], 0, 7, dow=True)
    return minute, hour, dom, month, dow, parts[2] != "*", parts[4] != "*"


def cron_matches(expr: str, when: float | datetime | None = None) -> bool:
    minute, hour, dom, month, dow, dom_restricted, dow_restricted = _cron(str(expr))
    local = _shanghai(when)
    if local.minute not in minute or local.hour not in hour or local.month not in month:
        return False
    weekday = (local.weekday() + 1) % 7          # cron: Sunday = 0
    dom_ok, dow_ok = local.day in dom, weekday in dow
    if dom_restricted and dow_restricted:
        return dom_ok or dow_ok
    if dom_restricted:
        return dom_ok
    if dow_restricted:
        return dow_ok
    return True


def parse_at(value: Any) -> float:
    raw = str(value or "").strip()
    if not raw:
        raise ScheduleError("at must be an ISO date-time.")
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        raise ScheduleError(f"at is not an ISO date-time: {value!r}.") from None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=SHANGHAI)
    return dt.timestamp()


def normalize(data: dict[str, Any]) -> dict[str, Any]:
    name = data.get("name")
    if not isinstance(name, str) or not NAME.fullmatch(name):
        raise ScheduleError("Schedule names are letters, digits, `.`, `_` and `-`, up to 64 characters.")
    cron, at = data.get("cron"), data.get("at")
    if bool(cron) == bool(at):
        raise ScheduleError("Give either cron or at.")
    prompt, command = data.get("prompt"), data.get("command")
    if bool(prompt) == bool(command):
        raise ScheduleError("Give either prompt or command.")
    enabled = data.get("enabled", True)
    if not isinstance(enabled, bool):
        raise ScheduleError("enabled must be true or false.")
    out: dict[str, Any] = {"name": name, "enabled": enabled}
    if cron:
        _cron(str(cron))                         # validates the expression
        out["cron"] = str(cron)
    if at:
        parse_at(at)                             # validates the date-time
        out["at"] = str(at)
    if prompt:
        out["prompt"] = str(prompt)
    if command:
        if not NAME.fullmatch(str(command)):
            raise ScheduleError("command must name a file in commands/ (letters, digits, `.`, `_`, `-`).")
        out["command"] = str(command)
    if data.get("fired_at"):
        out["fired_at"] = str(data["fired_at"])
    return out


def _path(bot_id: str, name: str) -> Path:
    if not NAME.fullmatch(str(name)):
        raise ScheduleError("Schedule names are letters, digits, `.`, `_` and `-`, up to 64 characters.")
    return schedules_dir(bot_id) / f"{name}.json"


def _atomic_write(path: Path, data: dict[str, Any]) -> None:
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(json.dumps(data, indent=1, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def add_schedule(bot_id: str, name: str, *, cron: str | None = None, at: str | None = None,
                 prompt: str | None = None, command: str | None = None,
                 enabled: bool = True) -> dict[str, Any]:
    bots.get_bot(bot_id)
    data = {k: v for k, v in (("cron", cron), ("at", at), ("prompt", prompt), ("command", command)) if v}
    sched = normalize({"name": name, "enabled": enabled, **data})
    _atomic_write(_path(bot_id, name), sched)
    return sched


def get_schedule(bot_id: str, name: str) -> dict[str, Any]:
    path = _path(bot_id, name)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise ScheduleError(f"No schedule is called {name!r}.") from None
    except ValueError:
        raise ScheduleError(f"Schedule {name!r} is not valid JSON.") from None
    if not isinstance(data, dict):
        raise ScheduleError(f"Schedule {name!r} is not a JSON object.")
    data.setdefault("name", name)
    data.setdefault("enabled", True)
    return data


def list_schedules(bot_id: str) -> list[dict[str, Any]]:
    folder = bots.bot_dir(bot_id) / "schedules"
    if not folder.is_dir():
        return []
    rows = []
    for path in sorted(folder.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict):
            data.setdefault("name", path.stem)
            data.setdefault("enabled", True)
            rows.append(data)
    return rows


def remove_schedule(bot_id: str, name: str) -> None:
    path = _path(bot_id, name)
    if not path.is_file():
        raise ScheduleError(f"No schedule is called {name!r}.")
    path.unlink()


def toggle_schedule(bot_id: str, name: str, enabled: bool) -> dict[str, Any]:
    if not isinstance(enabled, bool):
        raise ScheduleError("enabled must be true or false.")
    sched = get_schedule(bot_id, name)
    sched["enabled"] = enabled
    _atomic_write(_path(bot_id, name), sched)
    return sched


def _mark_fired(bot_id: str, name: str, when: float) -> None:
    try:
        sched = get_schedule(bot_id, name)
    except ScheduleError:
        return
    sched["fired_at"] = _shanghai(when).isoformat()
    _atomic_write(_path(bot_id, name), sched)


def record_run(bot_id: str, record: dict[str, Any]) -> None:
    path = schedules_dir(bot_id) / "runs.jsonl"
    line = json.dumps(record, ensure_ascii=False) + "\n"
    with RUNS_LOCK:
        with open(path, "a", encoding="utf-8") as f:
            f.write(line)


def runs(bot_id: str, limit: int = 200) -> list[dict[str, Any]]:
    path = bots.bot_dir(bot_id) / "schedules" / "runs.jsonl"
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    rows = []
    for line in lines[-limit:]:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if isinstance(row, dict):
            rows.append(row)
    return rows


def _no_runner(bot_id: str, session_id: str, prompt: str) -> tuple[str, str]:
    raise RuntimeError("no agent runner is configured for scheduled runs")


class Scheduler:
    def __init__(self, *, runner: Callable[[str, str, str], Any] | None = None,
                 clock: Callable[[], float] | None = None, tick_s: float = 1.0) -> None:
        self.runner = runner or _no_runner
        self.clock = clock or time.time
        self.tick_s = float(tick_s)
        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.running: set[tuple[str, str]] = set()
        self.pending = 0
        self.threads: list[threading.Thread] = []
        self.closed = False
        self.last_tick: float | None = None
        self._loop: threading.Thread | None = None
        self._stop_event = threading.Event()

    def _due(self, sched: dict[str, Any], prev: float, now: float) -> bool:
        if sched.get("at") and not sched.get("fired_at"):
            try:
                at = parse_at(sched["at"])
            except ScheduleError:
                return False
            return prev < at <= now
        if sched.get("cron"):
            local = _shanghai(now)
            if not cron_matches(sched["cron"], local):
                return False
            minute_start = local.replace(second=0, microsecond=0).timestamp()
            return prev < minute_start <= now
        return False

    def step(self, now: float | None = None) -> list[tuple[str, str]]:
        current = float(self.clock() if now is None else now)
        with self.lock:
            prev, self.last_tick = self.last_tick, current
            if prev is None:
                return []
            due: list[tuple[str, str]] = []
            for bot in bots.list_bots():
                for sched in list_schedules(bot["id"]):
                    if not sched.get("enabled", True):
                        continue
                    if not self._due(sched, prev, current):
                        continue
                    due.append((bot["id"], sched["name"]))
                    if sched.get("at") and not sched.get("fired_at"):
                        _mark_fired(bot["id"], sched["name"], current)
            for bot_id, name in due:
                self._trigger(bot_id, name, current)
            return due

    def run_now(self, bot_id: str, name: str) -> dict[str, Any]:
        get_schedule(bot_id, name)
        return self._trigger(bot_id, name, float(self.clock()))

    def run_prompt(self, bot_id: str, text: str, *, title: str = "", task: str = "event") -> dict[str, Any]:
        """Start one turn for a bot outside its schedules (used by event triggers); returns the new session id."""
        started = float(self.clock())
        work = bots.workspace(bots.get_bot(bot_id))
        d = session.create(work, interactive=True, web=True, bot=bot_id)
        session_id = d.name
        session.set_title(d, title or f"⚡ {task} · {_shanghai(started).strftime('%Y-%m-%d')}")
        key = (bot_id, f"{task}:{uuid.uuid4().hex[:8]}")
        with self.lock:
            self.running.add(key)
            self.pending += 1
            thread = threading.Thread(target=self._run, args=(bot_id, task, started),
                                      kwargs={"text": str(text or ""), "session_id": session_id, "key": key},
                                      name="freehand-event", daemon=True)
            self.threads.append(thread)
            thread.start()
            return {"status": "started", "task": task, "time": started, "session_id": session_id}

    def _trigger(self, bot_id: str, name: str, now: float) -> dict[str, Any]:
        key = (bot_id, name)
        with self.lock:
            if key in self.running:
                record = {"time": now, "task": name, "status": "skipped",
                          "error": "previous run still running", "session_id": None, "duration_s": 0.0}
                record_run(bot_id, record)
                return record
            self.running.add(key)
            self.pending += 1
            thread = threading.Thread(target=self._run, args=(bot_id, name, now), name=f"freehand-schedule-{name}",
                                      daemon=True)
            self.threads.append(thread)
            thread.start()
            return {"status": "started", "task": name, "time": now}

    def _run(self, bot_id: str, name: str, started: float, *, text: str | None = None,
             session_id: str | None = None, key: tuple[str, str] | None = None) -> None:
        key = key or (bot_id, name)
        status, error = "ok", ""
        try:
            if text is None:
                sched = get_schedule(bot_id, name)
                if sched.get("command"):
                    command = sched["command"]
                    body = bots.read_command(bot_id, command)
                    if body is None:
                        status, error = "failed", f"command file {command!r} was not found"
                    else:
                        text = body
                else:
                    text = str(sched.get("prompt") or "")
                if status == "ok" and not text:
                    status, error = "failed", "schedule has no prompt or command text"
            if status == "ok" and not text:
                status, error = "failed", "prompt is empty"
            if status == "ok":
                work = bots.workspace(bots.get_bot(bot_id))
                if not session_id:
                    d = session.create(work, interactive=True, web=True, bot=bot_id)
                    session_id = d.name
                    session.set_title(d, f"⏰ {name} · {_shanghai(started).strftime('%Y-%m-%d')}")
                try:
                    result = self.runner(bot_id, session_id, text or "")
                except Exception as exc:  # noqa: BLE001
                    status, error = "failed", f"{exc.__class__.__name__}: {exc}"[:500]
                else:
                    if isinstance(result, tuple) and len(result) == 2:
                        status, error = str(result[0]), str(result[1] or "")
                    elif isinstance(result, str):
                        status, error = result, ""
                    else:
                        status, error = "ok", ""
                    if status not in ("ok", "failed", "timeout", "skipped"):
                        status, error = "failed", f"unexpected runner status {status!r}"
        except Exception as exc:  # noqa: BLE001
            status, error = "failed", f"{exc.__class__.__name__}: {exc}"[:500]
        finally:
            record = {"time": started, "task": name, "status": status, "error": error[:1000],
                      "session_id": session_id, "duration_s": max(0.0, float(self.clock()) - started)}
            try:
                record_run(bot_id, record)
            except OSError:
                pass
            with self.cond:
                self.running.discard(key)
                self.pending = max(0, self.pending - 1)
                self.cond.notify_all()

    def start(self) -> None:
        if self._loop is not None:
            return
        def loop() -> None:
            while not self.closed:
                try:
                    self.step()
                except Exception:  # noqa: BLE001 - a broken schedule file must not stop the scheduler
                    pass
                self._stop_event.wait(self.tick_s)
        self._loop = threading.Thread(target=loop, name="freehand-scheduler", daemon=True)
        self._loop.start()

    def stop(self) -> None:
        self.closed = True
        self._stop_event.set()
        if self._loop is not None:
            self._loop.join(1.0)

    def wait_idle(self, timeout: float = 10.0) -> bool:
        end = time.time() + timeout
        with self.cond:
            while self.pending > 0:
                left = end - time.time()
                if left <= 0:
                    return False
                self.cond.wait(min(0.2, left))
            return True
