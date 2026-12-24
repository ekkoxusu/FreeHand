"""Agent-to-agent (A2A) messages, thread sessions, queues and wake-up delivery between bots.

Messages live under $FREEHAND_HOME/messages/<thread_id>.json. Each thread keeps one persistent session per
participating bot. Every bot has a serial FIFO auto-run queue; a global semaphore caps concurrent runs.
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any, Callable

from freehand import bots, session
from freehand.runtime import auth

THREAD_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")
RATE_WINDOW_S = 60.0


class A2AError(ValueError):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


def messages_dir() -> Path:
    return auth.home() / "messages"


def _no_runner(bot_id: str, session_id: str, text: str) -> str:
    raise RuntimeError("no agent runner is configured for bot auto-runs")


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


class A2AService:
    def __init__(self, *, home: Path | None = None, runner: Callable[[str, str, str], str] | None = None,
                 clock: Callable[[], float] | None = None, max_hops: int = 8, rate_limit: int = 10,
                 queue_limit: int = 50, concurrency: int = 2, call_timeout: float = 120.0,
                 call_timeout_max: float = 600.0, recover: bool = True) -> None:
        self.home = Path(home) if home else auth.home()
        self.dir = self.home / "messages"
        self.dir.mkdir(parents=True, exist_ok=True)
        self.runner: Callable[[str, str, str], str] = runner or _no_runner
        self.clock = clock or time.time
        self.max_hops = max(1, int(max_hops))
        self.rate_limit = int(rate_limit)
        self.queue_limit = int(queue_limit)
        self.call_timeout = float(call_timeout)
        self.call_timeout_max = float(call_timeout_max)
        self.sem = threading.BoundedSemaphore(max(1, int(concurrency)))
        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.queues: dict[str, deque[str]] = {}
        self.active: dict[str, dict[str, Any]] = {}
        self.workers: dict[str, threading.Thread] = {}
        self.wake_times: dict[str, deque[float]] = {}
        self.waiters: dict[str, dict[str, Any]] = {}
        self.pending = 0
        self.closed = False
        self.audit_path = self.dir / "audit.jsonl"
        if recover:
            self.recover()

    # ---- storage ------------------------------------------------------------------------------------------------ #
    def _thread_path(self, thread_id: str) -> Path:
        if not THREAD_ID.fullmatch(str(thread_id)):
            raise A2AError("Invalid thread id.")
        return self.dir / f"{thread_id}.json"

    def _load_thread(self, thread_id: str) -> dict[str, Any] | None:
        try:
            data = json.loads(self._thread_path(thread_id).read_text(encoding="utf-8"))
        except (FileNotFoundError, ValueError, A2AError):
            return None
        return data if isinstance(data, dict) and isinstance(data.get("messages"), list) else None

    def _save_thread(self, thread: dict[str, Any]) -> None:
        _atomic_write(self._thread_path(thread["thread_id"]),
                      json.dumps(thread, indent=1, ensure_ascii=False) + "\n")

    def _all_threads(self) -> list[dict[str, Any]]:
        found = []
        for path in sorted(self.dir.glob("*.json")):
            if path.name == "audit.jsonl":
                continue
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            if isinstance(data, dict) and isinstance(data.get("messages"), list):
                found.append(data)
        return found

    def _find_message(self, message_id: str) -> tuple[dict[str, Any], dict[str, Any]] | None:
        for thread in self._all_threads():
            for msg in thread["messages"]:
                if msg.get("id") == message_id:
                    return thread, msg
        return None

    def _audit(self, **fields: Any) -> None:
        rec = {"time": self.clock(), **fields}
        with self.lock:
            try:
                with open(self.audit_path, "a", encoding="utf-8") as f:
                    f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            except OSError:
                pass

    # ---- validation and limits ---------------------------------------------------------------------------------- #
    def _require_bot(self, bot_id: str) -> dict[str, Any]:
        bot = bots.find_bot(bot_id)
        if bot is None:
            raise A2AError(f"No bot is called {bot_id!r}.")
        if not bot.get("enabled", True):
            raise A2AError(f"Bot {bot_id!r} is disabled.")
        return bot

    def _check_capacity(self, bot_id: str) -> None:
        if self.rate_limit > 0:
            now = self.clock()
            q = self.wake_times.setdefault(bot_id, deque())
            while q and q[0] <= now - RATE_WINDOW_S:
                q.popleft()
            if len(q) >= self.rate_limit:
                raise A2AError(f"rate limit exceeded: bot {bot_id!r} may be woken at most "
                               f"{self.rate_limit} times per minute.")
        if len(self.queues.get(bot_id, ())) >= self.queue_limit:
            raise A2AError(f"queue limit exceeded for bot {bot_id!r} (max {self.queue_limit} queued messages).")

    def _push_locked(self, bot_id: str, message_id: str, *, record_wake: bool = True) -> None:
        q = self.queues.setdefault(bot_id, deque())
        q.append(message_id)
        if record_wake and self.rate_limit > 0:
            self.wake_times.setdefault(bot_id, deque()).append(self.clock())
        self.pending += 1
        worker = self.workers.get(bot_id)
        if worker is None or not worker.is_alive():
            worker = threading.Thread(target=self._worker, args=(bot_id,), name=f"freehand-a2a-{bot_id}",
                                      daemon=True)
            self.workers[bot_id] = worker
            worker.start()
        self.cond.notify_all()

    def _reject(self, bot_id: str, reason: str, error: Exception, **extra: Any) -> A2AError:
        self._audit(event="rejected", bot=bot_id, reason=reason, error=str(error), **extra)
        return error if isinstance(error, A2AError) else A2AError(str(error))

    def _trace_for_send(self, sender: str) -> dict[str, Any]:
        run = self.active.get(sender)
        if run:
            return {"origin": run["trace"]["origin"], "hop": int(run["trace"]["hop"]) + 1}
        return {"origin": sender, "hop": 1}

    # ---- public API --------------------------------------------------------------------------------------------- #
    def send_message(self, sender: str, to: str, *, type: str = "ask", subject: str = "", body: str = "",
                     thread_id: str | None = None) -> dict[str, Any]:
        if type not in ("ask", "tell"):
            raise A2AError("type must be ask or tell.")
        self._require_bot(sender)
        self._require_bot(to)
        if sender == to:
            raise A2AError("A bot cannot send a message to itself.")
        with self.lock:
            trace = self._trace_for_send(sender)
            if trace["hop"] > self.max_hops:
                err = A2AError(f"hop limit exceeded ({self.max_hops}): refusing to send to {to!r}.")
                raise self._reject(sender, "hop", err, to=to, hop=trace["hop"])
            if thread_id is None and sender in self.active:
                active = self.active[sender]
                existing = self._load_thread(active["thread_id"])
                if existing and to in (existing.get("participants") or []):
                    thread_id = active["thread_id"]
            thread = self._load_thread(thread_id) if thread_id else None
            if thread_id and thread is None:
                if not THREAD_ID.fullmatch(str(thread_id)):
                    raise A2AError("Invalid thread id.")
            if thread is None:
                thread_id = thread_id or uuid.uuid4().hex
                thread = {"thread_id": thread_id, "created": self.clock(), "subject": subject,
                          "participants": [], "sessions": {}, "messages": []}
            participants = thread.setdefault("participants", [])
            for who in (sender, to):
                if who not in participants:
                    participants.append(who)
            try:
                self._check_capacity(to)
            except A2AError as exc:
                raise self._reject(sender, "rate" if "rate" in str(exc) else "queue", exc, to=to) from None
            msg = {"id": uuid.uuid4().hex, "thread_id": thread_id, "from": sender, "to": to, "type": type,
                   "subject": str(subject or ""), "body": str(body or ""), "time": self.clock(),
                   "trace": trace, "status": "queued", "read": False}
            if not thread.get("subject") and subject:
                thread["subject"] = str(subject)
            thread["messages"].append(msg)
            self._save_thread(thread)
            self._push_locked(to, msg["id"])
            return dict(msg)

    def notify_message(self, sender: str, to: str, *, subject: str = "", body: str = "",
                       thread_id: str | None = None) -> dict[str, Any]:
        """Deliver a tell into a bot's inbox without queueing, waking or auto-running it."""
        self._require_bot(sender)
        self._require_bot(to)
        if sender == to:
            raise A2AError("A bot cannot send a message to itself.")
        with self.lock:
            trace = self._trace_for_send(sender)
            if trace["hop"] > self.max_hops:
                err = A2AError(f"hop limit exceeded ({self.max_hops}): refusing to notify {to!r}.")
                raise self._reject(sender, "hop", err, to=to, hop=trace["hop"])
            thread = self._load_thread(thread_id) if thread_id else None
            if thread_id and thread is None:
                if not THREAD_ID.fullmatch(str(thread_id)):
                    raise A2AError("Invalid thread id.")
                thread = {"thread_id": thread_id, "created": self.clock(), "subject": subject,
                          "participants": [], "sessions": {}, "messages": []}
            if thread is None:
                thread_id = uuid.uuid4().hex
                thread = {"thread_id": thread_id, "created": self.clock(), "subject": subject,
                          "participants": [], "sessions": {}, "messages": []}
            participants = thread.setdefault("participants", [])
            for who in (sender, to):
                if who not in participants:
                    participants.append(who)
            msg = {"id": uuid.uuid4().hex, "thread_id": thread_id, "from": sender, "to": to, "type": "tell",
                   "subject": str(subject or ""), "body": str(body or ""), "time": self.clock(),
                   "trace": trace, "status": "done", "read": False}
            if not thread.get("subject") and subject:
                thread["subject"] = str(subject)
            thread["messages"].append(msg)
            self._save_thread(thread)
            return dict(msg)

    def inbox(self, bot_id: str, unread_only: bool = False) -> list[dict[str, Any]]:
        with self.lock:
            rows = [dict(msg) for thread in self._all_threads() for msg in thread["messages"]
                    if msg.get("to") == bot_id and (not unread_only or not msg.get("read"))]
        return sorted(rows, key=lambda m: m.get("time", 0))

    def unread_count(self, bot_id: str) -> int:
        return len(self.inbox(bot_id, unread_only=True))

    def threads(self, bot_id: str) -> list[dict[str, Any]]:
        with self.lock:
            rows = []
            for thread in self._all_threads():
                msgs = [m for m in thread["messages"] if m.get("to") == bot_id or m.get("from") == bot_id]
                if not msgs:
                    continue
                last = max(msgs, key=lambda m: m.get("time", 0))
                rows.append({"thread_id": thread["thread_id"], "subject": thread.get("subject") or "",
                             "participants": list(thread.get("participants") or []),
                             "sessions": dict(thread.get("sessions") or {}),
                             "last_time": last.get("time", 0), "last_type": last.get("type"),
                             "last_status": last.get("status"), "last_body": last.get("body", "")[:200],
                             "unread": sum(1 for m in msgs if m.get("to") == bot_id and not m.get("read")),
                             "count": len(msgs)})
        return sorted(rows, key=lambda r: r["last_time"], reverse=True)

    def read_thread(self, bot_id: str, thread_id: str) -> dict[str, Any]:
        with self.lock:
            thread = self._load_thread(thread_id)
            if thread is None:
                raise A2AError(f"No thread {thread_id!r}.", 404)
            if bot_id not in (thread.get("participants") or []) and bot_id not in (thread.get("sessions") or {}):
                raise A2AError(f"Bot {bot_id!r} is not part of thread {thread_id!r}.", 403)
            changed = False
            for msg in thread["messages"]:
                if msg.get("to") == bot_id and not msg.get("read"):
                    msg["read"] = True
                    changed = True
            if changed:
                self._save_thread(thread)
            return {"thread_id": thread_id, "subject": thread.get("subject") or "",
                    "participants": list(thread.get("participants") or []),
                    "sessions": dict(thread.get("sessions") or {}),
                    "messages": [dict(m) for m in thread["messages"]]}

    def reply(self, sender: str, message_id: str, body: str) -> dict[str, Any]:
        self._require_bot(sender)
        with self.lock:
            found = self._find_message(message_id)
            if found is None:
                raise A2AError(f"No message {message_id!r}.", 404)
            thread, parent = found
            if parent.get("to") != sender:
                raise A2AError(f"Message {message_id!r} was not addressed to bot {sender!r}.", 403)
            active = self.active.get(sender)
            if active and active["thread_id"] == thread["thread_id"]:
                active["replied"] = True
            return self._append_reply(sender, thread, parent, str(body or ""), explicit=True)

    def _append_reply(self, sender: str, thread: dict[str, Any], parent: dict[str, Any], body: str,
                      *, explicit: bool) -> dict[str, Any]:
        hop = int(parent.get("trace", {}).get("hop", 1)) + 1
        if hop > self.max_hops:
            err = A2AError(f"hop limit exceeded ({self.max_hops}): refusing to reply in thread "
                           f"{thread['thread_id']!r}.")
            raise self._reject(sender, "hop", err, thread_id=thread["thread_id"], hop=hop)
        waiter = self.waiters.get(parent["id"])
        timed_out = parent.get("status") == "timeout"
        wake_target = None if (waiter or timed_out) else parent.get("from")
        if wake_target:
            try:
                self._check_capacity(wake_target)
            except A2AError as exc:
                raise self._reject(sender, "rate" if "rate" in str(exc) else "queue", exc,
                                   to=wake_target) from None
        subject = str(parent.get("subject") or "")
        if subject and not subject.lower().startswith("re:"):
            subject = f"Re: {subject}"
        msg = {"id": uuid.uuid4().hex, "thread_id": thread["thread_id"], "from": sender,
               "to": parent.get("from"), "type": "reply", "subject": subject, "body": body,
               "time": self.clock(), "trace": {"origin": parent.get("trace", {}).get("origin", sender), "hop": hop},
               "status": "done" if (waiter or timed_out) else "queued", "read": False,
               "reply_to": parent["id"]}
        thread["messages"].append(msg)
        if waiter is not None:
            waiter["result"] = {"status": "ok", "reply": body, "message_id": msg["id"],
                                "thread_id": thread["thread_id"], "thread_message_id": parent["id"]}
            if parent.get("status") not in ("timeout", "failed"):
                parent["status"] = "done"
            self._save_thread(thread)
            waiter["event"].set()
        else:
            self._save_thread(thread)
            if wake_target:
                self._push_locked(wake_target, msg["id"])
        return dict(msg)

    def call_bot(self, sender: str, to: str, task: str, timeout_s: float | None = None) -> dict[str, Any]:
        self._require_bot(sender)
        self._require_bot(to)
        if sender == to:
            raise A2AError("A bot cannot call itself.")
        if not isinstance(task, str) or not task.strip():
            raise A2AError("task must not be empty.")
        try:
            timeout = self.call_timeout if timeout_s is None else float(timeout_s)
        except (TypeError, ValueError):
            raise A2AError("timeout_s must be a number.") from None
        if not (timeout > 0):
            raise A2AError("timeout_s must be positive.")
        timeout = min(timeout, self.call_timeout_max)
        with self.lock:
            for bot_id, run in self.active.items():
                if bot_id not in (sender, to):
                    continue
                thread = self._load_thread(run["thread_id"])
                if thread and {sender, to} <= set(thread.get("participants") or []):
                    err = A2AError(f"cannot synchronously call_bot in the same thread between {sender!r} and {to!r}; "
                                   "use send_message and reply instead.")
                    raise self._reject(sender, "mutual_call", err, to=to, thread_id=run["thread_id"])
            trace = self._trace_for_send(sender)
            if trace["hop"] > self.max_hops:
                err = A2AError(f"hop limit exceeded ({self.max_hops}): refusing to call {to!r}.")
                raise self._reject(sender, "hop", err, to=to, hop=trace["hop"])
            try:
                self._check_capacity(to)
            except A2AError as exc:
                raise self._reject(sender, "rate" if "rate" in str(exc) else "queue", exc, to=to) from None
            thread_id = uuid.uuid4().hex
            thread = {"thread_id": thread_id, "created": self.clock(), "subject": "call_bot",
                      "participants": [sender, to], "sessions": {}, "messages": []}
            msg = {"id": uuid.uuid4().hex, "thread_id": thread_id, "from": sender, "to": to, "type": "ask",
                   "subject": "call_bot", "body": task, "time": self.clock(), "trace": trace,
                   "status": "queued", "read": False}
            thread["messages"].append(msg)
            self._save_thread(thread)
            waiter = {"event": threading.Event(), "result": None, "message_id": msg["id"], "thread_id": thread_id}
            self.waiters[msg["id"]] = waiter
            self._push_locked(to, msg["id"])
        waiter["event"].wait(timeout)
        with self.lock:
            self.waiters.pop(msg["id"], None)
            if waiter["result"] is not None:
                return dict(waiter["result"])
            thread = self._load_thread(thread_id) or thread
            for m in thread["messages"]:
                if m.get("id") == msg["id"] and m.get("status") in ("queued", "processing"):
                    m["status"] = "timeout"
                    m["error"] = f"call_bot timed out after {timeout:g}s"
                    self._save_thread(thread)
            self._audit(event="timeout", bot=sender, to=to, message_id=msg["id"], thread_id=thread_id,
                        timeout_s=timeout)
            return {"status": "timeout", "error": f"call_bot to {to!r} timed out after {timeout:g}s",
                    "message_id": msg["id"], "thread_id": thread_id}

    # ---- worker ------------------------------------------------------------------------------------------------- #
    def _worker(self, bot_id: str) -> None:
        while True:
            with self.cond:
                while not self.closed and not self.queues.get(bot_id):
                    self.cond.wait(0.5)
                if self.closed:
                    return
                message_id = self.queues[bot_id].popleft()
            with self.sem:
                if self.closed:
                    with self.cond:
                        self.pending = max(0, self.pending - 1)
                        self.cond.notify_all()
                    return
                try:
                    self._process(bot_id, message_id)
                except Exception as exc:  # noqa: BLE001
                    self._fail(bot_id, message_id, exc)
                finally:
                    with self.cond:
                        self.pending = max(0, self.pending - 1)
                        self.cond.notify_all()

    def _fail(self, bot_id: str, message_id: str, exc: Exception) -> None:
        with self.lock:
            self.active.pop(bot_id, None)
            found = self._find_message(message_id)
            if found is None:
                return
            thread, msg = found
            if msg.get("status") in ("queued", "processing"):
                msg["status"] = "failed"
                msg["error"] = f"{exc.__class__.__name__}: {exc}"[:500]
                self._save_thread(thread)

    def _session_for(self, bot_id: str, thread: dict[str, Any], msg: dict[str, Any]) -> str:
        with self.lock:
            thread = self._load_thread(thread["thread_id"]) or thread
            sid = (thread.get("sessions") or {}).get(bot_id)
            if sid and (session.sessions_dir() / sid / "session.json").is_file():
                return sid
            work = bots.workspace(bots.get_bot(bot_id))
            d = session.create(work, interactive=True, web=True, bot=bot_id)
            other = msg.get("from") if msg.get("to") == bot_id else msg.get("to")
            subject = thread.get("subject") or msg.get("subject") or "(no subject)"
            session.set_title(d, f"↔ {other}: {subject}"[:200])
            thread.setdefault("sessions", {})[bot_id] = d.name
            self._save_thread(thread)
            return d.name

    def _process(self, bot_id: str, message_id: str) -> None:
        with self.lock:
            found = self._find_message(message_id)
            if found is None:
                return
            thread, msg = found
            if msg.get("status") != "queued":
                return
            msg["status"] = "processing"
            self._save_thread(thread)
        sid = self._session_for(bot_id, thread, msg)
        run = {"message_id": msg["id"], "thread_id": thread["thread_id"], "trace": dict(msg.get("trace") or {}),
               "replied": False, "session_id": sid, "started": self.clock()}
        with self.lock:
            self.active[bot_id] = run
        header = (f"[A2A message id={msg['id']} thread={thread['thread_id']} from={msg.get('from')} "
                  f"to={msg.get('to')} type={msg.get('type')}]")
        subject = f"Subject: {msg['subject']}\n" if msg.get("subject") else ""
        text = f"{header}\n{subject}\n{msg.get('body', '')}"
        try:
            final = self.runner(bot_id, sid, text)
        except Exception as exc:  # noqa: BLE001
            with self.lock:
                if self.active.get(bot_id) is run:
                    self.active.pop(bot_id, None)
                if not self.closed:
                    found = self._find_message(message_id)
                    if found:
                        th, m = found
                        if m.get("status") == "processing":
                            m["status"] = "failed"
                            m["error"] = f"{exc.__class__.__name__}: {exc}"[:500]
                            self._save_thread(th)
            return
        with self.lock:
            if self.active.get(bot_id) is run:
                self.active.pop(bot_id, None)
            if self.closed:
                return
        final_text = final if isinstance(final, str) else (str(final) if final is not None else "")
        if msg.get("type") == "ask" and not run["replied"] and final_text.strip():
            with self.lock:
                found = self._find_message(message_id)
                if found:
                    th, m = found
                    try:
                        self._append_reply(bot_id, th, m, final_text, explicit=False)
                    except A2AError as exc:
                        self._audit(event="auto_reply_rejected", bot=bot_id, message_id=message_id,
                                    thread_id=th["thread_id"], error=str(exc))
        with self.lock:
            found = self._find_message(message_id)
            if found:
                th, m = found
                if m.get("status") in ("queued", "processing"):
                    m["status"] = "done"
                    self._save_thread(th)

    # ---- lifecycle and recovery ---------------------------------------------------------------------------------- #
    def recover(self) -> None:
        with self.lock:
            queued: list[tuple[float, str, str]] = []
            for thread in self._all_threads():
                changed = False
                for msg in thread["messages"]:
                    status = msg.get("status")
                    if status == "processing":
                        msg["status"] = "failed"
                        msg["error"] = "interrupted by server restart"
                        changed = True
                    elif status == "queued":
                        queued.append((float(msg.get("time") or 0), msg.get("to") or "", msg.get("id") or ""))
                if changed:
                    self._save_thread(thread)
            for _, to, message_id in sorted(queued):
                if to and message_id and bots.find_bot(to) is not None:
                    self._push_locked(to, message_id, record_wake=False)

    def wait_idle(self, timeout: float = 10.0) -> bool:
        end = time.time() + timeout
        with self.cond:
            while self.pending > 0 or self.active:
                left = end - time.time()
                if left <= 0:
                    return False
                self.cond.wait(min(0.2, left))
            return True

    def close(self) -> None:
        with self.cond:
            self.closed = True
            self.cond.notify_all()
        for worker in list(self.workers.values()):
            worker.join(0.5)
