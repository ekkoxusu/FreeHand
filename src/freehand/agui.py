"""AG-UI 1.0 HTTP + SSE endpoint for FreeHand (`POST /ag-ui`).

A React or any AG-UI client sends a RunAgentInput and receives a stream of typed AG-UI events. Each thread maps to a
FreeHand web session (its id, or a thread id we remember); the native `render_ui` tool call is streamed as standard
TOOL_CALL_* events whose arguments carry the json-render spec, and the React frontend renders it with json-render.
"""
from __future__ import annotations

import base64
import binascii
import json
import queue
import time
import uuid
from pathlib import Path
from typing import Any, Iterator

from freehand import attachments, bots, session
from freehand.control import ControlError, Controller

PROTOCOL_VERSION = "1.0"
IMAGE_MAX = attachments.OUTPUT_MAX
PING_EVERY_S = 5.0


def _now_ms() -> int:
    return int(time.time() * 1000)


def _ev(kind: str, **fields: Any) -> dict[str, Any]:
    return {"type": kind, "timestamp": _now_ms(), **fields}


def _user_content(message: dict[str, Any]) -> tuple[str, list[tuple[str, bytes]]]:
    """Extract text and inline images from an AG-UI user message (string or ContentPart[])."""
    content = message.get("content")
    texts: list[str] = []
    images: list[tuple[str, bytes]] = []
    if isinstance(content, str):
        texts.append(content)
    elif isinstance(content, list):
        for part in content:
            if not isinstance(part, dict):
                continue
            kind = part.get("type")
            if kind in ("text", "input_text", "output_text") and isinstance(part.get("text"), str):
                texts.append(part["text"])
                continue
            if kind == "image":
                source = part.get("source") if isinstance(part.get("source"), dict) else {}
                value = source.get("value") if source.get("type") == "data" else None
                mime = str(source.get("mimeType") or "image/png")
                if not isinstance(value, str):
                    continue
                if value.startswith("data:") and "," in value:
                    value = value.split(",", 1)[1]
                try:
                    raw = base64.b64decode(value, validate=True)
                except (ValueError, binascii.Error):
                    continue
                if raw and len(raw) <= IMAGE_MAX and len(images) < 4:
                    ext = "png" if "png" in mime else "jpg" if "jpeg" in mime or "jpg" in mime else "webp"
                    images.append((f"image{len(images) + 1}.{ext}", raw))
            elif kind == "image_url":
                url = part.get("image_url")
                url = url.get("url") if isinstance(url, dict) else url
                if isinstance(url, str) and url.startswith("data:"):
                    meta, _, value = url.partition(",")
                    mime = meta[5:].split(";", 1)[0] or "image/png"
                    try:
                        raw = base64.b64decode(value, validate=True)
                    except (ValueError, binascii.Error):
                        continue
                    if raw and len(raw) <= IMAGE_MAX and len(images) < 4:
                        ext = "png" if "png" in mime else "jpg"
                        images.append((f"image{len(images) + 1}.{ext}", raw))
    return "\n".join(t for t in texts if t.strip()).strip(), images


def _controller_for_thread(hub: Any, thread_id: str, bot: str | None = None) -> Controller:
    """The session a thread id names, or a fresh web chat session the first time a thread is used."""
    if thread_id and "/" not in thread_id and thread_id not in (".", ".."):
        d = session.sessions_dir() / thread_id
        if (d / "session.json").is_file():
            c = hub.controller(thread_id)
            hub.wire_controller(c)
            return c
    mapped = hub.agui_threads.get(thread_id)
    if mapped:
        c = hub.controller(mapped)
        hub.wire_controller(c)
        return c
    bot_id = bot or "default"
    bot_info = bots.get_bot(bot_id)
    d = session.create(bots.workspace(bot_info), interactive=True, web=True, bot=bot_id)
    with hub.lock:
        c = Controller(d, Path(session.info(d)["cwd"]))
        hub.controllers[d.name] = c
        hub.agui_threads[thread_id] = d.name
    hub.wire_controller(c)
    return c


def stream_events(hub: Any, body: dict[str, Any]) -> Iterator[dict[str, Any] | None]:
    """Yield AG-UI events for one run; `None` is a heartbeat comment for the SSE writer."""
    thread_id = str(body.get("threadId") or "") or uuid.uuid4().hex
    run_id = str(body.get("runId") or "") or uuid.uuid4().hex
    yield _ev("RUN_STARTED", threadId=thread_id, runId=run_id, protocolVersion=PROTOCOL_VERSION)
    try:
        c = _controller_for_thread(hub, thread_id, str(body.get("bot") or "default"))
    except Exception as exc:  # noqa: BLE001
        yield _ev("RUN_ERROR", message=f"Could not open the session: {exc}", code="session_error")
        return
    messages = body.get("messages") if isinstance(body.get("messages"), list) else []
    user_msg = next((m for m in reversed(messages) if isinstance(m, dict) and m.get("role") == "user"), None)
    if user_msg is None:
        yield _ev("RUN_ERROR", message="RunAgentInput has no user message.", code="no_user_message")
        return
    text, images = _user_content(user_msg)
    if not text and not images:
        yield _ev("RUN_ERROR", message="The user message is empty.", code="empty_message")
        return
    text = hub.expand(c, text)

    inbox: queue.Queue[dict[str, Any]] = queue.Queue()
    with c.lock:
        c.listeners.append(inbox.put)
    try:
        try:
            c.send(text, images, mode="steer")
        except ControlError as exc:
            yield _ev("RUN_ERROR", message=str(exc), code="refused")
            return

        text_id: str | None = None
        reasoning_span: str | None = None
        reasoning_msg: str | None = None
        tools: dict[str, dict[str, Any]] = {}
        error_message: str | None = None
        interrupted = False
        turn_stats: dict[str, Any] = {}

        def end_text() -> list[dict[str, Any]]:
            nonlocal text_id
            if text_id is None:
                return []
            out = [_ev("TEXT_MESSAGE_END", messageId=text_id)]
            text_id = None
            return out

        def end_reasoning() -> list[dict[str, Any]]:
            nonlocal reasoning_span, reasoning_msg
            out: list[dict[str, Any]] = []
            if reasoning_msg is not None:
                out.append(_ev("REASONING_MESSAGE_END", messageId=reasoning_msg))
                reasoning_msg = None
            if reasoning_span is not None:
                out.append(_ev("REASONING_END", messageId=reasoning_span))
                reasoning_span = None
            return out

        last_beat = time.monotonic()
        while True:
            try:
                event = inbox.get(timeout=0.5)
            except queue.Empty:
                if time.monotonic() - last_beat >= PING_EVERY_S:
                    last_beat = time.monotonic()
                    yield None
                continue
            kind = event.get("type")
            if kind == "text":
                delta = str(event.get("delta") or "")
                if not delta:
                    continue
                for e in end_reasoning():
                    yield e
                if text_id is None:
                    text_id = uuid.uuid4().hex
                    yield _ev("TEXT_MESSAGE_START", messageId=text_id, role="assistant")
                yield _ev("TEXT_MESSAGE_CONTENT", messageId=text_id, delta=delta)
            elif kind == "reasoning":
                delta = str(event.get("delta") or "")
                if not delta:
                    continue
                for e in end_text():
                    yield e
                if reasoning_span is None:
                    reasoning_span = uuid.uuid4().hex
                    yield _ev("REASONING_START", messageId=reasoning_span)
                    reasoning_msg = uuid.uuid4().hex
                    yield _ev("REASONING_MESSAGE_START", messageId=reasoning_msg, role="reasoning")
                yield _ev("REASONING_MESSAGE_CONTENT", messageId=reasoning_msg, delta=delta)
            elif kind in ("block_end", "model_call"):
                for e in end_text() + end_reasoning():
                    yield e
            elif kind == "tool_start":
                for e in end_reasoning() + end_text():
                    yield e
                name = str(event.get("name") or "")
                args = event.get("args") if isinstance(event.get("args"), dict) else {}
                call_id = str(event.get("callId") or uuid.uuid4().hex)
                tools[call_id] = {"id": call_id, "name": name}
                yield _ev("TOOL_CALL_START", toolCallId=call_id, toolCallName=name)
                yield _ev("TOOL_CALL_ARGS", toolCallId=call_id, delta=json.dumps(args, ensure_ascii=False))
                yield _ev("TOOL_CALL_END", toolCallId=call_id)
            elif kind == "tool_end":
                for e in end_text() + end_reasoning():
                    yield e
                call_id = str(event.get("callId") or next(reversed(tools), ""))
                tool = tools.pop(call_id, None)
                if tool is not None:
                    was_interrupted = bool(event.get("interrupted")) or event.get("status") == "interrupted"
                    ok = False if was_interrupted else bool(event.get("ok", True))
                    status = "interrupted" if was_interrupted else str(event.get("status") or "")
                    yield _ev("TOOL_CALL_RESULT", messageId=uuid.uuid4().hex, toolCallId=tool["id"],
                              content=str(event.get("output") or ""), ok=ok, status=status,
                              **({"interrupted": True} if was_interrupted else {}))
            elif kind == "turn_end":
                for e in end_text() + end_reasoning():
                    yield e
                status = str(event.get("status") or "")
                turn_stats = {k: event[k] for k in (
                    "elapsed_s", "model_calls", "tool_calls", "bash_calls", "failed_calls", "interrupted_calls"
                ) if k in event}
                if status == "error":
                    error_message = str(event.get("summary") or "The run failed.")
                elif status == "interrupted":
                    interrupted = True
            elif kind == "idle":
                for e in end_text() + end_reasoning():
                    yield e
                if error_message is not None:
                    yield _ev("RUN_ERROR", message=error_message, code="agent_error", **turn_stats)
                elif interrupted:
                    yield _ev("RUN_FINISHED", threadId=thread_id, runId=run_id,
                              outcome={"type": "cancelled"}, **turn_stats)
                else:
                    yield _ev("RUN_FINISHED", threadId=thread_id, runId=run_id, **turn_stats)
                return
    finally:
        with c.lock:
            if inbox.put in c.listeners:
                c.listeners.remove(inbox.put)
