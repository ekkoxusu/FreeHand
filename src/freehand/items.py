"""Items (任务板): a lightweight, file-backed task board shared across bots and the owner.

Each item lives at ``$FREEHAND_HOME/items/<id>.json`` (folder 0700, files 0600) and is written
atomically under an in-process lock plus a file lock. Status changes are validated; notifications
go through a hook and a failed hook only logs, never undoing the item change.
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Callable, Iterator

from freehand import bots
from freehand.runtime import auth

try:
    import fcntl
except ImportError:  # Windows: the in-process lock still serializes callers in this process
    fcntl = None

log = logging.getLogger(__name__)

STATUSES = ("planned", "in_progress", "waiting", "needs_you", "done", "canceled")
TERMINAL = ("done", "canceled")
REOPEN_TO = ("planned", "in_progress")
STALE_AFTER_S = 72 * 3600
ID_RE = re.compile(r"^it-[a-z0-9]{6}$")
OWNER = "owner"
UNSET = object()

_LOCKS: dict[str, threading.RLock] = {}
_LOCKS_GUARD = threading.Lock()


class ItemError(ValueError):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def items_dir() -> Path:
    return auth.home() / "items"


def _lock_for(path: Path) -> threading.RLock:
    key = str(path.resolve())
    with _LOCKS_GUARD:
        lock = _LOCKS.get(key)
        if lock is None:
            lock = _LOCKS[key] = threading.RLock()
        return lock


def _ensure_dir(folder: Path) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(folder, 0o700)
    except OSError:
        pass


def _atomic_write(path: Path, data: dict[str, Any]) -> None:
    _ensure_dir(path.parent)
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


def _text(value: Any, field: str, *, required: bool = False, limit: int = 4000) -> str:
    if value is None:
        value = ""
    if not isinstance(value, str):
        raise ItemError(f"{field} must be a string.")
    out = value.strip()
    if required and not out:
        raise ItemError(f"{field} must not be empty.")
    if len(out) > limit:
        raise ItemError(f"{field} is too long (max {limit} characters).")
    return out


def _status(value: Any, field: str = "status") -> str:
    if not isinstance(value, str) or value not in STATUSES:
        raise ItemError(f"{field} must be one of: {', '.join(STATUSES)} (got {value!r}).")
    return value


def _str_list(value: Any, field: str, *, max_items: int = 20, max_len: int = 2000) -> list[str]:
    if value is None:
        return []
    if not isinstance(value, list):
        raise ItemError(f"{field} must be a list of strings.")
    out: list[str] = []
    for entry in value:
        if not isinstance(entry, str):
            raise ItemError(f"{field} must be a list of strings.")
        text = entry.strip()
        if not text:
            continue
        if len(text) > max_len:
            raise ItemError(f"Each {field} entry must be at most {max_len} characters.")
        if text not in out:
            out.append(text)
    if len(out) > max_items:
        raise ItemError(f"{field} may have at most {max_items} entries.")
    return out


def _optional_text(value: Any, field: str, limit: int = 2000) -> str | None:
    if value is None:
        return None
    out = _text(value, field, limit=limit)
    return out or None


def _bot_ref(value: Any, field: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ItemError(f"{field} must be a bot id or empty.")
    raw = value.strip()
    if not raw:
        return None
    if raw == OWNER:
        raise ItemError(f"{field} must be a bot id, not {OWNER!r}.")
    if not bots.valid_id(raw):
        raise ItemError(f"{field} must be a bot id (lowercase letters, digits and hyphens, up to 32).")
    if bots.find_bot(raw) is None:
        raise ItemError(f"{field} names an unknown bot {raw!r}.")
    return raw


def _created_by(value: Any) -> str:
    if value is None or value == "":
        return OWNER
    if not isinstance(value, str):
        raise ItemError("created_by must be 'owner' or a bot id.")
    raw = value.strip()
    if raw == OWNER:
        return OWNER
    if not bots.valid_id(raw):
        raise ItemError("created_by must be 'owner' or a bot id.")
    if bots.find_bot(raw) is None:
        raise ItemError(f"created_by names an unknown bot {raw!r}.")
    return raw


class ItemsService:
    """File-backed Items (任务板) with owner/bot visibility and optional notification hook.

    ``notify`` is called as ``notify(bot_id, actor, item, event, detail)`` after a change is saved;
    any exception it raises is logged and swallowed so the item change still succeeds.
    """

    def __init__(self, *, home: Path | None = None, notify: Callable[..., Any] | None = None,
                 clock: Callable[[], float] | None = None) -> None:
        self.dir = (Path(home) if home else auth.home()) / "items"
        self.notify = notify
        self.clock = clock or time.time
        self.lock = _lock_for(self.dir)

    # ---- storage ------------------------------------------------------------------------------------------------ #
    def _now(self) -> float:
        return round(float(self.clock()), 3)

    @contextmanager
    def _locked(self) -> Iterator[None]:
        _ensure_dir(self.dir)
        fd: int | None = None
        with self.lock:
            try:
                if fcntl is not None:
                    fd = os.open(self.dir / ".lock", os.O_RDWR | os.O_CREAT, 0o600)
                    fcntl.flock(fd, fcntl.LOCK_EX)
                yield
            finally:
                if fd is not None:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_UN)
                    except OSError:
                        pass
                    os.close(fd)

    def _path(self, item_id: Any) -> Path:
        if not isinstance(item_id, str) or not ID_RE.fullmatch(item_id):
            raise ItemError(f"No item {item_id!r}.", 404)
        return self.dir / f"{item_id}.json"

    def _load(self, item_id: Any) -> dict[str, Any]:
        path = self._path(item_id)
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            raise ItemError(f"No item {item_id!r}.", 404) from None
        except (OSError, ValueError):
            raise ItemError(f"Item {item_id!r} is not valid JSON.", 400) from None
        if not isinstance(data, dict):
            raise ItemError(f"Item {item_id!r} is not a JSON object.", 400)
        data.setdefault("id", item_id)
        data.setdefault("comments", [])
        data.setdefault("labels", [])
        data.setdefault("links", [])
        data.setdefault("options", [])
        data.setdefault("ask", "")
        return data

    def _save(self, item: dict[str, Any]) -> None:
        _atomic_write(self.dir / f"{item['id']}.json", item)

    def _all(self) -> list[dict[str, Any]]:
        if not self.dir.is_dir():
            return []
        rows: list[dict[str, Any]] = []
        for path in sorted(self.dir.glob("it-*.json")):
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(data, dict) and ID_RE.fullmatch(str(data.get("id") or path.stem)):
                data.setdefault("id", path.stem)
                data.setdefault("comments", [])
                data.setdefault("labels", [])
                data.setdefault("links", [])
                data.setdefault("options", [])
                data.setdefault("ask", "")
                rows.append(data)
        return rows

    # ---- views -------------------------------------------------------------------------------------------------- #
    def _public(self, item: dict[str, Any], now: float | None = None) -> dict[str, Any]:
        current = self._now() if now is None else now
        updated = float(item.get("updated_at") or 0)
        stale = item.get("status") not in TERMINAL and current - updated > STALE_AFTER_S
        out: dict[str, Any] = {
            "id": item.get("id"),
            "title": item.get("title") or "",
            "done_means": item.get("done_means") or "",
            "status": item.get("status") or "planned",
            "created_by": item.get("created_by") or OWNER,
            "assignee": item.get("assignee"),
            "labels": list(item.get("labels") or []),
            "comments": [dict(c) for c in (item.get("comments") or [])],
            "ask": item.get("ask") or "",
            "options": list(item.get("options") or []),
            "links": list(item.get("links") or []),
            "created_at": item.get("created_at"),
            "updated_at": item.get("updated_at"),
            "stale": stale,
        }
        for key in ("session_id", "chat", "run", "worker"):
            if item.get(key):
                out[key] = item[key]
        return out

    @staticmethod
    def _visible(item: dict[str, Any], actor: str | None, all_items: bool = False) -> bool:
        if all_items or not actor or actor == OWNER:
            return True
        return actor in (item.get("created_by"), item.get("assignee"))

    @staticmethod
    def _same(a: Any, b: Any) -> bool:
        return a == b

    # ---- notifications ------------------------------------------------------------------------------------------ #
    def _dispatch(self, item: dict[str, Any], actor: str, events: dict[str, list[str]],
                  detail: str = "") -> None:
        if not self.notify:
            return
        for bot_id, names in events.items():
            if not bot_id or bot_id == actor:
                continue
            try:
                self.notify(bot_id, actor, item, "+".join(names), detail)
            except Exception as exc:  # noqa: BLE001 - a failed notification never undoes the item change
                log.warning("items: notification to %s for %s failed: %s", bot_id, item.get("id"), exc)

    def _notify_targets(self, item: dict[str, Any], actor: str) -> list[str]:
        targets: list[str] = []
        for who in (item.get("assignee"), item.get("created_by")):
            if isinstance(who, str) and who and who != OWNER and who != actor and bots.valid_id(who) \
                    and who not in targets:
                targets.append(who)
        return targets

    # ---- public API --------------------------------------------------------------------------------------------- #
    def list(self, *, bot: str | None = None, actor: str | None = None, assignee: str | None = None,
             status: str | None = None, include_done: bool = False, all: bool = False,
             stale: bool | None = None) -> list[dict[str, Any]]:
        who = actor if actor is not None else bot
        if status is not None:
            status = _status(status)
        wanted_assignee = None
        if assignee is not None:
            wanted_assignee = str(assignee).strip() or None
        now = self._now()
        with self._locked():
            rows = self._all()
        out: list[dict[str, Any]] = []
        for item in rows:
            if not all and not self._visible(item, who):
                continue
            item_status = item.get("status")
            if status is not None and item_status != status:
                continue
            if status is None and not include_done and item_status in TERMINAL:
                continue
            if wanted_assignee is not None and item.get("assignee") != wanted_assignee:
                continue
            pub = self._public(item, now)
            if stale is not None and pub["stale"] is not stale:
                continue
            out.append(pub)
        out.sort(key=lambda row: float(row.get("updated_at") or 0), reverse=True)
        return out

    def get(self, item_id: str, *, actor: str | None = None, all: bool = False) -> dict[str, Any]:
        with self._locked():
            item = self._load(item_id)
        if not self._visible(item, actor, all):
            raise ItemError(f"Item {item_id!r} is not visible to bot {actor!r}.", 403)
        return self._public(item)

    def add(self, title: Any, done_means: Any = "", *, created_by: Any = OWNER, assignee: Any = None,
            labels: Any = None, links: Any = None, status: Any = "planned", ask: Any = "",
            options: Any = None, session_id: Any = None, chat: Any = None, run: Any = None,
            worker: Any = None, actor: str | None = None) -> dict[str, Any]:
        clean_title = _text(title, "title", required=True, limit=200)
        clean_done = _text(done_means, "done_means", required=True, limit=4000)
        creator = _created_by(created_by)
        clean_assignee = _bot_ref(assignee, "assignee")
        clean_status = _status(status)
        clean_labels = _str_list(labels, "labels", max_items=20, max_len=64)
        clean_links = _str_list(links, "links", max_items=20, max_len=2000)
        clean_options = _str_list(options, "options", max_items=20, max_len=500)
        clean_ask = _text(ask, "ask", limit=2000)
        clean_session = _optional_text(session_id, "session_id", 200)
        clean_chat = _optional_text(chat, "chat", 200)
        clean_run = _optional_text(run, "run", 200)
        clean_worker = _optional_text(worker, "worker", 200)
        now = self._now()
        with self._locked():
            _ensure_dir(self.dir)
            for _ in range(32):
                item_id = "it-" + uuid.uuid4().hex[:6]
                if not (self.dir / f"{item_id}.json").exists():
                    break
            else:
                raise ItemError("Could not allocate an item id; try again.", 503)
            item: dict[str, Any] = {
                "id": item_id,
                "title": clean_title,
                "done_means": clean_done,
                "status": clean_status,
                "created_by": creator,
                "assignee": clean_assignee,
                "labels": clean_labels,
                "comments": [],
                "ask": clean_ask,
                "options": clean_options,
                "links": clean_links,
                "created_at": now,
                "updated_at": now,
            }
            for key, value in (("session_id", clean_session), ("chat", clean_chat),
                               ("run", clean_run), ("worker", clean_worker)):
                if value:
                    item[key] = value
            self._save(item)
        events: dict[str, list[str]] = {}
        if clean_assignee and clean_assignee != creator and clean_assignee != (actor or creator):
            events.setdefault(clean_assignee, []).append("assigned")
        self._dispatch(self._public(item, now), actor or creator, events)
        return self._public(item, now)

    def update(self, item_id: str, *, actor: str = OWNER, all: bool = False, status: Any = UNSET,
               assignee: Any = UNSET, title: Any = UNSET, done_means: Any = UNSET, ask: Any = UNSET,
               options: Any = UNSET, labels: Any = UNSET, links: Any = UNSET,
               session_id: Any = UNSET, chat: Any = UNSET, run: Any = UNSET, worker: Any = UNSET,
               reopen: bool = False) -> dict[str, Any]:
        fields = (status, assignee, title, done_means, ask, options, labels, links,
                  session_id, chat, run, worker)
        if not any(value is not UNSET for value in fields) and not reopen:
            raise ItemError("No fields to update.")
        clean_status = None if status is UNSET else _status(status)
        clean_assignee = None if assignee is UNSET else _bot_ref(assignee, "assignee")
        clean_title = None if title is UNSET else _text(title, "title", required=True, limit=200)
        clean_done = None if done_means is UNSET else _text(done_means, "done_means", required=True,
                                                           limit=4000)
        clean_ask = None if ask is UNSET else _text(ask, "ask", limit=2000)
        clean_options = None if options is UNSET else _str_list(options, "options", max_items=20,
                                                                max_len=500)
        clean_labels = None if labels is UNSET else _str_list(labels, "labels", max_items=20, max_len=64)
        clean_links = None if links is UNSET else _str_list(links, "links", max_items=20, max_len=2000)
        clean_opt_text = {
            key: _optional_text(value, key, 200)
            for key, value in (("session_id", session_id), ("chat", chat), ("run", run), ("worker", worker))
            if value is not UNSET
        }
        with self._locked():
            item = self._load(item_id)
            if not self._visible(item, actor, all):
                raise ItemError(f"Item {item_id!r} is not visible to bot {actor!r}.", 403)
            old_status = item.get("status") or "planned"
            old_assignee = item.get("assignee")
            old_ask = item.get("ask") or ""
            if clean_status is None and reopen:
                if old_status in TERMINAL:
                    clean_status = "planned"
                else:
                    raise ItemError("Only items in done or canceled can be reopened.")
            if clean_status is not None and clean_status != old_status:
                if old_status in TERMINAL and clean_status not in REOPEN_TO:
                    raise ItemError(
                        f"Cannot move a {old_status} item to {clean_status}: reopen it to planned or "
                        "in_progress first.")
            now = self._now()
            if clean_status is not None:
                item["status"] = clean_status
            if assignee is not UNSET:
                item["assignee"] = clean_assignee
            if clean_title is not None:
                item["title"] = clean_title
            if clean_done is not None:
                item["done_means"] = clean_done
            if clean_ask is not None:
                item["ask"] = clean_ask
            if clean_options is not None:
                item["options"] = clean_options
            if clean_labels is not None:
                item["labels"] = clean_labels
            if clean_links is not None:
                item["links"] = clean_links
            for key, value in clean_opt_text.items():
                if value is None:
                    item.pop(key, None)
                else:
                    item[key] = value
            item["updated_at"] = now
            self._save(item)
        new_status = item.get("status")
        new_assignee = item.get("assignee")
        new_ask = item.get("ask") or ""
        events: dict[str, list[str]] = {}
        if assignee is not UNSET and new_assignee and new_assignee != old_assignee \
                and new_assignee != actor:
            events.setdefault(new_assignee, []).append("assigned")
        if new_status == "needs_you" and (old_status != "needs_you" or new_ask != old_ask):
            targets = list(dict.fromkeys([*events, *self._notify_targets(item, actor)]))
            for target in targets:
                events.setdefault(target, []).append("needs_you")
        self._dispatch(self._public(item, now), actor, events, (new_ask or "")[:300])
        return self._public(item, now)

    def comment(self, item_id: str, text: Any, *, author: str | None = None, actor: str | None = None,
                all: bool = False) -> dict[str, Any]:
        who = actor or author or OWNER
        clean_text = _text(text, "text", required=True, limit=4000)
        clean_author = str(author or who).strip() or OWNER
        with self._locked():
            item = self._load(item_id)
            if not self._visible(item, who, all):
                raise ItemError(f"Item {item_id!r} is not visible to bot {who!r}.", 403)
            now = self._now()
            entry = {"id": "cm-" + uuid.uuid4().hex[:8], "author": clean_author, "text": clean_text,
                     "created": now}
            item.setdefault("comments", []).append(entry)
            item["updated_at"] = now
            self._save(item)
        events = {target: ["comment"] for target in self._notify_targets(item, who)}
        self._dispatch(self._public(item, now), who, events, clean_text[:300])
        return self._public(item, now)
