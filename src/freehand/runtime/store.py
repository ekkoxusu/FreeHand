"""Atomic JSON/text files and file locks for Freehand's persisted state.

Standard library only, Python 3.9+. Every module that keeps JSON or private text on disk goes through this
interface so permissions (files 0600, folders 0700), atomic replacement and cross-process serialization are
defined once.
"""
from __future__ import annotations

import contextlib
import json
import os
import threading
import uuid
from pathlib import Path
from typing import Any, Iterator

try:
    import fcntl
except ImportError:  # Windows: the in-process lock still serializes callers in this process
    fcntl = None  # type: ignore[assignment]

_MISSING = object()
_LOCKS: dict[str, threading.RLock] = {}
_LOCKS_GUARD = threading.Lock()
_DEPTH = threading.local()


def _ensure_dir(folder: Path) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(folder, 0o700)
    except OSError:
        pass


def _lock_for(key: str) -> threading.RLock:
    with _LOCKS_GUARD:
        lock = _LOCKS.get(key)
        if lock is None:
            lock = _LOCKS[key] = threading.RLock()
        return lock


def _atomic_write(path: Path, payload: bytes, mode: int) -> None:
    _ensure_dir(path.parent)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        try:
            with os.fdopen(fd, "wb") as fh:
                fd = -1
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
        finally:
            if fd >= 0:
                os.close(fd)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass


def write_json(path: Path | str, data: Any, *, mode: int = 0o600) -> None:
    """Replace *path* with JSON *data* atomically; a failed write leaves the old file and no temp behind."""
    p = Path(path)
    payload = (json.dumps(data, indent=1, ensure_ascii=False) + "\n").encode("utf-8")
    _atomic_write(p, payload, mode)


def write_text(path: Path | str, text: str, *, mode: int = 0o600) -> None:
    """Replace *path* with UTF-8 *text* atomically, with the same guarantees as write_json."""
    _atomic_write(Path(path), str(text).encode("utf-8"), mode)


def read_json(path: Path | str, *, default: Any = _MISSING) -> Any:
    """Parse JSON from *path*; a missing file returns *default* when given, else raises FileNotFoundError."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        if default is _MISSING:
            raise
        return default


def read_text(path: Path | str, *, default: Any = _MISSING) -> str:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read()
    except FileNotFoundError:
        if default is _MISSING:
            raise
        return default


@contextlib.contextmanager
def locked(path: Path | str) -> Iterator[None]:
    """Serialize a read-modify-write on *path* across threads and processes; re-entrant in one thread."""
    p = Path(path)
    key = str(p.resolve())
    lock = _lock_for(key)
    with lock:
        depths = getattr(_DEPTH, "depths", None)
        if depths is None:
            depths = _DEPTH.depths = {}
        depth = depths.get(key, 0)
        depths[key] = depth + 1
        fd: int | None = None
        try:
            if depth == 0:
                _ensure_dir(p if p.is_dir() else p.parent)
                lock_path = p.with_name(p.name + ".lock")
                fd = os.open(lock_path, os.O_RDWR | os.O_CREAT, 0o600)
                if fcntl is not None:
                    fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            depths[key] = depth
            if depth == 0 and fd is not None:
                try:
                    if fcntl is not None:
                        with contextlib.suppress(OSError):
                            fcntl.flock(fd, fcntl.LOCK_UN)
                finally:
                    os.close(fd)
