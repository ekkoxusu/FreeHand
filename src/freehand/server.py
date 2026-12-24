"""`freehand web`: the sessions of this machine in a browser window, and what the desktop app shows.

A small HTTP server on the loopback interface, standard library only. It serves the page in web/ and a JSON API over
the same sessions the terminal interface uses (control.py runs them), with one stream of events per session
(server-sent events).

Whoever can call this API can run commands as you, so three things keep it to the person who started it:
- it listens on 127.0.0.1 only;
- every request needs the token made at startup. The address `freehand web` opens carries it once; the page keeps
  it in this origin's storage and sends it with each request. URLs the browser loads itself (images, PDFs,
  EventSource, downloads and the UI bootstrap) use short-lived, path-scoped tickets instead of the token;
- the Host header must be this server's own, so a foreign name that was pointed at 127.0.0.1 (DNS rebinding) is
  refused, and a request that changes something must come from this server's own page (Origin).
"""
from __future__ import annotations

import csv
import io
import hmac
import json
import os
import queue
import hashlib
import re
import secrets
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from freehand import (__version__, a2a, agui, attachments, bot_api, bots, connections, events, export, items, mcp,
                      modelicons, runners, schedules, session, ui, usercommands, workbench)
from freehand.control import IMAGES_MAX, ControlError, Controller, history
from freehand.html_preview import HTML_FILES, HTMLPreviews
from freehand.runtime import auth, providers
from freehand.runtime.agent import plan_signs

WEB = Path(__file__).resolve().parent / "web"
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
         ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
         ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".json": "application/json",
         ".wasm": "application/wasm", ".onnx": "application/octet-stream", ".txt": "text/plain; charset=utf-8",
         ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".map": "application/json"}
# The built React page in web/ (index.html + assets/). Read once at startup so a page is always paired with the API
# of the process that served it; missing files fall through to the API 404.
STATIC = {"/" + ("" if p.name == "index.html" else p.name): (p.read_bytes(), TYPES[p.suffix])
          for p in sorted(WEB.iterdir()) if p.suffix in TYPES}


def _static_file(path: str) -> tuple[bytes, str] | None:
    """A file of the page (including Vite's assets/ subfolder), contained within web/; None when there is none."""
    rel = path.lstrip("/") or "index.html"
    try:
        root = WEB.resolve()
        p = (root / rel).resolve()
        if p != root and root not in p.parents:
            return None
        if not p.is_file():
            return None
        kind = TYPES.get(p.suffix.lower())
        if not kind:
            return None
        return p.read_bytes(), kind
    except OSError:
        return None


def themed(page: bytes) -> bytes:
    """The page with the chosen theme already on it: the opening animation and the first paint come before the
    script that asks for the settings, and would otherwise be in the system's colours."""
    try:
        theme = session.load_settings().get("web_theme") or "dark"
    except Exception:  # noqa: BLE001 - keep the default when settings cannot be read
        theme = "dark"
    if theme not in ("light", "dark"):
        return re.sub(rb'(<html lang="(?:en|zh-CN|zh)")(?:\s+data-theme="[^"]*")?>', rb'\1>', page, count=1)
    return re.sub(
        rb'(<html lang="(?:en|zh-CN|zh)")(?:\s+data-theme="[^"]*")?>',
        rb'\1 data-theme="' + theme.encode() + rb'">',
        page,
        count=1,
    )


PING_S = 15.0                  # a comment line this often keeps an idle event stream open through proxies and sleeps
TICKET_TTL_S = 1800.0          # a short-lived, path-scoped ticket for URLs that cannot carry an Authorization header
TICKET_ROUTES = frozenset({"images", "queued-images", "file", "pdf", "events"})
BODY_MAX = 64_000_000          # a message may carry a few images
IMAGE_MAX = attachments.OUTPUT_MAX       # prepared attachments and local file previews
FILES_MAX = 20000              # files looked through for an @ mention
# what the page may change in config.json, and the values each takes (None: back to the default)
MAX_LISTED = 60                                   # projects in the sidebar, and sessions sent for each, at first
PICTURE = re.compile(r"\d{4}\.(png|jpg|gif|webp)")    # an image kept with a session (export.store_image)
# the page's own slash commands: a command file or skill of the same name does not take their place
PAGE_COMMANDS = ("new", "model", "effort", "diff", "undo", "rewind", "context", "rename", "export", "copy", "mcp",
                 "skills", "login", "settings", "help", "pin", "archive")
SETTINGS = {"show_thinking": (None, "titles", "full", "off"), "web_theme": (None, "system", "light", "dark"),
            "notify": (None, "bell", "system", "off"), "progress_updates": (None, False, True),
            "next_question": (None, False, True), "ui_tool": (None, False, True),
            "voice_input": (None, False, True)}
KEYS = {name: (f"{spec['label']} API key", spec["provider"], spec["api_key_env"])
        for name, spec in session.SERVICES.items() if spec.get("api_key_env")}


class ApiError(Exception):
    def __init__(self, status: int, message: str, code: str = "error", **extra: Any) -> None:
        super().__init__(message)
        self.status, self.payload = status, {"error": message, "code": code, **extra}


# A reply may point at a document, not launch a program. Unknown types can still be revealed or downloaded.
PREVIEW_FILES = {".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".tif", ".tiff", ".bmp", ".heic"}
OPEN_FILES = PREVIEW_FILES | {".txt", ".md", ".csv", ".tsv", ".json", ".log", ".rtf", ".docx", ".xlsx", ".pptx",
                              ".odt", ".ods", ".odp", ".svg"}
EDITOR_FILES = {".txt", ".md", ".markdown", ".json", ".jsonl", ".log", ".csv", ".tsv", ".yaml", ".yml", ".toml",
                ".ini", ".cfg", ".xml", ".svg", ".css", ".scss", ".less", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx",
                ".py", ".pyi", ".rb", ".go", ".rs", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".swift", ".kt",
                ".sh", ".bash", ".zsh", ".sql", ".r", ".vue", ".svelte"} | HTML_FILES
DOWNLOAD_MAX = 100_000_000
TEXT_PREVIEW_MAX = 2_000_000


def linked_file(c: Controller, raw: str) -> Path:
    """Use the session's actual cwd (also for No project), never the server's launch directory.

    Resolve symlinks before checking the same roots and registered Git worktrees used for reply images.
    A link in a reply is not permission to read or open unrelated files elsewhere on the machine.
    """
    if not isinstance(raw, str) or not raw or any(ord(ch) < 32 for ch in raw):
        raise ApiError(400, "That is not a local file path.")
    if raw.lower().startswith("file:"):
        try:
            url = urllib.parse.urlsplit(raw)
        except ValueError:
            raise ApiError(400, "That is not a local file path.") from None
        if url.netloc not in ("", "localhost") or not url.path.startswith("/"):
            raise ApiError(400, "That is not a local file path.")
        raw = url.path
        if os.name == "nt" and re.match(r"^/[a-zA-Z]:/", raw):
            raw = raw[1:]
    elif (re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:", raw)
          and not (os.name == "nt" and re.match(r"^[a-zA-Z]:[/\\]", raw))):
        raise ApiError(400, "That is not a local file path.")
    raw = urllib.parse.unquote(raw)
    if raw.startswith(("//", "\\")) or any(ord(ch) < 32 for ch in raw):
        raise ApiError(400, "That is not a local file path.")
    workdir = Path(c.agent.cfg.get("workdir") or c.cwd).expanduser().resolve()
    roots = {workdir, c.dir.resolve(), Path(tempfile.gettempdir()).resolve(), Path("/tmp").resolve()}
    try:
        path = Path(raw).expanduser()
        path = (path if path.is_absolute() else workdir / path).resolve()
        if (not any(path == r or r in path.parents for r in roots)
                and not workbench.in_related_worktree(workdir, path)):
            raise ApiError(404, "This file is outside the session's working directory, its Git worktrees, "
                           "and the session or temporary directories.")
        if not path.is_file():
            raise ApiError(404, "This file no longer exists, or is not a regular file.")
        return path
    except (OSError, ValueError, RuntimeError):
        raise ApiError(404, "This file could not be found or read.") from None


def linked_file_info(path: Path) -> dict[str, Any]:
    # The executable bit is not meaningful on Windows; the extension allowlist still applies there.
    can_open = path.suffix.lower() in OPEN_FILES and (os.name == "nt" or not os.access(path, os.X_OK))
    return {"path": str(path), "name": path.name, "can_open": can_open,
            "can_browse": path.suffix.lower() in HTML_FILES,
            "can_edit": path.suffix.lower() in EDITOR_FILES or path.name in ("Makefile", "Dockerfile"),
            "can_preview": can_open and sys.platform == "darwin" and path.suffix.lower() in PREVIEW_FILES,
            "reveal_label": "Show in Finder" if sys.platform == "darwin" else "Show in folder"}


def file_preview(path: Path) -> dict[str, Any]:
    """Only data; executable documents are served separately by HTMLPreviews."""
    info = linked_file_info(path)
    image = path.suffix.lower() in {".png", ".jpg", ".jpeg", ".gif", ".webp"}
    if path.suffix.lower() in {".docx", ".xlsx", ".pptx", ".odt", ".ods", ".odp", ".zip"}:
        raise ApiError(415, "This document type has no inline preview. "
                       "Download it or open it with an app instead.", file=info)
    if path.suffix.lower() == ".pdf":
        if path.stat().st_size > 30_000_000:
            raise ApiError(413, "PDF preview is limited to 30 MB. Use Download or Open in app.", file=info)
        with path.open("rb") as stream:
            if not stream.read(5).startswith(b"%PDF-"):
                raise ApiError(415, "This file does not look like a PDF.", file=info)
        return {**info, "kind": "pdf", "size": path.stat().st_size}
    limit = IMAGE_MAX if image else TEXT_PREVIEW_MAX
    try:
        size = path.stat().st_size
        if size > limit:
            raise ApiError(413, f"This file is too large to preview (limit {limit // 1_000_000} MB). "
                           "Download it or open it with an app instead.", file=info)
        if image:
            return {**info, "kind": "image", "size": size}
        with path.open("rb") as f:
            data = f.read(limit + 1)
        if len(data) > limit:
            raise ApiError(413, "This file grew beyond the preview limit. Download it instead.", file=info)
        text = data.decode("utf-8-sig")
        if any(ord(c) < 32 and c not in "\n\r\t\f" for c in text):
            raise ValueError
    except (UnicodeError, ValueError):
        raise ApiError(415, "This is a binary file or not UTF-8 text. "
                       "Download it or open it with an app instead.", file=info) from None
    except OSError:
        raise ApiError(404, "This file could not be found or read.") from None
    if path.suffix.lower() in (".csv", ".tsv"):
        try:
            reader = csv.reader(io.StringIO(text), delimiter="\t" if path.suffix.lower() == ".tsv" else ",")
            rows = []
            for row in reader:
                rows.append(row[:100])
                if len(rows) > 1000:
                    break
        except csv.Error:
            raise ApiError(415, "The CSV could not be parsed.", file=info) from None
        return {**info, "kind": "csv", "size": len(data), "rows": rows[:1000], "cut": len(rows) > 1000}
    return {**info, "kind": "html" if info["can_browse"] else "text", "size": len(data), "text": text}


def linked_file_action(path: Path, action: str, *, browser_url: str = "", editor: str = "code") -> None:
    info = linked_file_info(path)
    if action not in ("open", "reveal", "preview", "browser", "editor"):
        raise ApiError(400, "Unknown file action.")
    if action == "open" and not info["can_open"]:
        raise ApiError(415, "This type of file is not opened automatically. Use Show in folder or Download instead.")
    if action == "preview" and not info["can_preview"]:
        raise ApiError(415, "Preview is available for PDFs and images on macOS.")
    if action == "browser" and (not info["can_browse"] or not browser_url):
        raise ApiError(415, "Open in browser is available for HTML pages.")
    if action == "editor" and (not info["can_edit"] or editor not in ("code", "cursor", "windsurf", "zed")):
        raise ApiError(415, "Choose a supported editor and a text or code file.")
    target = browser_url if action == "browser" else str(path)
    if action == "editor":
        apps = {"code": "Visual Studio Code", "cursor": "Cursor", "windsurf": "Windsurf", "zed": "Zed"}
        # GUI installations on macOS need not install the optional shell command.
        args = ["/usr/bin/open", "-a", apps[editor], str(path)] if sys.platform == "darwin" else [editor, str(path)]
    elif sys.platform == "darwin":
        args = ["/usr/bin/open", *({"reveal": ["-R"], "preview": ["-a", "Preview"]}.get(action, [])), target]
    elif sys.platform == "win32":
        args = ["explorer.exe", "/select,", str(path)]
    else:
        args = ["xdg-open", str(path.parent) if action == "reveal" else target]
    try:
        if sys.platform == "win32" and action in ("open", "browser"):
            os.startfile(target)
            return
        # Paths are absolute, separate argv entries: spaces, quotes and shell syntax are just filename characters.
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=10)
        if result.returncode:
            raise ApiError(409, "The system could not open this file. Check that a suitable application is installed.")
    except (OSError, subprocess.TimeoutExpired):
        raise ApiError(409, "The system could not open this file. Use Download or Copy path instead.") from None


class Hub:
    """What one server process holds: the token, the folder it was started in, and the sessions it has open."""

    def __init__(self, cwd: Path) -> None:
        self.cwd = cwd.resolve()
        # Optional stable token (env or config.json) so AG-UI clients keep one address across restarts; default random.
        fixed = os.environ.get("FREEHAND_WEB_TOKEN") or session.load_settings().get("web_token")
        fixed = fixed.strip() if isinstance(fixed, str) else ""
        self.token = fixed or secrets.token_urlsafe(24)
        self.tickets: dict[str, tuple[str, float]] = {}
        self.controllers: dict[str, Controller] = {}
        self.agui_threads: dict[str, str] = {}       # AG-UI threadId -> FreeHand session id (when different)
        self.lock = threading.Lock()
        self._signin_lock = threading.Lock()
        self.signin: dict[str, Any] = {}             # the ChatGPT sign-in under way, if any: its address, how it ended
        self.build = ""                              # set by a background server (daemon.py), for its client
        self.active = time.time()                    # the last request: a background server ends once idle
        self.workbench = workbench.Workbench(self)
        self.html_previews = HTMLPreviews()
        self.on_shutdown: Any = None                 # a background server: how /api/shutdown stops it
        self.bot_api = bot_api.BotAPI(self)
        self.a2a = self.bot_api.a2a
        self.scheduler = self.bot_api.scheduler
        self.runners = runners.RunnerManager()
        self.items = items.ItemsService(notify=self._notify_item)
        self.events = events.EventService(self)
        self._closed = False

    def _notify_item(self, bot_id: str, actor: str, item: dict[str, Any], event: str, detail: str) -> None:
        """Route an item change into another bot's A2A inbox without waking or auto-running it."""
        sender = None
        if actor and actor != items.OWNER and bots.find_bot(actor) is not None:
            sender = actor
        if not sender or sender == bot_id:
            candidates = [b["id"] for b in bots.list_bots() if b["id"] != bot_id]
            sender = "default" if "default" in candidates else (candidates[0] if candidates else None)
        if not sender:
            raise RuntimeError(f"no sender bot is available to notify {bot_id!r}")
        subject = f"Item {item.get('id')} ({item.get('status')}): {item.get('title')}"[:200]
        lines = [
            f"[Items/任务板] {item.get('id')} · {item.get('status')} · {event}",
            f"Title: {item.get('title')}",
            f"Status: {item.get('status')}",
            f"Assignee: {item.get('assignee') or '-'}",
        ]
        if detail:
            lines.append(str(detail)[:500])
        self.a2a.notify_message(sender, bot_id, subject=subject, body="\n".join(lines),
                                thread_id=f"item-{item.get('id')}")

    def bot_settings(self) -> dict[str, Any]:
        return self.bot_api.settings()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self.bot_api.close()

    def run_bot_turn(self, bot_id: str, session_id: str, text: str) -> str:
        return self.bot_api.run_bot_turn(bot_id, session_id, text)

    def run_schedule(self, bot_id: str, session_id: str, prompt: str) -> tuple[str, str]:
        return self.bot_api.run_schedule(bot_id, session_id, prompt)

    def _run_controller(self, session_id: str, text: str, timeout: float | None = None) -> tuple[str, str, str]:
        return self.bot_api._run_controller(session_id, text, timeout=timeout)

    # ---- primary session & worker session dispatch -------------------------------------------------------------- #
    def ensure_primary_session(self, bot_id: str) -> str:
        """Ensure *bot_id* has a valid, non-archived primary session and return its session id."""
        bot_info = bots.get_bot(bot_id)
        with self.lock:
            existing = bot_info.get("primary_session_id")
            if existing:
                d = session.sessions_dir() / str(existing)
                if d.is_dir() and (d / "session.json").is_file():
                    try:
                        info = session.info(d)
                    except Exception:  # noqa: BLE001
                        info = {}
                    if not info.get("archived"):
                        if info.get("role") != "primary":
                            session.update_info(d, {"role": "primary"})
                        return str(existing)
            ws = bots.workspace(bot_info)
            bot_name = bot_info.get("name") or bot_id
            d = session.create(ws, interactive=True, web=True, bot=bot_id, role="primary",
                               title=f"{bot_name} 主会话")
            c = Controller(d, Path(session.info(d)["cwd"]))
            self.controllers[d.name] = c
            self.wire_controller(c)
            bots.set_primary_session(bot_id, d.name)
            return d.name

    def reset_primary_session(self, bot_id: str) -> str:
        """Archive the current primary session (preserving history) and create a fresh one."""
        bot_info = bots.get_bot(bot_id)
        old_id = bot_info.get("primary_session_id")
        if old_id:
            d = session.sessions_dir() / str(old_id)
            if d.is_dir() and (d / "session.json").is_file():
                c = self.controllers.get(str(old_id))
                if c and c.busy:
                    raise ApiError(409, "The primary session is currently running; stop it before resetting.")
                session.update_info(d, {"role": "archived_primary", "archived": True, "pinned": None})
                if c:
                    c.emit({"type": "flags", "state": c.state()})
        bots.set_primary_session(bot_id, None)
        return self.ensure_primary_session(bot_id)

    def _is_primary_session(self, sid: str) -> bool:
        for b in bots.list_bots():
            if b.get("primary_session_id") == sid:
                return True
        return False

    def _notify_parent_session(self, parent_id: str, worker_id: str, title: str,
                               status: str, error: str, reply: str) -> None:
        if self._closed or not parent_id:
            return
        try:
            parent_dir = session.sessions_dir() / parent_id
            if not parent_dir.is_dir():
                return
            c = self.controller(parent_id)
            self.wire_controller(c)
            snippet = (reply or "").strip()
            if len(snippet) > 4000:
                snippet = snippet[:4000] + "\n…[truncated]"
            if status == "ok":
                body = (
                    f"[工作会话已完成 / Worker session done]\n"
                    f"- session_id: `{worker_id}`\n"
                    f"- title: {title}\n"
                    f"- result:\n{snippet or '(no text reply)'}\n\n"
                    f"请简明地向用户汇报该工作会话的执行结果（如需继续跟进，可用 `session_read` 或 `session_send`）。"
                )
            else:
                body = (
                    f"[工作会话失败 / Worker session failed]\n"
                    f"- session_id: `{worker_id}`\n"
                    f"- title: {title}\n"
                    f"- status: {status}\n"
                    f"- error: {error or 'unknown error'}\n"
                    f"- partial_output:\n{snippet or '(none)'}\n\n"
                    f"请向用户说明失败原因及后续建议。"
                )
            c.send(body, mode="queue")
        except Exception:  # noqa: BLE001
            pass

    def dispatch_session(self, bot_id: str, parent_session_id: str | None, *, task: str, title: str = "",
                         cwd: str | None = None, worktree: Any = None, wait: bool = False,
                         timeout_s: float | None = None, notify_parent: bool = True) -> dict[str, Any]:
        """Spawn a new FreeHand worker session for *bot_id* and execute *task* in it."""
        clean_task = str(task or "").strip()
        if not clean_task:
            raise ApiError(400, "task is required.")
        bot_info = bots.get_bot(bot_id)
        parent_id = str(parent_session_id or "").strip() or self.ensure_primary_session(bot_id)
        parent_dir = session.sessions_dir() / parent_id
        if parent_dir.is_dir() and (parent_dir / "session.json").is_file():
            try:
                pinfo = session.info(parent_dir)
            except Exception:  # noqa: BLE001
                pinfo = {}
            if pinfo.get("role") == "worker":
                raise ApiError(400, "Worker sessions cannot dispatch nested worker sessions; "
                               "report back to the primary session instead.")

        target_cwd: Path | None = None
        if cwd and str(cwd).strip():
            target_cwd = self.folder(cwd)
        else:
            target_cwd = bots.workspace(bot_info)

        clean_title = " ".join(str(title or "").split())[:120]
        if not clean_title:
            first_line = clean_task.splitlines()[0].strip()
            clean_title = (first_line[:56] + "…") if len(first_line) > 56 else first_line

        if worktree and target_cwd is not None:
            if not isinstance(worktree, dict):
                raise ApiError(400, "Invalid worktree.")
            from freehand import gitflow
            base = str(worktree.get("base") or "")
            wt_target = gitflow.new_worktree(target_cwd, worktree.get("branch"), base)
            d = session.create(wt_target, interactive=True,
                               worktree={"project": target_cwd, "branch": worktree["branch"], "base": base},
                               web=True, bot=bot_id, role="worker", parent_session_id=parent_id,
                               dispatch_task=clean_task[:500], title=clean_title)
        else:
            d = session.create(target_cwd, interactive=True, web=True, bot=bot_id, role="worker",
                               parent_session_id=parent_id, dispatch_task=clean_task[:500], title=clean_title)

        with self.lock:
            c = Controller(d, Path(session.info(d)["cwd"]))
            self.controllers[d.name] = c
            self.wire_controller(c)

        worker_id = d.name
        max_timeout = self.bot_settings()["schedule_timeout_s"]
        timeout = min(float(timeout_s), max_timeout) if timeout_s is not None else max_timeout
        result_box: dict[str, Any] = {"status": "running", "error": "", "reply": ""}

        def _run() -> None:
            status, error, reply = "failed", "error", ""
            try:
                status, error, reply = self._run_controller(worker_id, clean_task, timeout=timeout)
            except Exception as exc:  # noqa: BLE001
                status, error, reply = "failed", f"{exc.__class__.__name__}: {exc}", ""
            dispatch_state = "done" if status == "ok" else "error"
            try:
                session.update_info(d, {"dispatch_status": dispatch_state})
                c.emit({"type": "flags", "state": c.state()})
            except Exception:  # noqa: BLE001
                pass
            result_box.update(status=dispatch_state, error=error, reply=reply)
            if notify_parent and not wait:
                self._notify_parent_session(parent_id, worker_id, clean_title, status, error, reply)

        t = threading.Thread(target=_run, name=f"worker-dispatch-{worker_id}", daemon=True)
        t.start()

        if wait:
            t.join(timeout + 10)
            return {"session_id": worker_id, "parent_session_id": parent_id, "title": clean_title,
                    "cwd": str(Path(session.info(d)["cwd"])), "status": result_box["status"],
                    "error": result_box["error"], "reply": result_box["reply"]}

        return {"session_id": worker_id, "parent_session_id": parent_id, "title": clean_title,
                "cwd": str(Path(session.info(d)["cwd"])), "status": "running", "notify_parent": bool(notify_parent)}

    def list_dispatched_sessions(self, bot_id: str, parent_session_id: str | None = None) -> list[dict[str, Any]]:
        bots.get_bot(bot_id)
        found = self.listed_sessions()
        rows = []
        for s in found:
            if (s.get("bot") or "default") != bot_id:
                continue
            if s.get("role") != "worker":
                continue
            if parent_session_id and s.get("parent_session_id") != parent_session_id:
                continue
            rows.append(self.row(s))
        return rows

    def read_session_summary(self, sid: str, limit: int = 12) -> dict[str, Any]:
        c = self.controller(sid)
        info = session.info(c.dir)
        hist = history(c.dir)
        msgs = [h for h in hist if h.get("type") in ("user", "assistant")]
        recent = [{"role": h["type"], "text": str(h.get("text") or "")[:3000]}
                  for h in msgs[-max(1, min(limit, 50)):]]
        replies = [h.get("text") or "" for h in hist if h.get("type") == "assistant" and h.get("text")]
        return {"session_id": sid, "title": info.get("title") or "", "bot": info.get("bot") or "default",
                "role": info.get("role") or "normal", "parent_session_id": info.get("parent_session_id"),
                "dispatch_status": info.get("dispatch_status"), "dispatch_task": info.get("dispatch_task") or "",
                "busy": bool(c.busy or c.elsewhere), "cwd": info.get("cwd") or "",
                "latest_reply": (replies[-1] if replies else "")[:4000], "messages": recent}

    def send_to_worker_session(self, sid: str, text: str, mode: str = "queue") -> dict[str, Any]:
        clean = str(text or "").strip()
        if not clean:
            raise ApiError(400, "text is required.")
        if mode not in ("steer", "queue"):
            raise ApiError(400, "mode must be steer or queue.")
        c = self.controller(sid)
        self.wire_controller(c)
        info = session.info(c.dir)
        if info.get("role") == "worker":
            session.update_info(c.dir, {"dispatch_status": "running"})
        res = c.send(clean, mode=mode)
        return {"session_id": sid, "result": res, "busy": bool(c.busy)}

    def issue_ticket(self, scope: str, held: str = "") -> str:
        """A value for one GET scope, so an image/PDF/EventSource URL does not have to carry the session token.

        *held* is the ticket the page already has for this scope. While it is still good it is given more time
        rather than replaced, so the URLs the page built with it (an image not loaded yet, the event stream when it
        reconnects) stay good for as long as the page is open, and run out once it stops asking."""
        with self.lock:
            now = time.time()
            self.tickets = {value: item for value, item in self.tickets.items() if item[1] > now}
            ticket = held if held and self.tickets.get(held, ("", 0.0))[0] == scope else secrets.token_urlsafe(24)
            self.tickets[ticket] = (scope, now + TICKET_TTL_S)
        return ticket

    def ticket_allows(self, ticket: str, path: str) -> bool:
        with self.lock:
            item = self.tickets.get(ticket)
            if not item or item[1] <= time.time():
                self.tickets.pop(ticket, None)
                return False
            scope = item[0]
        if scope == "/api/workbench/bootstrap.js":
            return path == scope
        if scope.startswith("/api/sessions/") and scope.endswith("/") and path.startswith(scope):
            # A ticket that ends up in a copied image URL must not read the whole session.
            return path[len(scope):].split("/", 1)[0] in TICKET_ROUTES
        if re.fullmatch(r"/api/bots/[A-Za-z0-9-]+/avatar", scope):
            return path == scope
        return False

    def avatar_url(self, bot_id: str) -> str | None:
        return self.bot_api.avatar_url(bot_id)

    def busy(self) -> bool:
        with self.lock:
            return any(c.busy for c in self.controllers.values())

    def idle_for(self) -> float:
        """How long nothing has run and no page has been open (0 while either)."""
        with self.lock:
            watched = any(c.listeners for c in self.controllers.values())
        if self.busy() or watched or self.workbench.terminals_running():
            self.active = time.time()
            return 0.0
        return time.time() - self.active

    def folder(self, raw: Any) -> Path:
        path = Path(str(raw)).expanduser() if raw else self.cwd
        if not path.exists():
            raise ApiError(400, f"{path} does not exist.")
        if not path.is_dir():
            raise ApiError(400, f"{path} is not a folder.")
        return path.resolve()

    def location(self, data: dict[str, Any]) -> Path | None:
        """An explicit No project selection is different from omitting cwd (the server's launch folder)."""
        if data.get("no_project") in (True, "1") or ("project" in data and data["project"] is None):
            return None
        return self.folder(data.get("cwd"))

    def wire_controller(self, c: Controller) -> Controller:
        """Apply the server's ui_tool setting (and matching prompt) to a controller the web server owns."""
        try:
            c.agent.cfg["ui_tool"] = bool(session.ui_tool_enabled(c.dir))
            c.agent.load_prompt()
        except Exception:  # noqa: BLE001  (a broken prompt/config must not break opening a session)
            pass
        return c

    def controller(self, sid: str) -> Controller:
        with self.lock:
            if sid not in self.controllers:
                d = session.sessions_dir() / sid
                if "/" in sid or sid in (".", "..") or not (d / "session.json").is_file():
                    raise ApiError(404, "No such session.")
                c = Controller(d, Path(session.info(d).get("cwd") or self.cwd))
                self.controllers[sid] = c
                self.wire_controller(c)
            return self.controllers[sid]

    def listed_sessions(self) -> list[dict[str, Any]]:
        found = session.all_sessions()
        known = {s["id"] for s in found}
        with self.lock:                     # a first message being set up (snapshot, files) is not on disk yet
            starting = [c for c in self.controllers.values() if c.busy and c.dir.name not in known]
        for c in starting:
            s = session.info(c.dir)
            if s:
                found.append({**s, "asked": c.asked_at or s["asked"]})
                known.add(c.dir.name)
        # Primary and dispatched worker sessions are always visible even before their first recorded turn.
        sroot = session.sessions_dir()
        if sroot.is_dir():
            for d in sroot.iterdir():
                if d.name in known or not d.is_dir() or not (d / "session.json").is_file():
                    continue
                try:
                    raw = json.loads((d / "session.json").read_text(encoding="utf-8"))
                except Exception:  # noqa: BLE001
                    continue
                if raw.get("role") in ("primary", "worker"):
                    s = session.info(d)
                    if s:
                        found.append(s)
                        known.add(d.name)
        found.sort(key=lambda s: s["asked"], reverse=True)
        return found

    def projects(self, cwd: Path | None, limit: int = MAX_LISTED, every: Any = (),
                 found: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
        """The sidebar's projects, each a folder with its sessions: every folder an interactive session was started
        in and every folder added by hand, less the ones taken off the list. *cwd*, the folder being looked at, is
        always there. Folders with sessions come first, the one written to last at the top (a session that is working
        does not move it), then folders without a session yet. The first *limit* projects are listed, each with its
        first MAX_LISTED sessions, or all of them for a folder in *every* (the page asked for them); pinned sessions
        come first in their project, and archived ones are left out (search finds them)."""
        saved = session.load_settings().get("web_projects") or {}
        rows: dict[str, list[dict[str, Any]]] = {}
        found = self.listed_sessions() if found is None else found
        archived: dict[str, int] = {}
        for s in found:
            folder = session.project_path(s)
            if s.get("interactive") and folder:          # a worktree's conversations are listed under its project
                if s.get("archived"):
                    archived[folder] = archived.get(folder, 0) + 1
                    rows.setdefault(folder, [])
                    continue
                rows.setdefault(folder, []).append(self.row(s))
        for listed in rows.values():
            listed.sort(key=lambda r: not r["pinned"])         # stable: pinned first, each part newest first
        fresh = [p for p in dict.fromkeys(([str(cwd)] if cwd else []) + list(reversed(saved.get("added") or [])))
                 if p not in rows and Path(p).is_dir()]
        hidden = set(saved.get("hidden") or []) - {str(cwd)}
        every = set(every)
        shown = [p for p in list(rows) + fresh if p not in hidden]
        # two folders of one name (~/a/proj, ~/b/proj) read as two "proj": the one above tells them apart
        names = [Path(p).name or p for p in shown]
        twice = {n for n in names if names.count(n) > 1}
        return [{"path": p, "name": f"{Path(p).parent.name}/{n}" if n in twice and Path(p).parent.name else n,
                 "missing": not Path(p).is_dir(),
                 "sessions": rows.get(p, []) if p in every else rows.get(p, [])[:MAX_LISTED],
                 "count": len(rows.get(p, [])), "archived": archived.get(p, 0)}
                for p, n in list(zip(shown, names))[:max(limit, 1)]]

    def get_deploy_target(self, sid: str) -> dict[str, Any]:
        c = self.controller(sid)
        info = session.info(c.dir)
        target = info.get("deploy_target")
        if not isinstance(target, dict):
            return {"deploy_target": None, "last_deploy": info.get("last_deploy")}
        enriched = dict(target)
        rid = str(target.get("runner_id") or "").strip()
        if rid:
            matched = next((r for r in self.runners.list_runners() if r["id"] == rid), None)
            if matched:
                enriched["runner_name"] = matched["name"]
                enriched["online"] = matched["online"]
                enriched["capabilities"] = matched.get("capabilities") or {}
            else:
                enriched["online"] = False
        return {"deploy_target": enriched, "last_deploy": info.get("last_deploy")}

    def set_deploy_target(self, sid: str, data: dict[str, Any]) -> dict[str, Any]:
        c = self.controller(sid)
        if data.get("clear") is True or (not str(data.get("runner_id") or "").strip()):
            session.update_info(c.dir, {"deploy_target": None})
            c.emit({"type": "flags", "state": c.state()})
            return self.get_deploy_target(sid)
        rid = str(data.get("runner_id") or "").strip()
        matched = next((r for r in self.runners.list_runners() if r["id"] == rid), None)
        if not matched:
            raise ApiError(404, f"Unknown runner {rid!r}.")
        target = {
            "runner_id": rid,
            "runner_name": matched["name"],
            **{
                k: str(data[k]).strip()
                for k in ("local_path", "repo_url", "branch", "project_name", "compose_file",
                          "dockerfile", "image", "container", "port_map", "health_url")
                if data.get(k) and str(data[k]).strip()
            },
        }
        session.update_info(c.dir, {"deploy_target": target})
        c.emit({"type": "flags", "state": c.state()})
        return self.get_deploy_target(sid)

    def deploy_session_target(self, sid: str, overrides: dict[str, Any] | None = None) -> dict[str, Any]:
        c = self.controller(sid)
        info = session.info(c.dir)
        bound = info.get("deploy_target") if isinstance(info.get("deploy_target"), dict) else {}
        merged = {**bound, **{k: v for k, v in (overrides or {}).items() if v not in (None, "")}}
        rid = str(merged.get("runner_id") or "").strip()
        if not rid:
            online = [{"id": r["id"], "name": r["name"], "os": (r.get("capabilities") or {}).get("os")}
                      for r in self.runners.list_runners() if r["online"]]
            raise ApiError(400, f"No deploy target bound to this session. Online runners: {json.dumps(online, ensure_ascii=False)}")
        params = {
            k: str(merged[k]).strip()
            for k in ("repo_url", "branch", "local_path", "project_name", "compose_file",
                      "dockerfile", "image", "container", "port_map", "health_url")
            if merged.get(k) and str(merged[k]).strip()
        }
        if not params.get("repo_url") and not params.get("local_path"):
            raise ApiError(400, "Provide repo_url or local_path in the session deploy target.")
        job = self.runners.enqueue_job(rid, "deploy", params)
        session.update_info(c.dir, {
            "last_deploy": {
                "job_id": job["id"],
                "runner_id": rid,
                "runner_name": job.get("runner_name") or rid,
                "time": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
            }
        })
        return {"job": job, **self.get_deploy_target(sid)}

    def row(self, s: dict[str, Any]) -> dict[str, Any]:
        """A session as the sidebar lists it."""
        c = self.controllers.get(s["id"])
        folder = session.project_path(s)
        return {"id": s["id"], "title": s.get("title") or "", "updated": s["updated"], "asked": s["asked"],
                "bot": s.get("bot") or "default",
                "role": s.get("role") or "normal",
                "parent_session_id": s.get("parent_session_id") or None,
                "dispatch_status": s.get("dispatch_status") or None,
                "dispatch_task": s.get("dispatch_task") or "",
                "project": Path(folder).name if folder else "No project",
                "branch": (s.get("worktree") or {}).get("branch") or "",
                "calls": s.get("turns", 0), "busy": bool(c and (c.busy or c.elsewhere)),
                "pinned": bool(s.get("pinned")), "archived": bool(s.get("archived"))}

    def flag(self, sid: str, name: str, on: bool) -> None:
        """Pin a session to the top of its project, or archive it out of the list (search still finds it). Kept in
        its session.json, as its title is."""
        c = self.controller(sid)
        path = c.dir / "session.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        if on:
            data[name] = True
        else:
            data.pop(name, None)
        if name == "archived" and on:
            data.pop("pinned", None)                         # an archived session is out of the list, pins too
        session._atomic_write_json(path, data)
        c.emit({"type": "flags", "state": c.state()})       # the other tabs

    def search(self, q: str, limit: int = 40) -> list[dict[str, Any]]:
        """The sessions whose name, project or conversation (the person's messages and the replies) has *q* in it,
        newest first, with the line it is in: the sidebar's search, which otherwise only sees the names it lists.
        Archived sessions are found too, and say so."""
        needle = q.strip().lower()
        if not needle:
            return []
        hits: list[dict[str, Any]] = []
        for s in session.all_sessions():
            if not (s.get("interactive") and s.get("cwd")):
                continue
            title = s.get("title") or ""
            line = ""
            project = self.row(s)["project"]
            if needle not in title.lower() and needle not in project.lower():
                d = session.sessions_dir() / s["id"]
                try:
                    raw = (d / "log" / "journal.jsonl").read_text(encoding="utf-8", errors="replace")
                except OSError:
                    continue
                if needle not in raw.lower():                   # most sessions are passed over without parsing
                    continue
                said = (e.get("text") or "" for e in export.timeline(d) if e["kind"] in ("user", "assistant"))
                line = next((ln.strip() for text in said for ln in text.splitlines() if needle in ln.lower()), "")
                if not line:
                    continue                                    # only in commands or their output
                at = line.lower().index(needle)
                line = ("…" if at > 40 else "") + line[max(0, at - 40):at + 80]
            hits.append({**self.row(s), "line": line})
            if len(hits) >= limit:
                break
        return hits

    def list_project(self, raw: Any, listed: bool) -> str:
        """Put a folder on the sidebar's list of projects, or take it off. Its sessions are not touched."""
        path = str(self.folder(raw)) if listed else str(raw or "")
        if not path:
            raise ApiError(400, "Which folder?")
        saved = session.load_settings().get("web_projects") or {}
        added = [p for p in saved.get("added") or [] if p != path]
        hidden = [p for p in saved.get("hidden") or [] if p != path]
        session.save_setting("web_projects", {"added": added + [path] if listed else added,
                                              "hidden": hidden if listed else hidden + [path]})
        return path

    def found_projects(self, q: str, cwd: Path | None) -> list[dict[str, Any]]:
        """The sidebar's projects whose folder name has *q* in it, for the search to offer them."""
        needle = q.strip().lower()
        if not needle:
            return []
        return [{"path": p["path"], "name": p["name"], "count": p["count"]}
                for p in self.projects(cwd, limit=10**6) if needle in p["name"].lower() and not p["missing"]][:10]

    def overview(self, cwd: Path | None, limit: int = MAX_LISTED, every: Any = ()) -> dict[str, Any]:
        found = self.listed_sessions()
        projects = self.projects(cwd, limit=10**6, every=every, found=found)
        listed = {p["path"] for p in projects}           # a project taken off the sidebar takes its pins with it
        loose = [s for s in found if s.get("interactive") and session.project_path(s) is None]
        archived = sum(bool(s.get("archived")) for s in loose)
        loose = sorted((self.row(s) for s in loose if not s.get("archived")), key=lambda r: not r["pinned"])
        no_project = {"path": None, "name": "No project", "missing": False,
                      "sessions": loose if None in every else loose[:MAX_LISTED],
                      "count": len(loose), "archived": archived}
        # every pinned conversation, from any project or none, also above both lists: newest first, as found is
        pinned = [self.row(s) for s in found if s.get("interactive") and s.get("pinned") and not s.get("archived")
                  and (session.project_path(s) is None or session.project_path(s) in listed)]
        total, projects = len(projects), projects[:max(limit, 1)]
        rows = next((p["sessions"] for p in projects if p["path"] == str(cwd)), []) if cwd else no_project["sessions"]
        settings = session.load_settings()
        fresh = session.new_config(cwd or self.cwd, interactive=True)
        bot_rows = self.bot_api.overview_rows(found)
        return {"version": __version__, "message_modes": ["steer", "queue"],
                "bots": bot_rows,
                "cwd": str(cwd) if cwd else None, "no_project": no_project,
                "home": str(Path.home()), "sessions": rows,
                "image_input_max": attachments.INPUT_MAX, "image_max_bytes": attachments.budget(fresh),
                "model": fresh.get("model"), "reasoning_effort": fresh.get("reasoning_effort"),
                "models_scope": ui.models_scope(fresh), "service": ui.service_text(fresh),
                "connection": fresh.get("connection_id") or "current",
                # An open conversation can still use a different connection from the new-session default.
                "connection_names": {cid: profile["name"] for cid, profile in settings.get("connections", {}).items()
                                     if isinstance(profile, dict) and isinstance(profile.get("name"), str)},
                "projects": projects, "projects_total": total, "pinned": pinned,
                "trust": session.trust(cwd) if cwd else None, "project": session.project_key(cwd) if cwd else None,
                "efforts": session.model_efforts(fresh), "default_efforts": list(ui.EFFORTS),
                "theme": settings.get("web_theme") or "dark",
                # not set, the page shows thoughts as text (the terminal, short of room, shows their titles); the
                # work of a turn is folded into one line either way
                "show_thinking": settings.get("show_thinking") or "full",
                "ready": self.ready(settings), "git": bool(cwd and session.git_root(cwd) is not None)}

    def ready(self, settings: dict[str, Any]) -> bool:
        """Whether a new session would have something to sign its requests with."""
        cfg = {k: settings.get(k) for k in ("provider", "api_base", "api_key_env", "auth")}
        if settings.get("gateway"):
            return True
        if settings.get("active_connection"):
            from freehand import connections
            return connections.credential(settings)["ready"]
        return session.credentials_problem({k: v for k, v in cfg.items() if v is not None}) is None

    def credentials(self) -> list[dict[str, Any]]:
        """Every credential Freehand could use; never the credentials themselves."""
        store = auth.Store()
        acct = store.active() or {}
        signed_in = bool(acct.get("refresh_token"))
        rows = [{"id": "chatgpt", "label": "ChatGPT", "present": signed_in, "source": "sign-in" if signed_in else "",
                 "detail": str(acct.get("email") or acct.get("plan") or "") if signed_in else "", "primary": True}]
        rows[0]["name"] = "ChatGPT"
        from freehand.runtime import copilot
        ready = copilot.ready()
        rows.append({"id": "copilot", "name": "GitHub Copilot", "label": "GitHub Copilot",
                     "present": ready, "source": "sign-in" if ready else "",
                     "detail": copilot.cached_status().get("login", ""), "provider": providers.COPILOT,
                     "primary": True})
        saved = store.api_keys()
        for name, (label, prov, env) in KEYS.items():
            source = "environment" if os.environ.get(env) else "saved" if saved.get(env) else ""
            rows.append({"id": name, "label": label, "name": session.SERVICES[name]["label"], "present": bool(source),
                         "source": source, "detail": env, "provider": prov,
                         "primary": name in ("openai", "anthropic")})
        google = auth.google_problem() is None                  # Vertex AI: the Google Cloud sign-in, no key
        for name, spec in session.SERVICES.items():
            if spec.get("auth") == "google":
                rows.append({"id": name, "label": spec["label"], "name": spec["label"], "present": google,
                             "source": "sign-in" if google else "", "detail": "Google Cloud sign-in",
                             "provider": spec["provider"], "primary": False})
        return rows

    @staticmethod
    def current_service(s: dict[str, Any]) -> str | None:
        """Which row of credentials() new sessions use: None for a gateway or an endpoint of the person's own."""
        if s.get("gateway"):
            return None
        name = str(s.get("provider") or providers.RESPONSES)
        try:
            own = providers.get(name).api_base.rstrip("/")
        except Exception:                       # a provider this version does not know: not one of the rows
            return None
        base = str(s.get("api_base") or own).rstrip("/")
        if name == providers.COPILOT:
            return "copilot"
        if name == providers.RESPONSES and base == own:
            return "chatgpt" if plan_signs(s) else "openai"
        return session.service_of(name, base)

    def settings(self, cwd: Path | None) -> dict[str, Any]:
        """What the settings panel shows: credentials, the defaults of new sessions, MCP servers, skills."""
        from freehand import connections
        s = session.load_settings()
        user = session.user_file()
        return {"credentials": self.credentials(),
                "signin": {k: self.signin.get(k) for k in ("url", "error", "done", "code", "service")},
                "provider": s.get("provider") or providers.RESPONSES,
                "model": session.new_config(cwd or self.cwd, interactive=True).get("model"),
                "current": self.current_service(s),
                "gateway": bool(s.get("gateway")), "api_base": s.get("api_base"),
                "connection_name": (s.get("connections", {}).get(s.get("active_connection")) or {}).get("name"),
                "connection_credential": connections.credential(s),
                "values": {k: s.get(k) for k in SETTINGS},
                "mcp": [{"name": n, "target": mcp.describe(spec), "kind": "url" if spec.get("url") else "command"}
                        for n, spec in mcp.servers(s).items()],
                "skills": session.skills(cwd or auth.home(), project=cwd is not None and session.trust(cwd) is True),
                "instructions": str(user) if user else None, "home": str(auth.home()), "version": __version__,
                "paths": {"config": str(session.settings_path()), "sessions": str(session.sessions_dir())}}

    def save_key(self, service: str, key: str, make_default: bool = False) -> None:
        """An API key typed into the page: kept in auth.json like `freehand login <service>` keeps it. The only
        credential there is (or when *make_default* is set) becomes what new sessions use."""
        if service not in KEYS or not key.strip():
            raise ApiError(400, "No key was given.")
        _, provider, env = KEYS[service]
        store = auth.Store()
        from freehand.runtime import copilot
        others = store.has_login() or copilot.ready() or any(providers.api_key(v[2]) for v in KEYS.values())
        preset = self.preset(service) if make_default or not others else None
        store.set_api_key(env, key.strip())
        if preset is not None:
            session.set_default_provider(provider, preset)

    def use_service(self, service: str) -> None:
        """Make an already-configured built-in service (or chatgpt) the default for new sessions."""
        if service == "copilot":
            session.set_default_provider(providers.COPILOT)
            return
        if service == "chatgpt":
            session.set_default_provider(providers.RESPONSES, self.preset(service))
            return
        if service not in KEYS:
            raise ApiError(400, f"Unknown service {service!r}.")
        session.set_default_provider(KEYS[service][1], self.preset(service))

    @staticmethod
    def preset(service: str) -> dict[str, Any]:
        """The settings that pick *service* out of the others on its provider. The sign-in and an OpenAI key share
        one provider, and auth says which of the two signs (without it the sign-in always would)."""
        if service == "chatgpt":
            return {"auth": "auto"}
        if service == "openai":
            return {"auth": "api_key"}
        try:
            return session.service_settings(service)
        except ValueError as exc:            # an Azure resource's name: asked for where a connection is added
            raise ApiError(400, f"{exc} Add it in Settings → Models.") from None

    def sign_out(self, service: str) -> None:
        store = auth.Store()
        if service in KEYS:
            store.set_api_key(KEYS[service][2], None)
        elif service == "copilot":
            from freehand.runtime import copilot
            try:
                copilot.invoke("logout")
            except copilot.CopilotError as exc:
                raise ApiError(400, str(exc)) from None
        elif service == "chatgpt":
            auth.logout(store)
        else:
            raise ApiError(400, "There is no such credential.")

    def sign_in_copilot(self, allow_plaintext: bool = False) -> dict[str, Any]:
        from freehand.runtime import copilot
        if not copilot.available():
            raise ApiError(400, copilot.INSTALL)
        if not allow_plaintext:
            # Nothing is started: the page asks first, so that no device code is issued for a sign-in that the
            # runtime, its keychain turned off, could then only keep in a file the person never agreed to.
            return {"service": "copilot", "consent": str(copilot.storage()), "url": None, "code": None,
                    "error": None, "done": False}
        state: dict[str, Any] = {"url": None, "code": None, "error": None, "done": False, "service": "copilot"}
        ready = threading.Event()

        def notify(message: dict) -> None:
            if message.get("login"):
                state.update(message["login"])
                ready.set()

        def run() -> None:
            try:
                result = copilot.invoke("login", notify=notify, timeout=600, data={"allow_plaintext": True})
                if not result.get("authenticated"):
                    raise copilot.CopilotError("GitHub Copilot sign-in was not completed.")
                state["done"] = True
            except copilot.CopilotError as exc:
                state["error"] = str(exc)
            except Exception:
                state["error"] = "Could not sign in with GitHub Copilot. Check the SDK installation and network."
            finally:
                ready.set()
        with self._signin_lock:
            if self.signin.get("service") == "copilot" and not (self.signin.get("done") or self.signin.get("error")):
                return dict(self.signin)
            self.signin = state
        threading.Thread(target=run, name="freehand-copilot-signin", daemon=True).start()
        ready.wait(1)
        return dict(state)

    def sign_in(self) -> dict[str, Any]:
        """Start the ChatGPT sign-in: the browser part happens at the address returned, and settings() says when
        it is done."""
        state: dict[str, Any] = {"url": None, "error": None, "done": False}
        ready = threading.Event()

        def opened(url: str) -> None:
            state["url"] = url
            ready.set()

        def run() -> None:
            try:
                auth.login(auth.Store(), open_browser=opened, notify=lambda text: None)
                state["done"] = True
            except Exception as exc:  # noqa: BLE001  (AuthError, a port in use, no network: all are told to the person)
                state["error"] = str(exc) or exc.__class__.__name__
            ready.set()

        self.signin = state
        threading.Thread(target=run, name="freehand-signin", daemon=True).start()
        ready.wait(20)
        return {k: state.get(k) for k in ("url", "error", "done", "code", "service")}

    def remove(self, sid: str) -> None:
        """Take a session out of the list. Its directory is moved to trash/ under Freehand's home, not deleted."""
        c = self.controller(sid)
        c.idle()
        c._wait_snapshot()  # a completed text reply can still be writing to the directory about to move
        if c.locked_elsewhere():
            raise ApiError(409, "This session is working in another process. Stop it before deleting it.")
        owned = [t for t in list(self.workbench.terminals.values()) if t.owner == sid]
        if any(t.process.poll() is None for t in owned):
            raise ApiError(409, "Close this conversation's integrated terminals before deleting it.")
        try:
            session.trash(c.dir)  # another process may still be finishing a checkpoint
        except RuntimeError as exc:
            raise ApiError(409, str(exc)) from None
        for terminal in owned:
            self.workbench.terminals.pop(terminal.id, None)
        c.emit({"type": "deleted"})                     # a page open on it elsewhere moves on, and says why
        c.closed = True
        c.suggestions.cancel()
        with self.lock:
            self.controllers.pop(sid, None)

    def files(self, cwd: Path, q: str) -> list[str]:
        """Paths in *cwd* that match what was typed after an @, best first: git's own list where there is one."""
        try:
            # -z: without it Git quotes and escapes a name with non-ASCII bytes, a quote, a backslash or a tab
            out = subprocess.run([*session.GIT, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                                 cwd=cwd, capture_output=True, encoding="utf-8", errors="replace", timeout=10)
            names = [n for n in out.stdout.split("\0") if n] if out.returncode == 0 else None
        except (OSError, subprocess.TimeoutExpired):
            names = None
        if names is None:
            names = []
            for root, dirs, found in os.walk(cwd):
                dirs[:] = [d for d in dirs if not d.startswith(".") and d not in ("node_modules", "__pycache__")]
                names += [os.path.relpath(os.path.join(root, f), cwd) for f in found]
                if len(names) > FILES_MAX:
                    break
        q = q.lower()
        hits = [n for n in names[:FILES_MAX] if q in n.lower()]
        hits.sort(key=lambda n: (q not in os.path.basename(n).lower(), not os.path.basename(n).lower().startswith(q),
                                 len(n)))
        return hits[:30]

    def commands(self, cwd: Path | None, c: Controller | None) -> list[dict[str, str]]:
        """The slash commands that are messages (usercommands.py), for the page's `/` menu: the project's own only
        where the session (or, before there is one, the folder) is trusted, as for its skills."""
        project = (c.agent.cfg.get("project_instructions", True) is not False if c
                   else cwd is not None and session.trust(cwd) is True)
        return [{k: cmd[k] for k in ("name", "description", "kind")}
                for cmd in usercommands.available(c.cwd if c else cwd or auth.home(), project, PAGE_COMMANDS)]

    def expand(self, c: Controller, text: str) -> str:
        """A message that starts with the name of a command (`/review this`): the text it stands for. Anything else
        is sent as it was written."""
        if not text.lstrip().startswith("/"):
            return text
        project = c.agent.cfg.get("project_instructions", True) is not False
        return usercommands.expand(c.cwd, text, project, PAGE_COMMANDS) or text

    def pictures(self, c: Controller, names: Any) -> list[tuple[str, bytes]]:
        """Images kept with the session, by name, to send again (a message tried again or edited)."""
        found = []
        for name in (names if isinstance(names, list) else [])[:IMAGES_MAX]:
            path = c.dir / "images" / str(name)
            if not PICTURE.fullmatch(str(name)) or not path.is_file():
                raise ApiError(404, "An image of that message is no longer there.")
            found.append((str(name), path.read_bytes()))
        return found

    def bot_summary(self, b: dict[str, Any]) -> dict[str, Any]:
        return self.bot_api.summary(b)

    def bot_detail(self, bot_id: str) -> dict[str, Any]:
        return self.bot_api.detail(bot_id)

    def bot_create(self, data: dict[str, Any]) -> dict[str, Any]:
        return self.bot_api.create(data)

    def create(self, cwd: Path | None, worktree: Any = None, bot: str | None = None) -> Controller:
        """A new session in *cwd*, started as the terminal interface starts one: whether the folder's AGENTS.md and
        skills are loaded follows whether it is trusted, and a folder nobody has decided about is asked about first
        (code "needs_trust"). With *bot*, cwd defaults to the bot's workspace."""
        if self.workbench.config_problem():
            raise ApiError(409, "Fix the invalid configuration in Service health before starting a conversation.")
        workspace: Path | None = None
        if bot is not None:
            bot_info = bots.get_bot(bot)
            workspace = bots.workspace(bot_info)
            if cwd is None:
                cwd = workspace
        trusted_ws = workspace is not None and cwd is not None and cwd.resolve() == workspace
        if cwd is not None and session.trust(cwd) is None and not trusted_ws:
            raise ApiError(409, "Do you trust the files in this folder?", "needs_trust",
                           project=session.project_key(cwd))
        if worktree and cwd is not None:              # a branch and folder of its own, then the session in it
            if not isinstance(worktree, dict):
                raise ApiError(400, "Invalid worktree.")
            from freehand import gitflow
            base = str(worktree.get("base") or "")
            target = gitflow.new_worktree(cwd, worktree.get("branch"), base)
            d = session.create(target, interactive=True, worktree={"project": cwd, "branch": worktree["branch"],
                                                                   "base": base}, web=True, bot=bot)
        else:
            d = session.create(cwd, interactive=True, web=True, bot=bot)
        if str(cwd) in ((session.load_settings().get("web_projects") or {}).get("hidden") or []):
            self.list_project(cwd, True)              # worked in again: it is a project of the sidebar again
        with self.lock:
            c = Controller(d, Path(session.info(d)["cwd"]))
            self.controllers[d.name] = c
            self.wire_controller(c)
            return self.controllers[d.name]


def _query_flag(value: Any) -> bool:
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def unexpected(exc: Exception) -> dict[str, Any]:
    """A failure nobody planned for, said as one: what to do first, and the technical detail kept apart for a bug
    report rather than shown as the message."""
    return {"error": "Something went wrong in Freehand's local service. Try again; if it happens again, Service "
                     "health in Settings has diagnostics to copy.",
            "detail": f"{exc.__class__.__name__}: {exc}"[:2000], "code": "error"}



def _avatar_payload(data: dict[str, Any]) -> bytes:
    return bot_api.avatar_payload(data)


class Handler(BaseHTTPRequestHandler):
    server_version = "freehand"
    protocol_version = "HTTP/1.1"
    hub: Hub

    def log_message(self, *args: Any) -> None:     # the terminal that started the server stays quiet
        pass

    # ---- who is asking -------------------------------------------------------------------------------------------- #
    def own_origin(self) -> set[str]:
        port = self.server.server_address[1]
        return {f"http://127.0.0.1:{port}", f"http://localhost:{port}"}

    def own_host(self) -> bool:
        """The Host header must be this server's own, before any static file is served too (DNS rebinding)."""
        return f"http://{self.headers.get('Host', '')}" in self.own_origin()

    def allowed(self, changing: bool, query: dict[str, str] | None = None, path: str = "") -> bool:
        if not self.own_host():
            return False
        origin = self.headers.get("Origin")
        if origin is not None and origin not in self.own_origin():
            return False
        if changing and (self.headers.get("Content-Type") or "").split(";")[0].strip() != "application/json":
            return False                              # a plain form posted from another page cannot be JSON
        if not changing and query:
            ticket = str(query.get("ticket") or "")
            if ticket and self.hub.ticket_allows(ticket, path):
                return True                           # EventSource, images, PDF frames and downloads cannot set headers
        given = ""
        bearer = self.headers.get("Authorization") or ""
        if bearer.startswith("Bearer "):
            given = bearer[7:]
        return hmac.compare_digest(given.encode(), self.hub.token.encode())

    # ---- replies -------------------------------------------------------------------------------------------------- #
    def reply(self, status: int, body: bytes, content_type: str, headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        if self.close_connection:                     # so the browser opens another for what it sends next
            self.send_header("Connection", "close")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def json(self, payload: Any, status: int = 200) -> None:
        self.reply(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def body(self) -> dict[str, Any]:
        raw_len = (self.headers.get("Content-Length") or "0").strip()
        try:
            n = int(raw_len)
        except ValueError:
            raise ApiError(400, "Invalid Content-Length header.") from None
        if n < 0:
            raise ApiError(400, "Invalid Content-Length header.")
        if n > BODY_MAX:
            raise ApiError(413, "The request is too large.")
        try:
            data = json.loads(self.rfile.read(n) or b"{}")
        except ValueError:
            raise ApiError(400, "The request body is not JSON.") from None
        if not isinstance(data, dict):
            raise ApiError(400, "The request body must be a JSON object.")
        return data

    def _handle_api(self, fn: Any, *, close_on_body_error: bool = False) -> None:
        try:
            fn()
        except ApiError as exc:
            if close_on_body_error and exc.status in (400, 413):
                self.close_connection = True
            self.json(exc.payload, exc.status)
        except workbench.WorkbenchError as exc:
            self.json({"error": str(exc), "code": exc.code}, exc.status)
        except (ControlError, session.SettingsError) as exc:
            self.json({"error": str(exc), "code": "refused", "detail": getattr(exc, "detail", "")}, 409)
        except (bots.BotError, schedules.ScheduleError, a2a.A2AError, runners.RunnerError, items.ItemError) as exc:
            self.json({"error": str(exc), "code": "refused"}, int(getattr(exc, "status", 400)))
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as exc:  # noqa: BLE001
            self.json(unexpected(exc), 500)

    def _events_post(self, url_path: str) -> None:
        if not self.own_host():
            self.reply(403, b"Not this server's host.\n", "text/plain; charset=utf-8")
            return
        source = url_path[len("/api/events/"):] if url_path.startswith("/api/events/") else ""
        try:
            status, payload = self.hub.events.handle(source, self.headers, self._event_body)
            self.json(payload, status)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _event_body(self) -> dict[str, Any]:
        raw_type = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
        raw_len = self.headers.get("Content-Length")
        if raw_len is None or not raw_len.strip():
            n = 0
        else:
            try:
                n = int(raw_len.strip())
            except ValueError:
                self.close_connection = True
                raise events.EventError(400, "Invalid Content-Length header.", "bad_request") from None
            if n < 0:
                self.close_connection = True
                raise events.EventError(400, "Invalid Content-Length header.", "bad_request")
        if n > events.MAX_BODY:
            self.close_connection = True
            raise events.EventError(413, f"Request body is too large (limit {events.MAX_BODY // 1024} KB).",
                                    "too_large")
        if n == 0:
            return {}
        if raw_type != "application/json":
            self.close_connection = True
            raise events.EventError(400, "Content-Type must be application/json.", "bad_request")
        try:
            raw = self.rfile.read(n)
        except OSError:
            self.close_connection = True
            raise events.EventError(400, "The request body could not be read.", "bad_request") from None
        if len(raw) != n:
            self.close_connection = True
            raise events.EventError(400, "The request body is incomplete.", "bad_request")
        try:
            data = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            self.close_connection = True
            raise events.EventError(400, "The request body is not valid JSON.", "bad_request") from None
        if not isinstance(data, dict):
            self.close_connection = True
            raise events.EventError(400, "The request body must be a JSON object.", "bad_request")
        return data

    def _start_sse(self) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def _write_sse(self, event: dict[str, Any] | None, *, event_id: Any = None) -> None:
        if event is None:
            frame = ": ping\n\n"
        else:
            prefix = f"id: {event_id}\n" if event_id is not None else ""
            frame = f"{prefix}data: {json.dumps(event, ensure_ascii=False)}\n\n"
        self.wfile.write(frame.encode("utf-8"))
        self.wfile.flush()

    # ---- routes --------------------------------------------------------------------------------------------------- #
    def do_GET(self) -> None:
        self.hub.active = time.time()
        url = urllib.parse.urlsplit(self.path)
        if url.path.startswith("/api/runner-agent/"):
            self._runner_agent_get([p for p in url.path.split("/") if p])
            return
        query = {k: v[0] for k, v in urllib.parse.parse_qs(url.query).items()}
        if not self.own_host():
            self.reply(403, b"Not this server's host.\n", "text/plain; charset=utf-8")
            return
        if url.path.startswith("/api/model-icons/") and url.path.endswith(".svg"):
            body = modelicons.svg(url.path[len("/api/model-icons/"):-4])
            if body is None:
                self.reply(404, b"No such icon.\n", "text/plain; charset=utf-8")
                return
            # Public brand assets; still behind Host so a rebound name cannot read them.
            self.reply(200, body, "image/svg+xml", {"Cache-Control": "max-age=604800",
                                                    "Content-Security-Policy": "sandbox; default-src 'none'; "
                                                                               "style-src 'unsafe-inline'"})
            return
        if url.path == "/api/events" or url.path.startswith("/api/events/"):
            self.json({"error": "Method not allowed. Use POST.", "code": "method_not_allowed"}, 405)
            return
        if url.path == "/" and "token" in query:
            ok = hmac.compare_digest(query["token"].encode(), self.hub.token.encode())
            if not ok:
                self.reply(403, b"This link is not valid for the running server.\n", "text/plain; charset=utf-8")
                return
        if url.path == "/" or not url.path.startswith("/api"):
            found = _static_file(url.path)
            if found is not None:
                data, kind = found
                if url.path in ("/", "/index.html"):
                    data = themed(data)
                self.reply(200, data, kind, {
                    "Content-Security-Policy": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; "
                                               "worker-src 'self'; img-src 'self' data: blob: "
                                               # site icons of web links in replies
                                               "https://www.google.com https://*.gstatic.com; "
                                               "style-src 'self' 'unsafe-inline'; connect-src 'self'; "
                                               "font-src 'self' data:; "
                                               "frame-src 'self' blob: http://localhost:* http://127.0.0.1:*; "
                                               "frame-ancestors 'none'"})
                return
            if url.path == "/":
                self.reply(404, b"Web UI is not built. Run npm run build in frontend/.\n", "text/plain; charset=utf-8")
                return
            if not url.path.startswith("/api"):
                self.reply(404, b"Not found.\n", "text/plain; charset=utf-8")
                return
        if not self.allowed(changing=False, query=query, path=url.path):
            self.reply(403, b"Open Freehand with the address `freehand web` printed; this one carries no sign-in.\n",
                       "text/plain; charset=utf-8")
            return
        self._handle_api(lambda: self.get(url.path, query))

    def get(self, path: str, query: dict[str, str]) -> None:
        hub = self.hub
        parts = [p for p in path.split("/") if p]
        if parts == ["api", "ticket"]:
            scope = str(query.get("scope") or "")
            if not (scope == "/api/workbench/bootstrap.js"
                    or re.fullmatch(r"/api/sessions/[A-Za-z0-9_.-]+/", scope)
                    or re.fullmatch(r"/api/bots/[A-Za-z0-9-]+/avatar", scope)):
                raise ApiError(400, "That scope cannot receive a ticket.")
            self.json({"ticket": hub.issue_ticket(scope, str(query.get("held") or "")), "expires_in": TICKET_TTL_S})
        elif parts == ["api", "workbench", "bootstrap.js"]:
            values = json.dumps(workbench.workbench_state.read(), ensure_ascii=True).replace("<", "\\u003c")
            self.reply(200, ("window.freehandSavedState=" + values + ";").encode(), "text/javascript; charset=utf-8")
        elif len(parts) == 3 and parts[:2] == ["api", "workbench"]:
            self.json(hub.workbench.get(parts[2], query))
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "pdf":
            file = linked_file(hub.controller(parts[2]), query.get("path", ""))
            info = file_preview(file)
            if info["kind"] != "pdf":
                raise ApiError(415, "Not a PDF.")
            with file.open("rb") as stream:
                body = stream.read(30_000_001)
            if len(body) > 30_000_000:
                raise ApiError(413, "PDF is too large.")
            self.reply(200, body, "application/pdf", {"Content-Disposition": "inline",
                       "Content-Security-Policy": "sandbox; frame-ancestors 'self'"})
        elif parts == ["api", "ping"]:              # desktop heartbeat and build replacement safety
            self.json({"build": hub.build, "version": __version__,
                       "busy": hub.busy() or hub.workbench.terminals_running(), "pid": os.getpid()})
        elif parts == ["api", "state"]:
            limit = int(query["projects"]) if str(query.get("projects") or "").isdigit() else MAX_LISTED
            every = [p for p in str(query.get("all") or "").split("\n") if p]
            if query.get("all_no_project") == "1":
                every.append(None)
            self.json(hub.overview(hub.location(query), limit, every))
        elif parts == ["api", "models"]:              # before there is a session: what one started here could use
            cid = query.get("connection")
            if cid:                                   # another saved connection's models, grouped in the picker
                cfg = connections.picker_config(cid, hub.location(query) or hub.cwd)
            else:
                cfg = session.new_config(hub.location(query) or hub.cwd, interactive=True)
            try:
                self.json(ui.models_reply(cfg))
            except Exception as exc:  # noqa: BLE001  (no key, no network, a service without a model list)
                code, message = connections.discovery_error(exc)
                raise ApiError(502, message, code="discovery_" + code) from None
        elif parts == ["api", "archived"]:            # a project's archived sessions, which the list leaves out
            project = None if query.get("no_project") == "1" else str(query.get("path") or "")
            self.json({"hits": [hub.row(s) for s in session.all_sessions()
                                if s.get("archived") and s.get("interactive") and session.project_path(s) == project]})
        elif parts == ["api", "commands"]:
            sid = str(query.get("session") or "")
            self.json({"commands": hub.commands(hub.location(query), hub.controller(sid) if sid else None)})
        elif parts == ["api", "settings"]:
            self.json(hub.settings(hub.location(query)))
        elif parts == ["api", "search"]:
            q = str(query.get("q") or "")[:200]
            self.json({"hits": hub.search(q), "projects": hub.found_projects(q, hub.location(query))})
        elif parts == ["api", "files"]:
            cwd = hub.location(query)
            self.json({"files": hub.files(cwd, query.get("q", "")) if cwd else []})
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "deploy-target":
            self.json(hub.get_deploy_target(parts[2]))
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "summary":
            limit = int(query.get("limit") or 12)
            self.json(hub.read_session_summary(parts[2], limit=limit))
        elif parts == ["api", "runners"]:
            self.json({
                "runners": hub.runners.list_runners(),
                "jobs": hub.runners.list_jobs(limit=30),
                "downloads": runners.available_downloads(),
            })
        elif len(parts) == 4 and parts[:3] == ["api", "runners", "jobs"]:
            self.json(hub.runners.get_job(parts[3]))
        elif len(parts) == 4 and parts[:3] == ["api", "runners", "download"]:
            name = parts[3]
            if name not in runners.ALLOWED_DOWNLOADS:
                raise ApiError(404, "Not found.")
            path = runners.downloads_dir() / name
            if not path.is_file():
                raise ApiError(404, "Runner binary is not available on this server yet.")
            raw = path.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", f'attachment; filename="{name}"')
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)
        elif len(parts) >= 2 and parts[:2] in (["api", "bots"], ["api", "a2a"]):
            res = hub.bot_api.get(parts, query)
            if res is None:
                raise ApiError(404, "Not found.")
            kind, payload = res
            if kind == "bytes":
                self.reply(200, payload[0], payload[1])
            else:
                self.json(payload)
        elif parts == ["api", "items"]:
            stale = _query_flag(query.get("stale")) if "stale" in query else None
            assignee = str(query.get("assignee") or "").strip() or None
            status = str(query.get("status") or "").strip() or None
            self.json({"items": hub.items.list(
                bot=query.get("bot") or None,
                assignee=assignee,
                status=status,
                include_done=_query_flag(query.get("include_done")),
                all=_query_flag(query.get("all")),
                stale=stale,
            )})
        elif len(parts) == 3 and parts[:2] == ["api", "items"]:
            self.json({"item": hub.items.get(parts[2], actor=query.get("bot") or None,
                                             all=_query_flag(query.get("all")))})
        elif len(parts) == 4 and parts[:2] == ["api", "mcp"] and parts[3] == "tools":
            spec = mcp.servers(session.load_settings()).get(parts[2])
            if spec is None:
                raise ApiError(404, "No such MCP server.")
            try:
                with mcp.open_client(parts[2], spec, timeout=30) as client:
                    tools = client.tools()
            except mcp.McpError as exc:
                raise ApiError(502, f"{parts[2]}: {exc}") from None
            self.json({"tools": [{"name": t["name"], "description": str(t.get("description") or "").strip()[:400]}
                                 for t in tools]})
        elif len(parts) == 3 and parts[:2] == ["api", "sessions"]:
            c = hub.controller(parts[2])
            mode = query.get("history")
            before = query.get("before", "") if mode in ("recent", "sent") else ""
            if before or mode == "sent":
                if not re.fullmatch(r"[0-9]{1,12}:[0-9]{1,20}", before):
                    raise ApiError(400, "Invalid history cursor.")
                page = c.history_index.page(c.dir, before, sent_only=mode == "sent")
            else:
                page = c.opening_history(recent=mode == "recent")
            if page is None:
                raise ApiError(409, "Conversation changed. Reopen it to see earlier messages.", "history_changed")
            if before:
                self.json(page)
                return
            self.json({"state": c.state(), **page,
                       "asset_ticket": hub.issue_ticket(f"/api/sessions/{parts[2]}/"),
                       "asset_ticket_expires_in": TICKET_TTL_S})
        elif len(parts) == 5 and parts[:2] == ["api", "sessions"] and parts[3] in ("images", "queued-images"):
            if not PICTURE.fullmatch(parts[4]):
                raise ApiError(404, "No such image.")
            folder = hub.controller(parts[2]).dir
            if parts[3] == "queued-images":
                folder = folder / ".state" / "queue"
            path = folder / "images" / parts[4]
            if not path.is_file():
                raise ApiError(404, "No such image.")
            kind = {"png": "image/png", "jpg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"}
            self.reply(200, path.read_bytes(), kind[path.suffix[1:]], {"Cache-Control": "private, max-age=86400"})
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "file":
            data, kind = hub.controller(parts[2]).image_file(query.get("path", ""))
            self.reply(200, data, kind, {"Cache-Control": "no-store"})
        elif (len(parts) == 4 and parts[:2] == ["api", "sessions"]
              and parts[3] in ("file-info", "file-preview", "download")):
            path = linked_file(hub.controller(parts[2]), query.get("path", ""))
            if parts[3] == "file-info":
                self.json(linked_file_info(path))
            elif parts[3] == "file-preview":
                info = file_preview(path)
                if info["kind"] == "html":
                    info["preview_url"] = hub.html_previews.url(path)
                self.json(info)
            else:
                try:
                    with path.open("rb") as f:
                        if path.stat().st_size > DOWNLOAD_MAX:
                            raise ApiError(413, "This file is too large to download here. Use Show in folder instead.")
                        body = f.read(DOWNLOAD_MAX + 1)
                    if len(body) > DOWNLOAD_MAX:
                        raise ApiError(413, "This file is too large to download here. Use Show in folder instead.")
                except OSError:
                    raise ApiError(404, "This file could not be found or read.") from None
                # Never serve model-written HTML/SVG as our page's origin, even when opened outside the UI.
                self.reply(200, body, "application/octet-stream", {
                    "Content-Disposition": "attachment; filename=download; filename*=UTF-8''"
                                           + urllib.parse.quote(path.name, safe=""),
                    "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'none'",
                })
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "changes":
            c = hub.controller(parts[2])
            sha = re.compile(r"[0-9a-f]{7,64}")
            for name in ("commit", "to"):
                if query.get(name) and not sha.fullmatch(query[name]):
                    raise ApiError(400, "That is not a checkpoint.")
            self.json(c.changes(query.get("commit"), query.get("to")))
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "rewind-preview":
            c = hub.controller(parts[2])
            preview = c.rewind_preview(int(query.get("n", -1)))
            try:
                hub.workbench.idle_folder(Path(c.agent.cfg.get("workdir") or c.cwd))
            except (ControlError, workbench.WorkbenchError):
                preview = {"files": [], "off": "Another conversation is working in this folder. "
                           "Only the conversation will be undone."}
            self.json(preview)
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "context":
            self.json(hub.controller(parts[2]).context())
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "export":
            c = hub.controller(parts[2])
            md = query.get("format") == "md"
            body = session.export_markdown(c.dir) if md else export.export_html(c.dir)
            ext = "md" if md else "html"
            # named after the session's title, cleaned of what a file name cannot hold; an ASCII name for old browsers
            title = re.sub(r"[\s.]+", "-", re.sub(r'[\\/:*?"<>|\x00-\x1f]+', "", session.info(c.dir).get("title")
                                                  or "")).strip("-_")[:80]
            plain = re.sub(r"[^A-Za-z0-9_-]+", "", title).strip("-_") or c.dir.name
            wide = urllib.parse.quote(f"freehand-{title or c.dir.name}.{ext}", safe="")
            self.reply(200, body.encode("utf-8"), "text/markdown; charset=utf-8" if md else "text/html; charset=utf-8",
                       {"Content-Disposition": f'attachment; filename="freehand-{plain}.{ext}"; '
                                               f"filename*=UTF-8''{wide}",
                        "Content-Security-Policy": "sandbox"})
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "models":
            c = hub.controller(parts[2])
            try:
                cfg = c.agent.cfg.copy()
                self.json(ui.models_reply(cfg))
            except Exception as exc:  # noqa: BLE001  (no key, no network, a service without a model list)
                code, message = connections.discovery_error(exc)
                raise ApiError(502, message, code="discovery_" + code) from None
        elif len(parts) == 4 and parts[:2] == ["api", "sessions"] and parts[3] == "events":
            raw_after = self.headers.get("Last-Event-ID") or query.get("after")
            after = int(raw_after) if raw_after and raw_after.isdigit() else None
            self.events(hub.controller(parts[2]), after=after)
        else:
            raise ApiError(404, "Not found.")

    def events(self, c: Controller, after: int | None = None) -> None:
        """Server-sent events: the session's state first, then any missed buffered events (Last-Event-ID), then live."""
        inbox: queue.Queue[dict[str, Any]] = queue.Queue()
        with c.lock:
            missed = c.replay_after(after) if after is not None else None
            c.listeners.append(inbox.put)
            hello_seq = c.seq
        try:
            pending: list[dict[str, Any]] = [
                {"type": "hello", "resumed": missed is not None, "seq": hello_seq}, *(missed or []),
            ]
            if after is not None and missed is None:
                # Subscribe first: even if more than a buffer of events arrives while we read, none can escape.
                snapshot = c.opening_history(recent=True)
                if snapshot is None:
                    raise ApiError(409, "Conversation changed. Reopen it to see new messages.", "history_changed")
                hello_seq = snapshot["seq"]
                pending[0].update(snapshot=snapshot, seq=hello_seq)
                del snapshot  # don't keep a history page alive for the lifetime of the connection
            self._start_sse()
            pending[0]["state"] = c.state()
            while True:
                if pending:
                    event: dict[str, Any] | None = pending.pop(0)
                else:
                    try:
                        event = inbox.get(timeout=PING_S)
                        if event["seq"] <= hello_seq:  # already included in the replacement snapshot
                            continue
                    except queue.Empty:
                        event = None
                self._write_sse(event, event_id=event.get("seq") if event else None)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        finally:
            with c.lock:
                if inbox.put in c.listeners:
                    c.listeners.remove(inbox.put)

    def _runner_agent_get(self, parts: list[str]) -> None:
        raw_auth = self.headers.get("Authorization") or ""
        token = raw_auth[7:].strip() if raw_auth.startswith("Bearer ") else ""
        rid = self.hub.runners.authenticate(token)
        if not rid:
            self.json({"error": "Invalid or revoked runner token.", "code": "unauthorized"}, 401)
            return
        if len(parts) == 4 and parts[:3] == ["api", "runner-agent", "download"]:
            name = parts[3]
            if name not in runners.ALLOWED_DOWNLOADS:
                self.json({"error": "Not found."}, 404)
                return
            path = runners.downloads_dir() / name
            if not path.is_file():
                self.json({"error": "Runner binary is not available on this server yet."}, 404)
                return
            raw = path.read_bytes()
            digest = hashlib.sha256(raw).hexdigest()
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Disposition", f'attachment; filename="{name}"')
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("X-Su-Runner-Sha256", digest)
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)
            return
        self.json({"error": "Not found."}, 404)

    def _runner_agent_post(self, parts: list[str]) -> None:
        raw_auth = self.headers.get("Authorization") or ""
        token = raw_auth[7:].strip() if raw_auth.startswith("Bearer ") else ""
        rid = self.hub.runners.authenticate(token)
        if not rid:
            self.json({"error": "Invalid or revoked runner token.", "code": "unauthorized"}, 401)
            return
        try:
            data = self.body()
            if parts == ["api", "runner-agent", "poll"]:
                wait_s = float(data.get("wait_s", 25.0))
                self.json(self.hub.runners.poll(rid, capabilities=data.get("capabilities"), wait_s=wait_s))
                return
            if len(parts) == 5 and parts[:3] == ["api", "runner-agent", "jobs"] and parts[4] == "log":
                self.hub.runners.append_log(rid, parts[3], str(data.get("line") or ""))
                self.json({"ok": True})
                return
            if len(parts) == 5 and parts[:3] == ["api", "runner-agent", "jobs"] and parts[4] == "finish":
                self.hub.runners.finish_job(
                    rid, parts[3], str(data.get("status") or "done"),
                    detail=str(data.get("detail") or ""),
                    capabilities=data.get("capabilities"),
                )
                self.json({"ok": True})
                return
            self.json({"error": "Not found."}, 404)
        except runners.RunnerError as exc:
            self.json({"error": str(exc), "code": "runner_error"}, int(getattr(exc, "status", 400)))
        except ApiError as exc:
            self.json(exc.payload, exc.status)
        except Exception as exc:  # noqa: BLE001
            self.json(unexpected(exc), 500)

    def do_POST(self) -> None:
        self.hub.active = time.time()
        url_path = urllib.parse.urlsplit(self.path).path
        if url_path.startswith("/api/runner-agent/"):
            self._runner_agent_post([p for p in url_path.split("/") if p])
            return
        if url_path == "/api/events" or url_path.startswith("/api/events/"):
            self._events_post(url_path)
            return
        if not self.allowed(changing=True):
            # the body is not read: the connection cannot carry another request, which would start inside it
            self.close_connection = True
            self.json({"error": "This request did not come from Freehand's own page.", "code": "forbidden"}, 403)
            return
        url_path = urllib.parse.urlsplit(self.path).path
        if url_path == "/ag-ui":
            self.agui_run()
            return
        self._handle_api(
            lambda: self.json(self.post([p for p in url_path.split("/") if p], self.body())),
            close_on_body_error=True,
        )

    def do_PATCH(self) -> None:
        self.hub.active = time.time()
        url_path = urllib.parse.urlsplit(self.path).path
        if url_path == "/api/events" or url_path.startswith("/api/events/"):
            self.json({"error": "Method not allowed. Use POST.", "code": "method_not_allowed"}, 405)
            return
        if not self.allowed(changing=True):
            self.close_connection = True
            self.json({"error": "This request did not come from Freehand's own page.", "code": "forbidden"}, 403)
            return
        self._handle_api(
            lambda: self.json(self.patch([p for p in url_path.split("/") if p], self.body())),
            close_on_body_error=True,
        )

    def _events_other_method(self) -> None:
        self.hub.active = time.time()
        url_path = urllib.parse.urlsplit(self.path).path
        if url_path == "/api/events" or url_path.startswith("/api/events/"):
            self.json({"error": "Method not allowed. Use POST.", "code": "method_not_allowed"}, 405)
            return
        self.send_error(501, f"Unsupported method ({self.command!r})")

    def do_PUT(self) -> None:
        self._events_other_method()

    def do_DELETE(self) -> None:
        self._events_other_method()

    def patch(self, parts: list[str], data: dict[str, Any]) -> dict[str, Any]:
        if len(parts) == 3 and parts[:2] == ["api", "items"]:
            fields: dict[str, Any] = {}
            for key in ("status", "assignee", "title", "done_means", "ask", "options", "labels", "links",
                        "session_id", "chat", "run", "worker"):
                if key in data:
                    fields[key] = data[key]
            if "reopen" in data:
                fields["reopen"] = bool(data["reopen"])
            actor = str(data.get("actor") or data.get("bot") or items.OWNER)
            return {"item": self.hub.items.update(parts[2], actor=actor, **fields)}
        raise ApiError(404, "Not found.")

    def post(self, parts: list[str], data: dict[str, Any]) -> dict[str, Any]:
        hub = self.hub
        if parts == ["api", "model-icons"]:          # the brand icons of model names, asked for in one batch
            asked = data.get("models") if isinstance(data.get("models"), list) else []
            names = [str(n)[:200] for n in asked[:1000] if n]
            return {"icons": modelicons.icons_for(names)}
        if len(parts) == 3 and parts[:2] == ["api", "workbench"]:
            try:
                return hub.workbench.post(parts[2], data)
            except ValueError as exc:
                if isinstance(exc, workbench.WorkbenchError):
                    raise
                raise workbench.WorkbenchError(str(exc)) from None
        if parts == ["api", "shutdown"]:             # a background server being replaced by a newer build
            if hub.on_shutdown is None:
                raise ApiError(404, "Not found.")
            if hub.busy():
                raise ApiError(409, "Something is running here.")
            hub.on_shutdown()
            return {"ok": True}
        if parts == ["api", "trust"]:
            session.set_trust(hub.folder(data.get("cwd")), bool(data.get("trusted")))
            return {"ok": True}
        if parts == ["api", "sessions", "dispatch"]:
            bot_id = str(data.get("bot") or "default").strip() or "default"
            return hub.dispatch_session(
                bot_id,
                data.get("parent_session_id"),
                task=str(data.get("task") or ""),
                title=str(data.get("title") or ""),
                cwd=data.get("cwd"),
                worktree=data.get("worktree"),
                wait=bool(data.get("wait", False)),
                timeout_s=data.get("timeout_s"),
                notify_parent=bool(data.get("notify_parent", True)),
            )
        if parts == ["api", "sessions"]:
            bot = data.get("bot")
            if bot is not None and "cwd" not in data and "project" not in data \
                    and data.get("no_project") not in (True, "1"):
                cwd = None
            else:
                cwd = hub.location(data)
            return {"id": hub.create(cwd, data.get("worktree"), bot=str(bot) if bot is not None else None).dir.name}
        if parts == ["api", "runners"]:
            return hub.runners.create_runner(str(data.get("name") or ""), tags=data.get("tags"))
        if len(parts) == 4 and parts[:2] == ["api", "runners"]:
            rid, action = parts[2], parts[3]
            if action == "revoke":
                return {"runner": hub.runners.revoke_runner(rid)}
            if action == "delete":
                hub.runners.delete_runner(rid)
                return {"ok": True}
            if action == "install-env":
                return {"job": hub.runners.enqueue_job(rid, "install_docker", {})}
            if action == "prune":
                return {"job": hub.runners.enqueue_job(rid, "prune", {})}
            if action == "self-update":
                return {"job": hub.runners.enqueue_job(rid, "self_update", {})}
            if action == "exec":
                cmd = str(data.get("command") or "").strip()
                if not cmd:
                    raise ApiError(400, "command is required.")
                params: dict[str, Any] = {"command": cmd}
                if data.get("workdir") and str(data["workdir"]).strip():
                    params["workdir"] = str(data["workdir"]).strip()
                job = hub.runners.enqueue_job(rid, "exec", params)
                if data.get("wait"):
                    timeout_s = float(data.get("timeout_s") or 120.0)
                    return {"job": hub.runners.wait_job(job["id"], timeout_s=timeout_s)}
                return {"job": job}
            if action == "deploy":
                params = {
                    k: str(data[k]).strip()
                    for k in ("repo_url", "branch", "local_path", "project_name", "compose_file",
                              "dockerfile", "image", "container", "port_map", "health_url")
                    if data.get(k)
                }
                if not params.get("repo_url") and not params.get("local_path"):
                    raise ApiError(400, "Provide repo_url or local_path to deploy.")
                return {"job": hub.runners.enqueue_job(rid, "deploy", params)}
        if len(parts) == 5 and parts[:3] == ["api", "runners", "jobs"] and parts[4] == "cancel":
            return {"job": hub.runners.cancel_job(parts[3])}
        if len(parts) >= 2 and parts[:2] in (["api", "bots"], ["api", "a2a"]):
            res = hub.bot_api.post(parts, data)
            if res is not None:
                return res
        if parts == ["api", "items"]:
            return {"item": hub.items.add(
                data.get("title"),
                data.get("done_means", ""),
                created_by=data.get("created_by") or items.OWNER,
                assignee=data.get("assignee"),
                labels=data.get("labels"),
                links=data.get("links"),
                status=data.get("status") if "status" in data else "planned",
                ask=data.get("ask", ""),
                options=data.get("options"),
                session_id=data.get("session_id"),
                chat=data.get("chat"),
                run=data.get("run"),
                worker=data.get("worker"),
                actor=str(data.get("actor") or data.get("created_by") or items.OWNER),
            )}
        if len(parts) == 4 and parts[:2] == ["api", "items"] and parts[3] == "comments":
            actor = str(data.get("actor") or data.get("author") or items.OWNER)
            item = hub.items.comment(
                parts[2],
                data.get("text"),
                author=str(data.get("author") or actor),
                actor=actor,
                all=_query_flag(data.get("all")),
            )
            return {"item": item, "comment": item["comments"][-1]}
        if parts == ["api", "projects"]:
            return {"path": hub.list_project(data.get("path"), not data.get("remove"))}
        if parts == ["api", "settings"]:
            key, value = str(data.get("key")), data.get("value")
            if (key not in SETTINGS or value not in SETTINGS[key]
                    or (key in ("progress_updates", "next_question", "voice_input")
                        and value is not None and type(value) is not bool)):
                raise ApiError(400, f"{key} cannot be set to that here.")
            if value is None:
                kept = session.read_settings()
                kept.pop(key, None)
                session.write_settings(kept)
            else:
                session.save_setting(key, value)
            return hub.settings(hub.location(data))
        if parts == ["api", "login"]:
            if data.get("service") == "chatgpt":
                return {"signin": hub.sign_in()}
            if data.get("service") == "copilot":
                return {"signin": hub.sign_in_copilot(data.get("allow_plaintext") is True)}
            hub.save_key(str(data.get("service")), str(data.get("key") or ""),
                         make_default=bool(data.get("default")))
            return hub.settings(hub.location(data))
        if parts == ["api", "provider"]:
            hub.use_service(str(data.get("service") or ""))
            return hub.settings(hub.location(data))
        if parts == ["api", "logout"]:
            hub.sign_out(str(data.get("service")))
            return hub.settings(hub.location(data))
        if parts == ["api", "mcp"]:
            name, raw = str(data.get("name") or ""), session.read_settings().get("mcp_servers")
            raw = raw if isinstance(raw, dict) else {}
            if data.get("remove"):
                session.save_setting("mcp_servers", {k: v for k, v in raw.items() if k != name})
                return hub.settings(hub.location(data))
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", name):
                raise ApiError(400, "A server's name is letters, digits, `_`, `.` and `-`.")
            if "command_line" in data or "pairs_line" in data:
                argv, pairs = workbench.parse_mcp(str(data.get("command_line") or ""),
                                                   str(data.get("pairs_line") or ""))
                data = {**data, "argv": argv, "pairs": pairs}
            pairs = {k: v for k, v in (data.get("pairs") or {}).items() if isinstance(k, str) and isinstance(v, str)}
            if str(data.get("url") or "").startswith(("http://", "https://")):
                spec: dict[str, Any] = {"url": str(data["url"]), **({"headers": pairs} if pairs else {})}
            elif isinstance(data.get("argv"), list) and data["argv"] and all(isinstance(a, str) for a in data["argv"]):
                spec = {"command": data["argv"][0], "args": data["argv"][1:], **({"env": pairs} if pairs else {})}
            else:
                raise ApiError(400, "Give the command that starts the server, or its http(s) address.")
            session.save_setting("mcp_servers", {**raw, name: spec})
            return hub.settings(hub.location(data))
        if len(parts) == 4 and parts[:2] == ["api", "sessions"]:
            c, action = hub.controller(parts[2]), parts[3]
            if action == "file-action":
                path = linked_file(c, data.get("path", ""))
                action = str(data.get("action", ""))
                url = hub.html_previews.url(path) if action == "browser" and path.suffix.lower() in HTML_FILES else ""
                linked_file_action(path, action, browser_url=url, editor=str(data.get("editor", "code")))
                return {"ok": True}
            if action == "message":
                images = []
                for img in (data.get("images") or [])[:IMAGES_MAX]:
                    if not isinstance(img, dict):
                        raise ApiError(400, "An image could not be read.")
                    name = str(img.get("name") or "image")
                    raw = bot_api.decode_base64_image(
                        str(img.get("data") or ""),
                        max_bytes=IMAGE_MAX,
                        empty_msg="An image could not be read.",
                        invalid_msg="An image could not be read.",
                        too_large_msg=f"{img.get('name') or 'An image'} is larger than 4 MB.",
                    )
                    images.append((name, raw))
                images += hub.pictures(c, data.get("pictures"))       # kept with the session: sent once more
                mode = data.get("mode", "steer")
                if mode not in ("steer", "queue"):
                    raise ApiError(400, "Message mode must be steer or queue.")
                return {"result": c.send(hub.expand(c, str(data.get("text") or "")),
                                         images[:IMAGES_MAX], mode=mode)}
            if action == "shell":
                return c.shell(str(data.get("command") or ""), share=data.get("share") is not False)
            if action == "revert-files":
                paths = data.get("paths")
                if not (isinstance(paths, list) and paths and all(isinstance(p, str) for p in paths)):
                    raise ApiError(400, "Choose the files to put back.")
                return c.revert_files(paths)
            if action == "put-back":
                hub.workbench.idle_folder(Path(c.agent.cfg.get("workdir") or c.cwd))
                return {**c.put_back(), "state": c.state()}
            if action == "undo":
                hub.workbench.idle_folder(Path(c.agent.cfg.get("workdir") or c.cwd))
                return {**c.undo(), "state": c.state()}
            if action == "rewind":
                c.idle()
                if data.get("what") in ("code", "both"):
                    try:
                        hub.workbench.idle_folder(Path(c.agent.cfg.get("workdir") or c.cwd))
                    except (ControlError, workbench.WorkbenchError):
                        raise ApiError(409, "Another conversation is working in this folder. "
                                       "Uncheck ‘Revert file changes’ to undo the conversation only, "
                                       "or stop that conversation first.", code="folder_busy") from None
                n = int(data.get("n", -1))
                asked = [e for e in history(c.dir) if e["type"] == "user" and e.get("n") == n]
                done = c.rewind(n, str(data.get("what")), force=data.get("force") is True)
                # the message's images, for the input (or to send again): they stay in the session's folder
                pictures = asked[0].get("pictures", []) if asked and done["conversation"] else []
                return {**done, "pictures": pictures, "state": c.state(), "history": history(c.dir)}
            if action == "flag":
                name = str(data.get("name"))
                if name not in ("pinned", "archived"):
                    raise ApiError(400, "A session is pinned or archived.")
                hub.flag(parts[2], name, bool(data.get("on")))
                return {"state": c.state()}
            if action == "branch":
                return {"id": c.branch(int(data.get("n", -1))).name}
            if action == "deploy-target":
                return hub.set_deploy_target(parts[2], data)
            if action == "deploy-now":
                return hub.deploy_session_target(parts[2], data)
            if action == "dispatch-send":
                return hub.send_to_worker_session(parts[2], str(data.get("text") or ""),
                                                  mode=str(data.get("mode") or "queue"))
            if action == "delete":
                if hub._is_primary_session(parts[2]):
                    raise ApiError(400, "Cannot delete a bot's primary session. Reset the primary session instead.")
                hub.remove(parts[2])
                return {"ok": True}
            if action == "interrupt":
                c.interrupt()
                return {"ok": True}
            if action == "unqueue":
                c.unqueue(str(data.get("text") or ""), queue_id=str(data.get("queue_id") or ""))
                return {"state": c.state()}
            if action == "suggestion":
                return c.suggest(str(data.get("turn") or ""), cancel=data.get("cancel") is True)
            if action == "config":
                c.configure(str(data.get("key")), data.get("value"))
                return {"state": c.state()}
            if action == "title":
                session.set_title(c.dir, " ".join(str(data.get("title") or "").split())[:200])
                c.emit({"type": "title", "title": c.state().get("title") or ""})   # the other tabs
                return {"state": c.state()}
        raise ApiError(404, "Not found.")


    def agui_run(self) -> None:
        """POST /ag-ui: AG-UI 1.0 RunAgentInput in, AG-UI SSE events out (see agui.py)."""
        try:
            payload = self.body()
        except ApiError as exc:
            self.json(exc.payload, exc.status)
            return
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        if "bot" in query and not payload.get("bot"):
            payload["bot"] = query["bot"][0]
        try:
            self._start_sse()
            for event in agui.stream_events(self.hub, payload):
                self._write_sse(event)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass
        except Exception as exc:  # noqa: BLE001
            try:
                err = {"type": "RUN_ERROR", "message": f"AG-UI stream failed: {exc.__class__.__name__}: {exc}",
                       "code": "stream_error"}
                self._write_sse(err)
            except Exception:  # noqa: BLE001
                pass


def make_server(cwd: Path, port: int = 0) -> tuple[ThreadingHTTPServer, Hub]:
    hub = Hub(cwd)
    handler = type("FreehandHandler", (Handler,), {"hub": hub})
    httpd = ThreadingHTTPServer(("127.0.0.1", port), handler)
    httpd.daemon_threads = True
    close = httpd.server_close

    def close_workbench() -> None:
        hub.close()
        for controller in list(hub.controllers.values()):
            controller.closed = True
            controller.suggestions.cancel()
        hub.workbench.close()
        hub.html_previews.close()
        close()

    original_shutdown = httpd.shutdown

    def shutdown() -> None:
        hub.close()
        original_shutdown()

    httpd.server_close = close_workbench
    httpd.shutdown = shutdown
    return httpd, hub


def address(httpd: ThreadingHTTPServer, hub: Hub) -> str:
    return f"http://127.0.0.1:{httpd.server_address[1]}/?token={hub.token}"
