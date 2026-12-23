"""Deep module for the Bots / A2A / Schedules HTTP and orchestration surface.

Mirrors ``workbench.Workbench``: ``server.Hub`` and ``server.Handler`` delegate
all ``/api/bots/*`` and ``/api/a2a/*`` routes, bot overview assembly, and
scheduled/A2A turn orchestration here so ``server.py`` stays focused on HTTP
transport and session lifecycle.
"""
from __future__ import annotations

import base64
import binascii
import os
from typing import Any

from freehand import a2a, bots, mcp, schedules, session
from freehand.runtime.agent import image_mime


def decode_base64_image(
    raw: Any,
    *,
    max_bytes: int,
    allow_data_url: bool = False,
    require_mime: bool = False,
    empty_msg: str = "Image data must be base64-encoded.",
    invalid_msg: str = "Image data is not valid base64.",
    too_large_msg: str = "Image is too large.",
    bad_mime_msg: str = "Image must be a PNG, JPEG, WEBP or GIF image.",
) -> bytes:
    """Decode and validate a base64-encoded image payload; raises ``ApiError`` on invalid input."""
    from freehand.server import ApiError

    if not isinstance(raw, str) or not raw.strip():
        raise ApiError(400, empty_msg)
    text = raw
    if allow_data_url and text.startswith("data:"):
        header, sep, rest = text.partition(",")
        if not sep or ";base64" not in header:
            raise ApiError(400, "Avatar data URL must be base64-encoded.")
        text = rest
    try:
        blob = base64.b64decode("".join(text.split()), validate=True)
    except (binascii.Error, ValueError):
        raise ApiError(400, invalid_msg) from None
    if len(blob) > max_bytes:
        raise ApiError(413, too_large_msg)
    if require_mime and not image_mime(blob):
        raise ApiError(400, bad_mime_msg)
    return blob


def avatar_payload(data: dict[str, Any]) -> bytes:
    return decode_base64_image(
        data.get("data"),
        max_bytes=bots.AVATAR_MAX_BYTES,
        allow_data_url=True,
        require_mime=True,
        empty_msg="Avatar data must be base64-encoded.",
        invalid_msg="Avatar data is not valid base64.",
        too_large_msg="Avatar is too large (max 2 MB).",
        bad_mime_msg="Avatar must be a PNG, JPEG, WEBP or GIF image.",
    )


class BotAPI:
    """Owns bot/A2A/scheduler lifecycle, view assembly, and ``/api/bots`` + ``/api/a2a`` routing."""

    def __init__(self, hub: Any) -> None:
        self.hub = hub
        bots.ensure_default()
        cfg = self.settings()
        self.a2a = a2a.A2AService(
            runner=self.run_bot_turn,
            max_hops=cfg["max_hops"],
            rate_limit=cfg["rate_limit"],
            queue_limit=cfg["queue_limit"],
            concurrency=cfg["concurrency"],
            call_timeout=cfg["call_timeout"],
            call_timeout_max=cfg["call_timeout_max"],
        )
        self.scheduler = schedules.Scheduler(runner=self.run_schedule)
        self.scheduler.start()

    @staticmethod
    def settings() -> dict[str, Any]:
        try:
            raw = session.load_settings().get("bots")
        except Exception:  # noqa: BLE001
            raw = None
        raw = raw if isinstance(raw, dict) else {}

        def num(key: str, env: str, default: float, cast: Any = int) -> Any:
            value = os.environ.get(env)
            if value is None:
                value = raw.get(key)
            try:
                return cast(value) if value is not None else default
            except (TypeError, ValueError):
                return default

        return {
            "max_hops": num("max_hops", "FREEHAND_A2A_MAX_HOPS", 8),
            "rate_limit": num("rate_limit", "FREEHAND_A2A_RATE_LIMIT", 10),
            "queue_limit": num("queue_limit", "FREEHAND_A2A_QUEUE_LIMIT", 50),
            "concurrency": num("concurrency", "FREEHAND_A2A_CONCURRENCY", 2),
            "call_timeout": num("call_timeout_s", "FREEHAND_A2A_CALL_TIMEOUT_S", 120.0, float),
            "call_timeout_max": num("call_timeout_max_s", "FREEHAND_A2A_CALL_TIMEOUT_MAX_S", 600.0, float),
            "schedule_timeout_s": num("schedule_timeout_s", "FREEHAND_SCHEDULE_TIMEOUT_S", 600.0, float),
        }

    def close(self) -> None:
        try:
            self.scheduler.stop()
        except Exception:  # noqa: BLE001
            pass
        try:
            self.a2a.close()
        except Exception:  # noqa: BLE001
            pass

    # ---- bot auto-runs ------------------------------------------------------------------------------------------ #
    def _run_controller(self, session_id: str, text: str, timeout: float | None = None) -> tuple[str, str, str]:
        """Run one turn in an existing session for a bot auto-run; returns (status, error, reply)."""
        from freehand.server import history

        c = self.hub.controller(session_id)
        self.hub.wire_controller(c)
        if c.busy:
            raise RuntimeError("the session is busy with another turn")
        before = c.last_turn
        c.send(text)
        if c.worker is not None:
            c.worker.join(timeout)
            if c.worker.is_alive():
                c.interrupt()
                c.worker.join(5)
                return "timeout", f"run timed out after {timeout:g}s", ""
        # turn_end is only an emitted event, never a journal record; Controller records the finished turn here.
        last = c.last_turn
        if last is None or last is before:
            return "failed", "error", ""
        status = str(last.get("status") or "error")
        if status not in ("replied", "done"):
            return "failed", status, ""
        hist = history(c.dir)
        replies = [h.get("text") or "" for h in hist if h.get("type") == "assistant" and h.get("text")]
        return "ok", "", replies[-1] if replies else ""

    def run_bot_turn(self, bot_id: str, session_id: str, text: str) -> str:
        status, error, reply = self._run_controller(session_id, text)
        if status != "ok":
            raise RuntimeError(error or status)
        return reply

    def run_schedule(self, bot_id: str, session_id: str, prompt: str) -> tuple[str, str]:
        status, error, _ = self._run_controller(session_id, prompt, timeout=self.settings()["schedule_timeout_s"])
        return ("ok", "") if status == "ok" else (status, error)

    # ---- read/write views --------------------------------------------------------------------------------------- #
    def avatar_url(self, bot_id: str) -> str | None:
        info = bots.avatar_info(bot_id)
        if info is None:
            return None
        ticket = self.hub.issue_ticket(f"/api/bots/{bot_id}/avatar")
        return f"/api/bots/{bot_id}/avatar?ticket={ticket}&v={info['version']}"

    def summary(self, b: dict[str, Any]) -> dict[str, Any]:
        avatar_url = (
            b["avatar_url"]
            if "avatar_url" in b
            else (self.avatar_url(b["id"]) if b.get("has_avatar") else None)
        )
        return {
            "id": b["id"],
            "name": b.get("name") or b["id"],
            "description": b.get("description") or "",
            "enabled": b.get("enabled", True),
            "model": b.get("model"),
            "provider": b.get("provider"),
            "unread": self.a2a.unread_count(b["id"]),
            "skills": bots.skills(b["id"]),
            "primary_session_id": b.get("primary_session_id"),
            "has_avatar": avatar_url is not None,
            "avatar_url": avatar_url,
        }

    def detail(self, bot_id: str) -> dict[str, Any]:
        b = bots.get_bot(bot_id)
        avatar_url = self.avatar_url(bot_id) if b.get("has_avatar") else None
        b = {**b, "has_avatar": avatar_url is not None, "avatar_url": avatar_url}
        settings = session.load_settings()
        try:
            workspace = str(bots.workspace(b))
        except bots.BotError as exc:
            workspace = str(b.get("workspace") or "")
            workspace_error = str(exc)
        else:
            workspace_error = ""
        global_mcp = [
            {"name": n, "target": mcp.describe(spec), "kind": "url" if spec.get("url") else "command"}
            for n, spec in mcp.servers(settings).items()
        ]
        return {
            "bot": b,
            "summary": self.summary(b),
            "workspace": workspace,
            "workspace_error": workspace_error,
            "soul": bots.soul_text(bot_id),
            "memory": bots.memory_files(bot_id),
            "skills": bots.skill_details(bot_id),
            "commands": bots.commands(bot_id),
            "mcp_servers": global_mcp,
            "mcp_whitelist": list(b.get("mcp_servers") or []) if isinstance(b.get("mcp_servers"), list) else [],
            "schedules": schedules.list_schedules(bot_id),
            "runs": schedules.runs(bot_id, limit=100),
            "unread": self.a2a.unread_count(bot_id),
        }

    def create(self, data: dict[str, Any]) -> dict[str, Any]:
        from freehand.server import ApiError

        bot_id = str(data.get("id") or "").strip()
        if not bots.valid_id(bot_id):
            raise ApiError(400, "Invalid bot id: use lowercase letters, digits and hyphens, up to 32 characters.")
        if (bots.bot_dir(bot_id) / "bot.json").is_file():
            raise ApiError(409, f"A bot called {bot_id!r} already exists.")
        mcp_servers = data.get("mcp_servers")
        if mcp_servers is not None and not isinstance(mcp_servers, list):
            raise ApiError(400, "mcp_servers must be a list of server names.")
        try:
            b = bots.create_bot(
                bot_id,
                name=data.get("name"),
                description=data.get("description"),
                model=data.get("model"),
                provider=data.get("provider"),
                workspace=data.get("workspace"),
                soul=data.get("soul"),
                mcp_servers=mcp_servers,
            )
        except bots.BotError as exc:
            if "already exists" in str(exc):
                raise ApiError(409, str(exc)) from None
            raise ApiError(400, str(exc)) from None
        return {"bot": self.summary(b), "detail": self.detail(b["id"])}

    def overview_rows(self, found: list[dict[str, Any]]) -> list[dict[str, Any]]:
        all_bots = bots.list_bots()
        ensured_primary: dict[str, str] = {}
        created_any = False
        for b in all_bots:
            prev_pid = b.get("primary_session_id")
            try:
                pid = self.hub.ensure_primary_session(b["id"])
            except Exception:  # noqa: BLE001
                pid = prev_pid or ""
            if pid:
                ensured_primary[b["id"]] = pid
                if pid != prev_pid:
                    created_any = True
        if created_any:
            found = self.hub.listed_sessions()
        rows: list[dict[str, Any]] = []
        for b in all_bots:
            pid = ensured_primary.get(b["id"]) or b.get("primary_session_id")
            mine = [s for s in found if (s.get("bot") or "default") == b["id"] and s.get("interactive")]
            primary_row = None
            live = []
            for s in mine:
                if s.get("archived"):
                    continue
                r = self.hub.row(s)
                if pid and r["id"] == pid:
                    primary_row = r
                else:
                    live.append(r)
            if primary_row is None and pid:
                pd = session.sessions_dir() / str(pid)
                if pd.is_dir() and (pd / "session.json").is_file():
                    try:
                        primary_row = self.hub.row(session.info(pd))
                    except Exception:  # noqa: BLE001
                        primary_row = None
            live.sort(key=lambda r: not r["pinned"])
            try:
                ws = str(bots.workspace(b))
            except Exception:  # noqa: BLE001
                ws = str(b.get("workspace") or "")
            avatar_url = self.avatar_url(b["id"]) if b.get("has_avatar") else None
            rows.append({
                "id": b["id"],
                "name": b.get("name") or b["id"],
                "description": b.get("description") or "",
                "enabled": b.get("enabled", True),
                "workspace": ws,
                "unread": self.a2a.unread_count(b["id"]),
                "primary_session_id": pid,
                "primary_session": primary_row,
                "sessions": live,
                "count": len(live),
                "has_avatar": avatar_url is not None,
                "avatar_url": avatar_url,
                "schedules": len(schedules.list_schedules(b["id"])),
            })
        return rows

    # ---- HTTP dispatch ------------------------------------------------------------------------------------------ #
    def _inbox_payload(self, bot_id: str, query: dict[str, str]) -> dict[str, Any]:
        bots.get_bot(bot_id)
        unread_only = query.get("unread_only") in ("1", "true", "yes")
        return {
            "messages": self.a2a.inbox(bot_id, unread_only=unread_only),
            "unread": self.a2a.unread_count(bot_id),
        }

    def _threads_payload(self, bot_id: str) -> dict[str, Any]:
        bots.get_bot(bot_id)
        return {"threads": self.a2a.threads(bot_id)}

    def get(self, parts: list[str], query: dict[str, str]) -> tuple[str, Any] | None:
        """Handle GET ``/api/bots/*`` and ``/api/a2a/*`` routes; returns ``("json", body)``, ``("bytes", (data, mime))``, or ``None``."""
        from freehand.server import ApiError

        if parts == ["api", "bots"]:
            return ("json", {"bots": [self.summary(b) for b in bots.list_bots()]})
        if len(parts) >= 3 and parts[:2] == ["api", "bots"]:
            bot_id = parts[2]
            if len(parts) == 3:
                return ("json", self.detail(bot_id))
            if len(parts) == 4:
                sub = parts[3]
                if sub == "avatar":
                    bots.get_bot(bot_id)
                    info = bots.avatar_info(bot_id)
                    if info is None:
                        raise ApiError(404, "This bot has no avatar.")
                    return ("bytes", (info["data"], info["mime"]))
                if sub == "primary-session":
                    return ("json", {"session_id": self.hub.ensure_primary_session(bot_id)})
                if sub == "dispatched-sessions":
                    return ("json", {"sessions": self.hub.list_dispatched_sessions(bot_id, parent_session_id=query.get("parent_session_id"))})
                if sub == "schedules":
                    bots.get_bot(bot_id)
                    return ("json", {"schedules": schedules.list_schedules(bot_id), "runs": schedules.runs(bot_id, limit=200)})
                if sub == "inbox":
                    return ("json", self._inbox_payload(bot_id, query))
                if sub == "threads":
                    return ("json", self._threads_payload(bot_id))
                if sub == "memory":
                    bots.get_bot(bot_id)
                    return ("json", {"files": bots.memory_files(bot_id)})
            if len(parts) == 5:
                if parts[3] == "threads":
                    bots.get_bot(bot_id)
                    return ("json", self.a2a.read_thread(bot_id, parts[4]))
                if parts[3] == "memory" and parts[4] == "search":
                    return ("json", {"hits": bots.memory_search(bot_id, query.get("q", ""))})
        if parts == ["api", "a2a", "inbox"]:
            return ("json", self._inbox_payload(str(query.get("bot") or ""), query))
        if parts == ["api", "a2a", "threads"]:
            return ("json", self._threads_payload(str(query.get("bot") or "")))
        return None

    def post(self, parts: list[str], data: dict[str, Any]) -> dict[str, Any] | None:
        """Handle POST ``/api/bots/*`` and ``/api/a2a/*`` routes; returns JSON dict or ``None`` if unmatched."""
        if parts == ["api", "bots"]:
            return self.create(data)
        if parts == ["api", "bots", "reorder"]:
            ids = data.get("ids")
            ordered = bots.reorder_bots(ids if isinstance(ids, list) else [])
            return {"bots": [self.summary(b) for b in ordered]}
        if len(parts) == 3 and parts[:2] == ["api", "bots"]:
            fields = {
                k: data[k]
                for k in ("name", "description", "model", "provider", "workspace", "enabled", "mcp_servers")
                if k in data
            }
            b = bots.update_bot(parts[2], fields)
            return {"bot": self.summary(b), "detail": self.detail(b["id"])}
        if len(parts) == 5 and parts[:2] == ["api", "bots"] and parts[3] == "primary-session" and parts[4] == "reset":
            return {"session_id": self.hub.reset_primary_session(parts[2])}
        if len(parts) == 4 and parts[:2] == ["api", "bots"]:
            bot_id, action = parts[2], parts[3]
            if action == "delete":
                bots.delete_bot(bot_id)
                return {"ok": True}
            if action == "avatar":
                bots.get_bot(bot_id)
                if data.get("remove"):
                    bots.remove_avatar(bot_id)
                else:
                    bots.save_avatar(bot_id, avatar_payload(data))
                return self.detail(bot_id)
            if action == "soul":
                bots.get_bot(bot_id)
                bots.write_soul(bot_id, str(data.get("content") or ""))
                return {"ok": True, "soul": bots.soul_text(bot_id)}
            if action == "memory":
                if data.get("delete"):
                    return {"ok": True, "memory": bots.memory_delete(bot_id, str(data.get("file") or ""))}
                result = bots.memory_write(
                    bot_id,
                    str(data.get("file") or "MEMORY.md"),
                    str(data.get("content") or ""),
                    str(data.get("mode") or "replace"),
                )
                return {**result, "memory": bots.memory_files(bot_id)}
            if action == "schedules":
                sched = schedules.add_schedule(
                    bot_id,
                    str(data.get("name") or ""),
                    cron=data.get("cron"),
                    at=data.get("at"),
                    prompt=data.get("prompt"),
                    command=data.get("command"),
                    enabled=bool(data.get("enabled", True)),
                )
                return {"schedule": sched, "schedules": schedules.list_schedules(bot_id)}
        if len(parts) == 6 and parts[:2] == ["api", "bots"] and parts[3] == "schedules":
            bot_id, name, action = parts[2], parts[4], parts[5]
            bots.get_bot(bot_id)
            if action == "delete":
                schedules.remove_schedule(bot_id, name)
                return {"ok": True, "schedules": schedules.list_schedules(bot_id)}
            if action == "toggle":
                sched = schedules.toggle_schedule(bot_id, name, bool(data.get("enabled")))
                return {"schedule": sched, "schedules": schedules.list_schedules(bot_id)}
            if action == "run":
                return self.scheduler.run_now(bot_id, name)
        if parts == ["api", "a2a", "send"]:
            msg = self.a2a.send_message(
                str(data.get("from") or ""),
                str(data.get("to") or ""),
                type=str(data.get("type") or "ask"),
                subject=str(data.get("subject") or ""),
                body=str(data.get("body") or ""),
                thread_id=data.get("thread_id") or None,
            )
            return {"message": msg, "message_id": msg["id"], "thread_id": msg["thread_id"]}
        if parts == ["api", "a2a", "reply"]:
            msg = self.a2a.reply(
                str(data.get("from") or ""),
                str(data.get("message_id") or ""),
                str(data.get("body") or ""),
            )
            return {"message": msg, "message_id": msg["id"], "thread_id": msg["thread_id"]}
        if parts == ["api", "a2a", "call"]:
            return self.a2a.call_bot(
                str(data.get("from") or ""),
                str(data.get("to") or ""),
                str(data.get("task") or ""),
                timeout_s=data.get("timeout_s"),
            )
        if parts == ["api", "a2a", "read-thread"]:
            return self.a2a.read_thread(str(data.get("bot") or ""), str(data.get("thread_id") or ""))
        return None
