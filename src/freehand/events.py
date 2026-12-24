"""Event-triggered entry points (webhook): POST /api/events/<source>.

Each source is a file ``$FREEHAND_HOME/events/<source>.json`` (folder 0700, files 0600). A request is
authenticated with that source's token and triggers either a bot schedule (``run_now``) or a new bot
session through the scheduler's shared runner path. Rate limits and idempotency are kept on disk so they
survive restarts; every request is appended to ``events/audit.jsonl`` without tokens or request bodies.
"""
from __future__ import annotations

import hmac
import json
import os
import re
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from freehand import bots, schedules
from freehand.runtime import auth

SOURCE_NAME = re.compile(r"^[a-z0-9_-]{1,32}$")
MAX_BODY = 64 * 1024
DEFAULT_IDEMPOTENCY_TTL_S = 86400.0
DEFAULT_RATE_LIMIT_PER_MIN = 30
RATE_WINDOW_S = 60.0
PAYLOAD_MAX_CHARS = 8000

_STATE_LOCK = threading.RLock()


class EventError(ValueError):
    def __init__(self, status: int, message: str, code: str = "error") -> None:
        super().__init__(message)
        self.status = status
        self.message = message
        self.code = code


def events_dir() -> Path:
    return auth.home() / "events"


def _ensure_dir() -> Path:
    folder = events_dir()
    folder.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(folder, 0o700)
    except OSError:
        pass
    return folder


def _warn(message: str) -> None:
    try:
        print(f"[events] {message}", file=sys.stderr, flush=True)
    except Exception:  # noqa: BLE001 - stderr may be closed; never fail a request over a log line
        pass


def _source_path(name: str) -> Path:
    return events_dir() / f"{name}.json"


def state_path() -> Path:
    return events_dir() / "state.json"


def audit_path() -> Path:
    return events_dir() / "audit.jsonl"


def _atomic_write_json(path: Path, data: dict[str, Any]) -> None:
    _ensure_dir()
    payload = (json.dumps(data, indent=1, ensure_ascii=False) + "\n").encode("utf-8")
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass


def write_source(name: str, data: dict[str, Any]) -> Path:
    """Write one source file atomically (0600); the config is validated when a request loads it."""
    if not isinstance(name, str) or not SOURCE_NAME.fullmatch(name):
        raise EventError(400, "Event source names are lowercase letters, digits, '_' and '-', up to 32 characters.",
                         "invalid_source")
    if not isinstance(data, dict):
        raise EventError(400, "Event source config must be a JSON object.", "config")
    path = _source_path(name)
    _atomic_write_json(path, data)
    return path


def _read_json(path: Path) -> Any:
    # A config may be edited in place; retry once so a concurrent partial write is not mistaken for bad JSON.
    for attempt in range(2):
        try:
            text = path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise EventError(500, f"{path.name} cannot be read ({exc.__class__.__name__}).", "config") from None
        try:
            return json.loads(text)
        except ValueError:
            if attempt == 0:
                time.sleep(0.05)
    raise EventError(500, f"{path.name} is not valid JSON.", "config")


def load_source(name: str) -> dict[str, Any]:
    if not isinstance(name, str) or not SOURCE_NAME.fullmatch(name):
        raise EventError(400, "Event source names are lowercase letters, digits, '_' and '-', up to 32 characters.",
                         "invalid_source")
    path = _source_path(name)
    if not path.is_file():
        raise EventError(404, f"No event source is called {name!r}.", "not_found")
    data = _read_json(path)
    if not isinstance(data, dict):
        raise EventError(500, f"Event source {name!r} config must be a JSON object.", "config")
    return data


def normalize_source(name: str, raw: dict[str, Any]) -> dict[str, Any]:
    def fail(message: str) -> None:
        raise EventError(400, f"Event source {name!r}: {message}", "config")

    enabled = raw.get("enabled", True)
    if not isinstance(enabled, bool):
        fail("enabled must be true or false.")

    token_env = raw.get("token_env")
    if token_env is not None:
        if not isinstance(token_env, str) or not token_env.strip():
            fail("token_env must be a non-empty environment variable name.")
        token_env = token_env.strip()
    token = raw.get("token")
    if token is not None:
        if not isinstance(token, str) or not token.strip():
            fail("token must be a non-empty string.")
        token = token.strip()

    action = raw.get("action")
    if action not in ("schedule", "session"):
        fail('action must be "schedule" or "session".')
    bot = raw.get("bot")
    if not isinstance(bot, str) or not bot.strip():
        fail("bot is required.")
    bot = bot.strip()
    if not bots.valid_id(bot):
        fail(f"invalid bot id {bot!r}.")
    try:
        bots.get_bot(bot)
    except bots.BotError as exc:
        fail(str(exc))

    out: dict[str, Any] = {"name": name, "enabled": True, "action": action, "bot": bot,
                           "token_env": token_env, "token": token}
    if action == "schedule":
        schedule = raw.get("schedule")
        if not isinstance(schedule, str) or not schedules.NAME.fullmatch(schedule.strip()):
            fail("schedule is required and must be letters, digits, `.`, `_` and `-`, up to 64 characters.")
        schedule = schedule.strip()
        try:
            schedules.get_schedule(bot, schedule)
        except schedules.ScheduleError as exc:
            fail(str(exc))
        out["schedule"] = schedule
    else:
        prompt, command = raw.get("prompt"), raw.get("command")
        if bool(prompt) == bool(command):
            fail("Give either prompt or command.")
        if prompt is not None:
            if not isinstance(prompt, str) or not prompt.strip():
                fail("prompt must be a non-empty string.")
            out["prompt"] = prompt
        if command is not None:
            if not isinstance(command, str) or not schedules.NAME.fullmatch(command.strip()):
                fail("command must name a file in commands/ (letters, digits, `.`, `_`, `-`).")
            out["command"] = command.strip()
        allow = raw.get("allow_payload", False)
        if not isinstance(allow, bool):
            fail("allow_payload must be true or false.")
        include = raw.get("include_payload")
        if include is not None and not isinstance(include, bool):
            fail("include_payload must be true or false.")
        out["allow_payload"] = include if include is not None else allow

    ttl = raw.get("idempotency_ttl_s", DEFAULT_IDEMPOTENCY_TTL_S)
    if isinstance(ttl, bool) or not isinstance(ttl, (int, float)) or ttl < 0:
        fail("idempotency_ttl_s must be a non-negative number.")
    rate = raw.get("rate_limit_per_min", DEFAULT_RATE_LIMIT_PER_MIN)
    if isinstance(rate, bool) or not isinstance(rate, int) or rate < 1:
        fail("rate_limit_per_min must be a positive integer.")
    out["idempotency_ttl_s"] = float(ttl)
    out["rate_limit_per_min"] = int(rate)
    return out


def _expected_token(cfg: dict[str, Any]) -> str:
    if cfg.get("token_env"):
        value = os.environ.get(cfg["token_env"], "").strip()
        if not value:
            raise EventError(500, f"Event source {cfg['name']!r}: environment variable {cfg['token_env']} is not set.",
                             "config")
        return value
    if cfg.get("token"):
        return cfg["token"]
    value = os.environ.get("FREEHAND_EVENT_TOKEN", "").strip()
    if not value:
        raise EventError(500, f"Event source {cfg['name']!r} has no token configured.", "config")
    return value


def _header(headers: Any, name: str) -> str | None:
    value = headers.get(name)
    if value is None:
        for key in headers:
            if str(key).lower() == name.lower():
                value = headers[key]
                break
    return None if value is None else str(value).strip()


def _provided_token(headers: Any) -> str:
    auth_value = _header(headers, "Authorization") or ""
    if auth_value.startswith("Bearer "):
        bearer = auth_value[7:].strip()
        if bearer:
            return bearer
    return _header(headers, "X-Event-Token") or ""


def _empty_state() -> dict[str, Any]:
    return {"version": 1, "events": {}, "rate": {}}


def _load_state() -> dict[str, Any]:
    path = state_path()
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return _empty_state()
    except OSError as exc:
        _warn(f"state.json cannot be read ({exc.__class__.__name__}); treating state as empty.")
        return _empty_state()
    try:
        data = json.loads(text)
    except ValueError:
        _warn("state.json is not valid JSON; treating state as empty.")
        return _empty_state()
    if not isinstance(data, dict):
        _warn("state.json is not a JSON object; treating state as empty.")
        return _empty_state()
    raw_events, raw_rate = data.get("events"), data.get("rate")
    if not isinstance(raw_events, dict) or not isinstance(raw_rate, dict):
        _warn("state.json has an unexpected shape; treating state as empty.")
        return _empty_state()
    events: dict[str, Any] = {}
    for key, entry in raw_events.items():
        if isinstance(key, str) and isinstance(entry, dict) and isinstance(entry.get("ts"), (int, float)) \
                and not isinstance(entry.get("ts"), bool):
            events[key] = entry
    rate: dict[str, list[float]] = {}
    for key, stamps in raw_rate.items():
        if isinstance(key, str) and isinstance(stamps, list):
            rate[key] = [float(stamp) for stamp in stamps
                         if isinstance(stamp, (int, float)) and not isinstance(stamp, bool)]
    return {"version": 1, "events": events, "rate": rate}


def _save_state(state: dict[str, Any]) -> None:
    try:
        _atomic_write_json(state_path(), state)
    except OSError as exc:
        _warn(f"state.json could not be written ({exc.__class__.__name__}); continuing.")


def _ttl_for(source: str) -> float:
    try:
        path = _source_path(source)
        if path.is_file():
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                ttl = data.get("idempotency_ttl_s", DEFAULT_IDEMPOTENCY_TTL_S)
                if not isinstance(ttl, bool) and isinstance(ttl, (int, float)) and ttl >= 0:
                    return float(ttl)
    except Exception:  # noqa: BLE001 - cleanup falls back to the default TTL
        pass
    return DEFAULT_IDEMPOTENCY_TTL_S


def _prune(state: dict[str, Any], now: float) -> None:
    events = state["events"]
    for key in list(events):
        entry = events[key]
        source = key.split(":", 1)[0]
        ttl = _ttl_for(source)
        if ttl <= 0 or now - float(entry.get("ts") or 0.0) >= ttl:
            events.pop(key, None)
    rate = state["rate"]
    for source in list(rate):
        kept = [stamp for stamp in rate[source] if stamp > now - RATE_WINDOW_S]
        if kept:
            rate[source] = kept
        else:
            rate.pop(source, None)


def _audit(source: Any, event_id: Any, status: int, action: Any, error: Any, *, duplicate: bool = False) -> None:
    record: dict[str, Any] = {
        "ts": time.time(),
        "source": str(source if source is not None else "")[:64],
        "event_id": None if event_id is None else str(event_id)[:200],
        "status": int(status),
        "action": str(action or "")[:16],
        "error": str(error or "")[:200],
    }
    if duplicate:
        record["duplicate"] = True
    try:
        folder = _ensure_dir()
        path = folder / "audit.jsonl"
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False) + "\n")
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except OSError as exc:
        _warn(f"audit.jsonl could not be appended ({exc.__class__.__name__}); request continues.")


class EventService:
    def __init__(self, hub: Any, clock: Callable[[], float] | None = None) -> None:
        self.hub = hub
        self.clock = clock or time.time

    def handle(self, source: str, headers: Any,
               read_body: Callable[[], dict[str, Any]]) -> tuple[int, dict[str, Any]]:
        event_id: str | None = _header(headers, "X-Event-Id") or None
        action = ""
        try:
            raw = load_source(source)
            enabled = raw.get("enabled", True)
            if not isinstance(enabled, bool):
                raise EventError(400, f"Event source {source!r}: enabled must be true or false.", "config")
            if not enabled:
                raise EventError(403, f"Event source {source!r} is disabled.", "disabled")
            cfg = normalize_source(source, raw)
            action = cfg["action"]
            expected = _expected_token(cfg)
            provided = _provided_token(headers)
            if not provided:
                raise EventError(401, "Event token is required.", "unauthorized")
            if not hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8")):
                raise EventError(401, "Invalid event token.", "unauthorized")
            data = read_body()
            if not isinstance(data, dict):
                raise EventError(400, "The request body must be a JSON object.", "bad_request")
            if event_id is None:
                body_event_id = data.get("event_id")
                if body_event_id is not None and not isinstance(body_event_id, (dict, list)):
                    event_id = str(body_event_id).strip() or None
            if event_id is not None:
                event_id = str(event_id).strip()[:201]
                if not event_id:
                    event_id = None
                elif len(event_id) > 200:
                    raise EventError(400, "event_id is too long (max 200 characters).", "bad_request")
            now = float(self.clock())
            with _STATE_LOCK:
                state = _load_state()
                _prune(state, now)
                window = state["rate"].setdefault(source, [])
                window[:] = [stamp for stamp in window if stamp > now - RATE_WINDOW_S]
                if len(window) >= cfg["rate_limit_per_min"]:
                    _save_state(state)
                    raise EventError(429, "Rate limit exceeded for this event source.", "rate_limited")
                window.append(now)
                key = f"{source}:{event_id}" if event_id else None
                entry = state["events"].get(key) if key else None
                if entry is not None:
                    _save_state(state)
                    payload: dict[str, Any] = {
                        "ok": True, "event_id": event_id, "source": source, "action": action,
                        "bot": cfg["bot"], "duplicate": True, "handled_at": entry.get("ts"),
                    }
                    if action == "schedule":
                        payload["schedule"] = cfg["schedule"]
                    else:
                        payload["session_id"] = entry.get("session_id")
                    if entry.get("summary"):
                        payload["summary"] = entry["summary"]
                    _audit(source, event_id, 200, action, "", duplicate=True)
                    return 200, payload
                try:
                    result = self._execute(cfg, data, now)
                except EventError:
                    _save_state(state)                 # the attempt still counts toward the rate limit
                    raise
                except Exception as exc:  # noqa: BLE001
                    _save_state(state)
                    _warn(f"event trigger failed unexpectedly ({exc.__class__.__name__}).")
                    raise EventError(500, "The event could not be processed.", "error") from None
                if key:
                    state["events"][key] = {
                        "ts": now, "action": action, "bot": cfg["bot"],
                        "summary": result.get("summary") or "", "session_id": result.get("session_id"),
                    }
                _save_state(state)
            payload = {"ok": True, "event_id": event_id, "source": source, "action": action,
                       "bot": cfg["bot"], "duplicate": False, **result["payload"]}
            _audit(source, event_id, 200, action, "", duplicate=False)
            return 200, payload
        except EventError as exc:
            _audit(source, event_id, exc.status, action, exc.message)
            return exc.status, {"error": exc.message, "code": exc.code}
        except Exception as exc:  # noqa: BLE001
            _warn(f"event request failed unexpectedly ({exc.__class__.__name__}).")
            _audit(source, event_id, 500, action, exc.__class__.__name__)
            return 500, {"error": "The event could not be processed.", "code": "error"}

    def _execute(self, cfg: dict[str, Any], data: dict[str, Any], now: float) -> dict[str, Any]:
        if cfg["action"] == "schedule":
            return self._execute_schedule(cfg)
        return self._execute_session(cfg, data, now)

    def _execute_schedule(self, cfg: dict[str, Any]) -> dict[str, Any]:
        bot, schedule = cfg["bot"], cfg["schedule"]
        try:
            bots.get_bot(bot)
            schedules.get_schedule(bot, schedule)
            run = self.hub.scheduler.run_now(bot, schedule)
        except (bots.BotError, schedules.ScheduleError) as exc:
            raise EventError(400, f"Event source {cfg['name']!r}: {exc}", "config") from None
        except Exception as exc:  # noqa: BLE001
            _warn(f"schedule trigger failed ({exc.__class__.__name__}).")
            raise EventError(500, "The schedule could not be started.", "error") from None
        status = run.get("status") if isinstance(run, dict) else "started"
        return {"summary": f"schedule {schedule}: {status}", "payload": {"schedule": schedule, "run": run}}

    def _execute_session(self, cfg: dict[str, Any], data: dict[str, Any], now: float) -> dict[str, Any]:
        bot = cfg["bot"]
        try:
            bots.get_bot(bot)
        except bots.BotError as exc:
            raise EventError(400, f"Event source {cfg['name']!r}: {exc}", "config") from None
        if cfg.get("command"):
            command = cfg["command"]
            body = bots.read_command(bot, command)
            if body is None:
                raise EventError(400, f"Event source {cfg['name']!r}: command file {command!r} was not found.",
                                 "config")
            text = body
        else:
            text = str(cfg.get("prompt") or "")
        if not text:
            raise EventError(400, f"Event source {cfg['name']!r}: prompt is empty.", "config")
        if cfg.get("allow_payload"):
            payload = data.get("payload") if "payload" in data else {
                key: value for key, value in data.items() if key != "event_id"}
            if payload not in (None, {}, "", []):
                try:
                    encoded = json.dumps(payload, ensure_ascii=False)
                except (TypeError, ValueError):
                    encoded = str(payload)
                if len(encoded) > PAYLOAD_MAX_CHARS:
                    encoded = encoded[:PAYLOAD_MAX_CHARS] + "…[truncated]"
                text = f"{text.rstrip()}\n\n[Event payload]\n{encoded}"
        title = f"⚡ {cfg['name']} · {schedules._shanghai(now).strftime('%Y-%m-%d %H:%M')}"
        try:
            run = self.hub.scheduler.run_prompt(bot, text, title=title, task=f"event:{cfg['name']}")
        except (bots.BotError, schedules.ScheduleError) as exc:
            raise EventError(400, f"Event source {cfg['name']!r}: {exc}", "config") from None
        except Exception as exc:  # noqa: BLE001
            _warn(f"session trigger failed ({exc.__class__.__name__}).")
            raise EventError(500, "The session could not be started.", "error") from None
        session_id = run.get("session_id") if isinstance(run, dict) else None
        return {"summary": f"session {session_id or 'started'}", "session_id": session_id,
                "payload": {"session_id": session_id, "run": run}}
