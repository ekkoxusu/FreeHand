"""The built-in `bots` MCP server: a stdio JSON-RPC server (`freehand mcp _bots`) over the local HTTP API.

Every bot session sees it, always. Identity comes from FREEHAND_BOT_ID; the server URL and token come from
FREEHAND_WEB_URL/FREEHAND_WEB_TOKEN or ~/.freehand/web.json, like the rest of the local API.
"""
from __future__ import annotations

import json
import os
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
