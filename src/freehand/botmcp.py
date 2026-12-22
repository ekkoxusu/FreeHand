"""The built-in `bots` MCP server: a stdio JSON-RPC server (`freehand mcp _bots`) over the local HTTP API.

Every bot session sees it, always. Identity comes from FREEHAND_BOT_ID; the server URL and token come from
FREEHAND_WEB_URL/FREEHAND_WEB_TOKEN or ~/.freehand/web.json, like the rest of the local API.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys
from typing import Any

from freehand import __version__
from freehand.runtime import pylaunch
from freehand.botclient import BotClientError, get, post, quote

PROTOCOL = "2025-06-18"


class ToolError(Exception):
    """A tool failure returned to the caller as an MCP tool error (isError: true)."""


def spec() -> dict[str, Any]:
    if getattr(sys, "frozen", False):
        return {"command": sys.executable, "args": ["mcp", "_bots"]}
    command = pylaunch.module_command("freehand", "mcp", "_bots")
    return {"command": command[0], "args": command[1:]}


def _identity() -> str:
    bot_id = os.environ.get("FREEHAND_BOT_ID", "").strip()
    if not bot_id:
        raise ToolError("FREEHAND_BOT_ID is not set; the bots tools only work inside a bot session.")
    return bot_id


def _current_session_id() -> str | None:
    sid = os.environ.get("FREEHAND_SESSION_ID", "").strip()
    if sid:
        return sid
    raw_dir = os.environ.get("FREEHAND_SESSION", "").strip()
    if raw_dir:
        return Path(raw_dir).name or None
    return None


def _schema(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    return {"type": "object", "properties": properties, "required": required or [], "additionalProperties": False}


TOOLS: list[dict[str, Any]] = [
    {"name": "list_bots", "description": "List all bots with their id, name, description, skills and status.",
     "inputSchema": _schema({})},
    {"name": "get_bot", "description": "Show one bot's details (name, description, skills, commands, schedules).",
     "inputSchema": _schema({"id": {"type": "string", "description": "Bot id"}}, ["id"])},
    {"name": "send_message",
     "description": "Send an A2A message to another bot. type ask expects a reply; tell does not.",
     "inputSchema": _schema({
         "to": {"type": "string", "description": "Recipient bot id"},
         "type": {"type": "string", "enum": ["ask", "tell"], "default": "ask"},
         "subject": {"type": "string"}, "body": {"type": "string"},
         "thread_id": {"type": "string", "description": "Continue an existing thread"}}, ["to", "body"])},
    {"name": "inbox", "description": "List messages addressed to this bot, oldest first.",
     "inputSchema": _schema({"unread_only": {"type": "boolean", "default": False}})},
    {"name": "read_thread", "description": "Read a thread's messages and mark this bot's messages read.",
     "inputSchema": _schema({"thread_id": {"type": "string"}}, ["thread_id"])},
    {"name": "reply", "description": "Reply to an A2A message addressed to this bot.",
     "inputSchema": _schema({"message_id": {"type": "string"}, "body": {"type": "string"}},
                            ["message_id", "body"])},
    {"name": "call_bot", "description": "Synchronously ask another bot a task and wait for its reply "
     "(default 120s, max 600s). Refused inside the same thread.",
     "inputSchema": _schema({"to": {"type": "string"}, "task": {"type": "string"},
                             "timeout_s": {"type": "number", "default": 120}}, ["to", "task"])},
    {"name": "schedule_list", "description": "List this bot's schedules and recent run history.",
     "inputSchema": _schema({})},
    {"name": "schedule_add", "description": "Create or replace one of this bot's schedules (Asia/Shanghai time). "
     "Give cron (5 fields) or at (ISO time), and prompt or command (a commands/<name>.md file).",
     "inputSchema": _schema({"name": {"type": "string"}, "cron": {"type": "string"}, "at": {"type": "string"},
                             "prompt": {"type": "string"}, "command": {"type": "string"},
                             "enabled": {"type": "boolean", "default": True}}, ["name"])},
    {"name": "schedule_remove", "description": "Delete one of this bot's schedules.",
     "inputSchema": _schema({"name": {"type": "string"}}, ["name"])},
    {"name": "schedule_toggle", "description": "Enable or disable one of this bot's schedules.",
     "inputSchema": _schema({"name": {"type": "string"}, "enabled": {"type": "boolean"}}, ["name", "enabled"])},
    {"name": "schedule_run_now", "description": "Run one of this bot's schedules immediately.",
     "inputSchema": _schema({"name": {"type": "string"}}, ["name"])},
    {"name": "memory_search", "description": "Search this bot's MEMORY.md and memory/*.md files.",
     "inputSchema": _schema({"query": {"type": "string"}}, ["query"])},
    {"name": "memory_write", "description": "Write to this bot's MEMORY.md or memory/<file>.md (mode append or "
     "replace).", "inputSchema": _schema({"file": {"type": "string"}, "content": {"type": "string"},
                                          "mode": {"type": "string", "enum": ["append", "replace"],
                                                   "default": "append"}}, ["file", "content"])},
    {"name": "dispatch_session",
     "description": "Spawn a dedicated FreeHand worker session under this bot's primary session to execute a task "
     "(asynchronous by default; when finished it automatically reports back to the primary session).",
     "inputSchema": _schema({
         "task": {"type": "string", "description": "Clear task prompt for the worker session"},
         "title": {"type": "string", "description": "Short human-readable title shown in the sidebar"},
         "cwd": {"type": "string", "description": "Optional working directory path; defaults to the bot workspace"},
         "worktree": {"type": "object", "description": "Optional git worktree spec {branch, base}"},
         "wait": {"type": "boolean", "default": False,
                  "description": "Wait synchronously for completion instead of returning immediately"},
         "timeout_s": {"type": "number", "description": "Optional timeout in seconds"},
         "notify_parent": {"type": "boolean", "default": True,
                           "description": "Automatically send a summary back to the parent session on completion"}},
         ["task"])},
    {"name": "session_list",
     "description": "List worker sessions dispatched by this bot (with status: running, done, or error).",
     "inputSchema": _schema({"all_parents": {"type": "boolean", "default": False}})},
    {"name": "session_read",
     "description": "Read the status, latest reply, and recent messages of a dispatched worker session.",
     "inputSchema": _schema({"session_id": {"type": "string"}, "limit": {"type": "integer", "default": 12}},
                            ["session_id"])},
    {"name": "session_send",
     "description": "Send a follow-up instruction to an existing worker session.",
     "inputSchema": _schema({"session_id": {"type": "string"}, "text": {"type": "string"},
                             "mode": {"type": "string", "enum": ["queue", "steer"], "default": "queue"}},
                            ["session_id", "text"])},
]


def _json(data: Any) -> str:
    return json.dumps(data, ensure_ascii=False, indent=1)


def call_tool(name: str, args: dict[str, Any]) -> str:
    if name == "list_bots":
        data = get("/api/bots")
        rows = [{"id": b.get("id"), "name": b.get("name"), "description": b.get("description"),
                 "skills": b.get("skills") or [], "enabled": b.get("enabled", True),
                 "unread": b.get("unread", 0), "has_avatar": bool(b.get("has_avatar"))}
                for b in data.get("bots", [])]
        return _json(rows)
    if name == "get_bot":
        detail = get(f"/api/bots/{quote(str(args.get('id') or ''))}")
        bot = detail.get("bot") or {}
        return _json({"id": bot.get("id"), "name": bot.get("name"), "description": bot.get("description"),
                      "enabled": bot.get("enabled", True), "workspace": detail.get("workspace"),
                      "soul": detail.get("soul", ""), "skills": detail.get("skills", []),
                      "commands": [c["name"] for c in detail.get("commands", [])],
                      "schedules": [s.get("name") for s in detail.get("schedules", [])],
                      "memory_files": [f["name"] for f in detail.get("memory", [])]})
    bot_id = _identity()
    if name == "send_message":
        msg_type = str(args.get("type") or "ask")
        if msg_type not in ("ask", "tell"):
            raise ToolError("type must be ask or tell.")
        data = post("/api/a2a/send", {"from": bot_id, "to": str(args.get("to") or ""), "type": msg_type,
                                      "subject": str(args.get("subject") or ""),
                                      "body": str(args.get("body") or ""),
                                      **({"thread_id": args["thread_id"]} if args.get("thread_id") else {})})
        return _json({"message_id": data.get("message_id"), "thread_id": data.get("thread_id"),
                      "status": (data.get("message") or {}).get("status")})
    if name == "inbox":
        data = get(f"/api/bots/{quote(bot_id)}/inbox", unread_only=bool(args.get("unread_only")))
        return _json(data)
    if name == "read_thread":
        data = get(f"/api/bots/{quote(bot_id)}/threads/{quote(str(args.get('thread_id') or ''))}")
        return _json(data)
    if name == "reply":
        data = post("/api/a2a/reply", {"from": bot_id, "message_id": str(args.get("message_id") or ""),
                                       "body": str(args.get("body") or "")})
        return _json({"message_id": data.get("message_id"), "thread_id": data.get("thread_id")})
    if name == "call_bot":
        timeout_s = args.get("timeout_s")
        body: dict[str, Any] = {"from": bot_id, "to": str(args.get("to") or ""), "task": str(args.get("task") or "")}
        if timeout_s is not None:
            body["timeout_s"] = timeout_s
        data = post("/api/a2a/call", body, timeout=max(30.0, float(timeout_s or 120) + 30))
        if data.get("status") != "ok":
            raise ToolError(str(data.get("error") or data.get("status") or "call_bot failed"))
        return str(data.get("reply") or "")
    if name == "schedule_list":
        data = get(f"/api/bots/{quote(bot_id)}/schedules")
        return _json(data)
    if name == "schedule_add":
        body = {"name": str(args.get("name") or "")}
        for key in ("cron", "at", "prompt", "command"):
            if args.get(key):
                body[key] = args[key]
        if "enabled" in args and args["enabled"] is not None:
            body["enabled"] = bool(args["enabled"])
        data = post(f"/api/bots/{quote(bot_id)}/schedules", body)
        return _json(data.get("schedule") or data)
    if name == "schedule_remove":
        data = post(f"/api/bots/{quote(bot_id)}/schedules/{quote(str(args.get('name') or ''))}/delete", {})
        return _json({"ok": True, "schedules": data.get("schedules", [])})
    if name == "schedule_toggle":
        data = post(f"/api/bots/{quote(bot_id)}/schedules/{quote(str(args.get('name') or ''))}/toggle",
                    {"enabled": bool(args.get("enabled"))})
        return _json(data.get("schedule") or data)
    if name == "schedule_run_now":
        data = post(f"/api/bots/{quote(bot_id)}/schedules/{quote(str(args.get('name') or ''))}/run", {})
        return _json(data)
    if name == "memory_search":
        data = get(f"/api/bots/{quote(bot_id)}/memory/search", q=str(args.get("query") or ""))
        return _json(data)
    if name == "memory_write":
        mode = str(args.get("mode") or "append")
        data = post(f"/api/bots/{quote(bot_id)}/memory",
                    {"file": str(args.get("file") or "MEMORY.md"), "content": str(args.get("content") or ""),
                     "mode": mode})
        return _json({"file": data.get("file"), "chars": data.get("chars"), "mode": data.get("mode")})
    if name == "dispatch_session":
        wait = bool(args.get("wait", False))
        timeout_s = args.get("timeout_s")
        body = {
            "bot": bot_id,
            "parent_session_id": _current_session_id(),
            "task": str(args.get("task") or ""),
            "title": str(args.get("title") or ""),
            "wait": wait,
            "notify_parent": bool(args.get("notify_parent", True)),
        }
        if args.get("cwd"):
            body["cwd"] = str(args["cwd"])
        if args.get("worktree"):
            body["worktree"] = args["worktree"]
        if timeout_s is not None:
            body["timeout_s"] = timeout_s
        req_timeout = max(30.0, float(timeout_s or 600) + 30) if wait else 30.0
        data = post("/api/sessions/dispatch", body, timeout=req_timeout)
        return _json(data)
    if name == "session_list":
        params: dict[str, Any] = {}
        if not bool(args.get("all_parents", False)):
            parent_id = _current_session_id()
            if parent_id:
                params["parent_session_id"] = parent_id
        data = get(f"/api/bots/{quote(bot_id)}/dispatched-sessions", **params)
        return _json(data.get("sessions", []))
    if name == "session_read":
        sid = str(args.get("session_id") or "").strip()
        if not sid:
            raise ToolError("session_id is required.")
        limit = int(args.get("limit") or 12)
        data = get(f"/api/sessions/{quote(sid)}/summary", limit=limit)
        return _json(data)
    if name == "session_send":
        sid = str(args.get("session_id") or "").strip()
        if not sid:
            raise ToolError("session_id is required.")
        data = post(f"/api/sessions/{quote(sid)}/dispatch-send",
                    {"text": str(args.get("text") or ""), "mode": str(args.get("mode") or "queue")})
        return _json(data)
    raise KeyError(name)


def _reply(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def _error(mid: Any, code: int, message: str) -> dict[str, Any]:
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": code, "message": message}}


def serve_stdio() -> int:
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if not isinstance(msg, dict):
            continue
        mid = msg.get("id")
        method = msg.get("method")
        if mid is None:
            continue                                  # a notification (notifications/initialized, ...)
        if method == "initialize":
            params = msg.get("params") or {}
            _reply({"jsonrpc": "2.0", "id": mid, "result": {
                "protocolVersion": params.get("protocolVersion") or PROTOCOL,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "bots", "version": __version__}}})
        elif method == "ping":
            _reply({"jsonrpc": "2.0", "id": mid, "result": {}})
        elif method == "tools/list":
            _reply({"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}})
        elif method == "tools/call":
            params = msg.get("params") or {}
            name = str(params.get("name") or "")
            args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
            if name not in {t["name"] for t in TOOLS}:
                _reply(_error(mid, -32602, f"Unknown tool: {name}"))
                continue
            try:
                text = call_tool(name, args)
                _reply({"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": text}]}})
            except (ToolError, BotClientError) as exc:
                _reply({"jsonrpc": "2.0", "id": mid, "result": {
                    "isError": True, "content": [{"type": "text", "text": str(exc)}]}})
            except Exception as exc:  # noqa: BLE001
                _reply({"jsonrpc": "2.0", "id": mid, "result": {
                    "isError": True, "content": [{"type": "text", "text": f"{exc.__class__.__name__}: {exc}"}]}})
        else:
            _reply(_error(mid, -32601, f"Method not found: {method}"))
    return 0
