"""Built-in bots: files under $FREEHAND_HOME/bots/<id>/, context additions, memory and MCP whitelist."""
from __future__ import annotations

import hashlib
import json
import os
import re
import time
import uuid
from pathlib import Path
from typing import Any

from freehand.runtime import auth
from freehand.runtime.imagefiles import image_mime

ID_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,31}$")
MEMORY_FILE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\.md$")
BOT_SUBDIRS = ("memory", "skills", "commands", "schedules", "tools", "workspace")
AVATAR_MAX_BYTES = 2 * 1024 * 1024
AVATAR_MIME_EXT = {"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp"}
AVATAR_SUFFIXES = (".png", ".jpg", ".jpeg", ".gif", ".webp")
SYSTEM_PROMPT_TEMPLATE = """# {name}

You are {name} (bot id: `{id}`).
{description_line}
## Memory

- Keep durable facts, preferences and decisions in `MEMORY.md`; keep longer topic notes in `memory/<topic>.md`.
- Write when you learn something lasting, or after a scheduled run worth remembering. Never store secrets.
- Use the `bots` MCP tools: `memory_write(file, content, mode)` and `memory_search(query)`.

## Tools

- The built-in `bots` MCP server is always available:
  `{command} mcp tools bots` lists its tools, `{command} mcp call bots <tool> '<JSON>'` calls one.
- Talk to other bots with `send_message`, `inbox`, `read_thread`, `reply` and `call_bot`.
- Manage your own scheduled tasks with `schedule_list`, `schedule_add`, `schedule_remove`, `schedule_toggle`
  and `schedule_run_now` (times are in Asia/Shanghai, UTC+8).
- Track shared work on the Items board (Items/任务板) with `item_add`, `item_list`, `item_show`, `item_comment`
  and `item_update`; statuses are `planned`, `in_progress`, `waiting`, `needs_you` (待拍板/Needs you), `done`
  and `canceled`. Assigning another bot notifies it over A2A without auto-running it.
- **Primary & Worker Sessions**: Your main conversation with the user is your primary session. Answer quick
  questions directly; for substantive, long-running, or parallel work, delegate it into a dedicated FreeHand
  worker session using `dispatch_session(task, title, cwd, worktree, wait, notify_parent)`. You can monitor
  or follow up on dispatched sessions with `session_list`, `session_read`, and `session_send`. Completed
  worker sessions automatically report their result back to the primary session.
- Your `tools/` directory is on PATH; skills live in `skills/`, commands in `commands/`."""

_LEGACY_SECTION_FINGERPRINTS: dict[str, tuple[str, ...]] = {
    "memory": ("memory_write", "memory_search", "MEMORY.md"),
    "tools": ("freehand mcp tools bots", "schedule_list", "send_message"),
    "primary & worker sessions": ("dispatch_session", "session_list", "primary session"),
}
_LEGACY_HEADER_RE = re.compile(
    r"#\s+[^\n]+\n+(?:You are [^\n]+\(bot id: `[^`]+`\)\.(?:\n[^\n]*)?|You are a helpful (?:Su|Freehand) bot\.)"
)


def system_prompt(bot: dict[str, Any], *, command: str = "freehand") -> str:
    """Built-in read-only system prompt injected automatically on every bot session."""
    bot_id = str(bot.get("id") or "default")
    name = str(bot.get("name") or bot_id)
    desc = str(bot.get("description") or "").strip()
    description_line = f"{desc}\n" if desc else ""
    return SYSTEM_PROMPT_TEMPLATE.format(
        name=name,
        id=bot_id,
        description_line=description_line,
        command=command or "freehand",
    ).strip()


def strip_legacy_system_prompt(text: str) -> str:
    """Non-destructively strip unmodified legacy system template sections from an existing SOUL.md."""
    if not text or not text.strip():
        return ""
    sections = re.split(r"(?m)^(?=##\s+)", text)
    kept: list[str] = []
    stripped_any = False
    for idx, sec in enumerate(sections):
        if idx == 0:
            kept.append(sec)
            continue
        first_line, _, _ = sec.partition("\n")
        heading = first_line.lstrip("#").strip().lower()
        fps = _LEGACY_SECTION_FINGERPRINTS.get(heading)
        if fps and sum(1 for fp in fps if fp in sec) >= 2:
            stripped_any = True
            continue
        kept.append(sec)
    if stripped_any and kept and _LEGACY_HEADER_RE.fullmatch(kept[0].strip()):
        kept[0] = ""
    if not stripped_any:
        return text
    return "\n\n".join(part.strip() for part in kept if part.strip())


class BotError(ValueError):
    """A bot operation the person has to know about; the message is for them."""


class AvatarTooLarge(BotError):
    status = 413


def bots_dir() -> Path:
    return auth.home() / "bots"


def bot_dir(bot_id: str) -> Path:
    return bots_dir() / bot_id


def valid_id(bot_id: Any) -> bool:
    return isinstance(bot_id, str) and bool(ID_PATTERN.fullmatch(bot_id))


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def _write_json(path: Path, data: dict[str, Any]) -> None:
    _atomic_write(path, json.dumps(data, indent=1, ensure_ascii=False) + "\n")


def _global_mcp_names() -> list[str]:
    from freehand import session
    try:
        settings = session.load_settings()
    except Exception:  # noqa: BLE001
        return []
    raw = settings.get("mcp_servers")
    if not isinstance(raw, dict):
        return []
    return [str(name) for name, spec in raw.items()
            if isinstance(spec, dict) and (spec.get("command") or spec.get("url"))]


def ensure_default() -> dict[str, Any]:
    """Create the default bot once; migrate global MCP server names into its whitelist."""
    d = bot_dir("default")
    if (d / "bot.json").is_file():
        return get_bot("default")
    names = _global_mcp_names()
    data: dict[str, Any] = {"name": "default", "description": "Default Freehand bot", "mcp_servers": names,
                            "enabled": True}
    return _init_bot("default", data, soul=None)


def _init_bot(bot_id: str, data: dict[str, Any], soul: str | None) -> dict[str, Any]:
    d = bot_dir(bot_id)
    for sub in BOT_SUBDIRS:
        (d / sub).mkdir(parents=True, exist_ok=True)
    _write_json(d / "bot.json", data)
    (d / "SOUL.md").write_text("" if soul is None else str(soul), encoding="utf-8")
    if not (d / "MEMORY.md").exists():
        (d / "MEMORY.md").write_text("", encoding="utf-8")
    return _bot_info(bot_id, data)


def _bot_info(bot_id: str, data: dict[str, Any]) -> dict[str, Any]:
    info = dict(data)
    info["id"] = bot_id
    info.setdefault("name", bot_id)
    info.setdefault("description", "")
    info["enabled"] = info.get("enabled", True) is not False
    info["path"] = str(bot_dir(bot_id))
    info["has_avatar"] = avatar_info(bot_id) is not None
    info["primary_session_id"] = data.get("primary_session_id") or None
    if isinstance(data.get("order"), int) and not isinstance(data.get("order"), bool):
        info["order"] = data["order"]
    return info


def _avatar_files(bot_id: str) -> list[Path]:
    d = bot_dir(bot_id)
    if not d.is_dir():
        return []
    return [d / f"avatar{suffix}" for suffix in AVATAR_SUFFIXES if (d / f"avatar{suffix}").is_file()]


def avatar_info(bot_id: str) -> dict[str, Any] | None:
    """The newest valid avatar.<ext> in the bot folder (files placed there directly work too)."""
    if not valid_id(bot_id):
        return None
    files = _avatar_files(bot_id)
    try:
        files.sort(key=lambda p: p.stat().st_mtime_ns, reverse=True)
    except OSError:
        return None
    for path in files:
        try:
            data = path.read_bytes()
        except OSError:
            continue
        if len(data) > AVATAR_MAX_BYTES:
            continue
        mime = image_mime(data)
        if mime not in AVATAR_MIME_EXT:
            continue
        suffix = path.suffix.lower()
        allowed = (".jpg", ".jpeg") if mime == "image/jpeg" else (AVATAR_MIME_EXT[mime],)
        if suffix not in allowed:
            continue
        return {"path": path, "data": data, "mime": mime,
                "version": hashlib.sha256(data).hexdigest()[:16]}
    return None


def save_avatar(bot_id: str, data: bytes) -> None:
    if len(data) > AVATAR_MAX_BYTES:
        raise AvatarTooLarge("Avatar is too large (max 2 MB).")
    mime = image_mime(data)
    if mime not in AVATAR_MIME_EXT:
        raise BotError("Avatar must be a PNG, JPEG, WEBP or GIF image.")
    d = bot_dir(bot_id)
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / f".avatar.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp"
    tmp.write_bytes(data)
    try:
        for old in _avatar_files(bot_id):
            old.unlink()
        os.replace(tmp, d / f"avatar{AVATAR_MIME_EXT[mime]}")
    finally:
        if tmp.exists():
            tmp.unlink()


def remove_avatar(bot_id: str) -> None:
    for old in _avatar_files(bot_id):
        try:
            old.unlink()
        except FileNotFoundError:
            pass


def _read(bot_id: str) -> dict[str, Any] | None:
    path = bot_dir(bot_id) / "bot.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    return data


def get_bot(bot_id: str) -> dict[str, Any]:
    if not valid_id(bot_id):
        raise BotError(f"Invalid bot id {bot_id!r}: use lowercase letters, digits and hyphens, up to 32 characters.")
    if bot_id == "default" and not (bot_dir("default") / "bot.json").is_file():
        ensure_default()
    data = _read(bot_id)
    if data is None:
        raise BotError(f"No bot is called {bot_id!r}.")
    return _bot_info(bot_id, data)


def find_bot(bot_id: str) -> dict[str, Any] | None:
    if not valid_id(bot_id):
        return None
    if bot_id == "default" and not (bot_dir("default") / "bot.json").is_file():
        ensure_default()
    data = _read(bot_id)
    return _bot_info(bot_id, data) if data is not None else None


def _sort_key(info: dict[str, Any]) -> tuple[int, bool, str]:
    raw = info.get("order")
    has_order = isinstance(raw, int) and not isinstance(raw, bool)
    return (raw if has_order else 999999, info["id"] != "default", info["id"])


def list_bots() -> list[dict[str, Any]]:
    ensure_default()
    root = bots_dir()
    found = []
    for d in root.iterdir():
        if d.is_dir() and not d.is_symlink() and valid_id(d.name):
            data = _read(d.name)
            if data is not None:
                found.append(_bot_info(d.name, data))
    found.sort(key=_sort_key)
    return found


def reorder_bots(ids: list[str]) -> list[dict[str, Any]]:
    """Persist explicit display order in each bot's bot.json; omitted existing bots stay at the end."""
    if not isinstance(ids, list) or not all(isinstance(i, str) for i in ids):
        raise BotError("ids must be a list of bot ids.")
    current = list_bots()
    existing_ids = [b["id"] for b in current]
    seen: set[str] = set()
    ordered: list[str] = []
    for raw in ids:
        bid = raw.strip()
        if not bid or bid in seen:
            continue
        if bid not in existing_ids:
            raise BotError(f"Unknown bot {bid!r}.")
        seen.add(bid)
        ordered.append(bid)
    for bid in existing_ids:
        if bid not in seen:
            ordered.append(bid)
    for idx, bid in enumerate(ordered):
        data = _read(bid) or {}
        if data.get("order") != idx:
            data["order"] = idx
            _write_json(bot_dir(bid) / "bot.json", data)
    return list_bots()


def _check_workspace(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw:
        return ""
    path = Path(raw).expanduser()
    if not path.is_absolute():
        raise BotError("A bot workspace must be an absolute path (or start with ~).")
    if not path.is_dir():
        raise BotError(f"Bot workspace {path} does not exist or is not a folder.")
    return str(path)


def create_bot(bot_id: str, *, name: str | None = None, description: str | None = None,
               model: str | None = None, provider: str | None = None, workspace: str | None = None,
               soul: str | None = None, mcp_servers: list[str] | None = None) -> dict[str, Any]:
    if not valid_id(bot_id):
        raise BotError(f"Invalid bot id {bot_id!r}: use lowercase letters, digits and hyphens, up to 32 characters.")
    if bot_id == "default" and not (bot_dir("default") / "bot.json").is_file():
        ensure_default()
    if (bot_dir(bot_id) / "bot.json").is_file():
        raise BotError(f"A bot called {bot_id!r} already exists.")
    data: dict[str, Any] = {"name": (name or bot_id).strip() or bot_id,
                            "description": (description or "").strip(), "enabled": True}
    if model and str(model).strip():
        data["model"] = str(model).strip()
    if provider and str(provider).strip():
        data["provider"] = str(provider).strip()
    if workspace and str(workspace).strip():
        data["workspace"] = _check_workspace(workspace)
    if mcp_servers is not None:
        data["mcp_servers"] = [str(n) for n in mcp_servers]
    return _init_bot(bot_id, data, soul=soul)


def update_bot(bot_id: str, fields: dict[str, Any]) -> dict[str, Any]:
    if not valid_id(bot_id):
        raise BotError(f"Invalid bot id {bot_id!r}.")
    data = _read(bot_id)
    if data is None:
        raise BotError(f"No bot is called {bot_id!r}.")
    for key in ("name", "description"):
        if key in fields and fields[key] is not None:
            data[key] = str(fields[key]).strip()
    for key in ("model", "provider"):
        if key in fields:
            value = str(fields[key] or "").strip()
            if value:
                data[key] = value
            else:
                data.pop(key, None)
    if "workspace" in fields:
        value = str(fields["workspace"] or "").strip()
        if value:
            data["workspace"] = _check_workspace(value)
        else:
            data.pop("workspace", None)
    if "enabled" in fields:
        data["enabled"] = bool(fields["enabled"])
    if "mcp_servers" in fields:
        names = fields["mcp_servers"] if isinstance(fields["mcp_servers"], list) else []
        data["mcp_servers"] = [str(n) for n in names if isinstance(n, str) and n]
    _write_json(bot_dir(bot_id) / "bot.json", data)
    return _bot_info(bot_id, data)


def set_primary_session(bot_id: str, session_id: str | None) -> dict[str, Any]:
    if not valid_id(bot_id):
        raise BotError(f"Invalid bot id {bot_id!r}.")
    data = _read(bot_id)
    if data is None:
        if bot_id == "default":
            ensure_default()
            data = _read(bot_id)
        if data is None:
            raise BotError(f"No bot is called {bot_id!r}.")
    if session_id:
        data["primary_session_id"] = str(session_id)
    else:
        data.pop("primary_session_id", None)
    _write_json(bot_dir(bot_id) / "bot.json", data)
    return _bot_info(bot_id, data)


def delete_bot(bot_id: str) -> None:
    if not valid_id(bot_id):
        raise BotError(f"Invalid bot id {bot_id!r}.")
    if bot_id == "default":
        raise BotError("The default bot cannot be deleted.")
    if not (bot_dir(bot_id) / "bot.json").is_file():
        raise BotError(f"No bot is called {bot_id!r}.")
    import shutil
    target = auth.home() / "trash" / f"bot-{bot_id}-{int(time.time())}"
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(bot_dir(bot_id)), str(target))


def workspace(bot: dict[str, Any]) -> Path:
    """The bot's working directory: its configured workspace (must exist) or bots/<id>/workspace."""
    raw = str(bot.get("workspace") or "").strip()
    if raw:
        path = Path(raw).expanduser()
        if not path.is_absolute():
            raise BotError(f"Bot {bot['id']}: workspace must be an absolute path.")
        if not path.is_dir():
            raise BotError(f"Bot {bot['id']}: workspace {path} does not exist or is not a folder.")
        return path.resolve()
    path = bot_dir(bot["id"]) / "workspace"
    path.mkdir(parents=True, exist_ok=True)
    return path.resolve()


def soul_path(bot_id: str) -> Path:
    return bot_dir(bot_id) / "SOUL.md"


def soul_text(bot_id: str) -> str:
    try:
        raw = soul_path(bot_id).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    return strip_legacy_system_prompt(raw)


def write_soul(bot_id: str, text: str) -> None:
    get_bot(bot_id)
    _atomic_write(soul_path(bot_id), str(text))


def memory_block(bot_id: str, max_chars: int = 40000) -> str:
    d = bot_dir(bot_id)
    main = d / "MEMORY.md"
    try:
        text = main.read_text(encoding="utf-8", errors="replace")
    except OSError:
        text = ""
    files = sorted(p.name for p in (d / "memory").glob("*.md") if p.is_file()) if (d / "memory").is_dir() else []
    if not text.strip() and not files:
        return ""
    if len(text) > max_chars:
        text = text[:max_chars] + f"\n…[truncated; full file: {main}]"
    parts = [text.strip()] if text.strip() else []
    if files:
        parts.append("Memory files:\n" + "\n".join(f"- {name}" for name in files))
    return "\n\n".join(parts)


def memory_file(bot_id: str, name: str) -> Path:
    """Resolve MEMORY.md or memory/<file>.md inside the bot's folder only."""
    get_bot(bot_id)
    raw = str(name or "").strip()
    if raw in ("MEMORY.md", "memory/MEMORY.md"):
        return bot_dir(bot_id) / "MEMORY.md"
    prefix = "memory/"
    if raw.startswith(prefix):
        raw = raw[len(prefix):]
    if not MEMORY_FILE.fullmatch(raw):
        raise BotError("Memory files are MEMORY.md or memory/<name>.md with letters, digits, `_`, `.` and `-`.")
    return bot_dir(bot_id) / "memory" / raw


def read_memory_file(bot_id: str, name: str) -> str:
    path = memory_file(bot_id, name)
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


def memory_write(bot_id: str, file: str, content: str, mode: str = "append") -> dict[str, Any]:
    get_bot(bot_id)
    if mode not in ("append", "replace"):
        raise BotError("mode must be append or replace.")
    path = memory_file(bot_id, file)
    path.parent.mkdir(parents=True, exist_ok=True)
    if mode == "append" and path.exists():
        old = path.read_text(encoding="utf-8", errors="replace")
        new = old + ("" if not old or old.endswith("\n") else "\n") + str(content)
    else:
        new = str(content)
    _atomic_write(path, new)
    rel = "MEMORY.md" if path == bot_dir(bot_id) / "MEMORY.md" else f"memory/{path.name}"
    return {"file": rel, "chars": len(new), "mode": mode}


def memory_search(bot_id: str, query: str, limit: int = 50) -> list[dict[str, Any]]:
    get_bot(bot_id)
    needle = str(query or "").strip().lower()
    if not needle:
        raise BotError("query must not be empty.")
    d = bot_dir(bot_id)
    files = [d / "MEMORY.md"] + sorted((d / "memory").glob("*.md"))
    found: list[dict[str, Any]] = []
    for path in files:
        if not path.is_file():
            continue
        rel = "MEMORY.md" if path.name == "MEMORY.md" and path.parent == d else f"memory/{path.name}"
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        for n, line in enumerate(lines, 1):
            if needle in line.lower():
                found.append({"file": rel, "line": n, "text": line.strip()[:500]})
                if len(found) >= limit:
                    return found
    return found


def memory_files(bot_id: str) -> list[dict[str, str]]:
    d = bot_dir(bot_id)
    rows = [{"name": "MEMORY.md", "content": read_memory_file(bot_id, "MEMORY.md")}]
    folder = d / "memory"
    if folder.is_dir():
        for path in sorted(folder.glob("*.md")):
            if path.is_file():
                rows.append({"name": f"memory/{path.name}",
                             "content": path.read_text(encoding="utf-8", errors="replace")})
    return rows


def memory_delete(bot_id: str, file: str) -> list[dict[str, str]]:
    """Clear MEMORY.md or delete a topic memory file, returning the updated file list."""
    path = memory_file(bot_id, file)
    if path.name == "MEMORY.md" and path.parent == bot_dir(bot_id):
        path.write_text("", encoding="utf-8")
    else:
        try:
            path.unlink()
        except FileNotFoundError:
            pass
    return memory_files(bot_id)


def skills(bot_id: str) -> list[str]:
    root = bot_dir(bot_id) / "skills"
    return sorted(p.parent.name for p in root.glob("*/SKILL.md")) if root.is_dir() else []


def skill_details(bot_id: str) -> list[dict[str, str]]:
    """Return metadata for each SKILL.md under a bot's skills directory."""
    from freehand import session as session_mod
    root = bot_dir(bot_id) / "skills"
    rows: list[dict[str, str]] = []
    if not root.is_dir():
        return rows
    for path in sorted(root.glob("*/SKILL.md")):
        try:
            meta = session_mod.front_matter(path.read_text(encoding="utf-8", errors="replace")[:8000])
        except OSError:
            continue
        name = meta.get("name") or path.parent.name
        rows.append({
            "name": name,
            "description": " ".join((meta.get("description") or "").split())[:500],
            "path": str(path),
        })
    return rows


def commands(bot_id: str) -> list[dict[str, str]]:
    root = bot_dir(bot_id) / "commands"
    if not root.is_dir():
        return []
    rows = []
    for path in sorted(root.glob("*.md")):
        if path.is_file():
            try:
                text = path.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            rows.append({"name": path.stem, "content": text})
    return rows


def read_command(bot_id: str, name: str) -> str | None:
    raw = str(name or "").strip()
    if raw.endswith(".md"):
        raw = raw[:-3]
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", raw):
        return None
    path = bot_dir(bot_id) / "commands" / f"{raw}.md"
    try:
        return path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None


def effective_mcp_names(bot: dict[str, Any], global_names: list[str] | None = None) -> list[str]:
    """The built-in bots server plus the bot's whitelisted global servers (undeclared = none)."""
    if global_names is None:
        global_names = _global_mcp_names()
    declared = bot.get("mcp_servers")
    allowed = [n for n in global_names if isinstance(declared, list) and n in declared]
    return ["bots", *allowed]


def session_overrides(bot: dict[str, Any]) -> dict[str, str]:
    return {k: str(bot[k]) for k in ("provider", "model") if bot.get(k)}


def tools_dir(bot_id: str) -> Path:
    path = bot_dir(bot_id) / "tools"
    path.mkdir(parents=True, exist_ok=True)
    return path


def bot_skills_dir(bot_id: str) -> Path:
    path = bot_dir(bot_id) / "skills"
    path.mkdir(parents=True, exist_ok=True)
    return path
