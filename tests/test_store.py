"""Shared store module: atomic JSON/text writes, private permissions, failure cleanup and file locks."""
from __future__ import annotations

import os
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from freehand.runtime import store

RUNTIME_DIR = str(Path(store.__file__).resolve().parent)

INCREMENT_CODE = """
import sys
sys.path.insert(0, sys.argv[1])
import store
path = sys.argv[2]
for _ in range(int(sys.argv[3])):
    with store.locked(path):
        data = store.read_json(path, default={"n": 0})
        data["n"] += 1
        store.write_json(path, data)
"""


def _increment(path: Path, rounds: int, errors: list[BaseException]) -> None:
    try:
        for _ in range(rounds):
            with store.locked(path):
                data = store.read_json(path, default={"n": 0})
                data["n"] += 1
                store.write_json(path, data)
    except BaseException as exc:  # noqa: BLE001 - surfaced by the caller
        errors.append(exc)


def test_write_json_and_text_private_permissions_and_round_trip(tmp_path):
    folder = tmp_path / "state" / "nested"
    path = folder / "state.json"
    store.write_json(path, {"name": "任务板", "n": 1})
    if os.name != "nt":
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        assert stat.S_IMODE(folder.stat().st_mode) == 0o700
    assert store.read_json(path) == {"name": "任务板", "n": 1}
    assert [p.name for p in folder.iterdir()] == ["state.json"]
    assert path.read_text(encoding="utf-8").endswith("\n")

    text_path = folder / "soul.md"
    store.write_text(text_path, "remember this\n")
    assert store.read_text(text_path) == "remember this\n"
    if os.name != "nt":
        assert stat.S_IMODE(text_path.stat().st_mode) == 0o600

    loose = tmp_path / "loose"
    loose.mkdir()
    if os.name != "nt":
        os.chmod(loose, 0o755)
        store.write_json(loose / "item.json", {"id": 1})
        assert stat.S_IMODE(loose.stat().st_mode) == 0o700
        assert stat.S_IMODE((loose / "item.json").stat().st_mode) == 0o600


def test_old_loosely_permissioned_files_stay_readable_and_are_tightened_on_write(tmp_path):
    path = tmp_path / "state.json"
    path.write_text('{"old": true}\n', encoding="utf-8")
    if os.name != "nt":
        os.chmod(path, 0o644)
    assert store.read_json(path) == {"old": True}
    store.write_json(path, {"old": False})
    assert store.read_json(path) == {"old": False}
    if os.name != "nt":
        assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_failed_write_keeps_old_file_and_removes_temp_file(tmp_path, monkeypatch):
    path = tmp_path / "state.json"
    store.write_json(path, {"keep": 1})
    before = set(tmp_path.iterdir())

    def fail(*args, **kwargs):
        raise OSError("disk full")

    with monkeypatch.context() as m:
        m.setattr(store.os, "replace", fail)
        with pytest.raises(OSError, match="disk full"):
            store.write_json(path, {"keep": 2})
    assert store.read_json(path) == {"keep": 1}
    assert set(tmp_path.iterdir()) == before
    store.write_json(path, {"keep": 3})
    assert store.read_json(path) == {"keep": 3}
    assert not list(tmp_path.glob(".*.tmp"))


def test_read_json_missing_corrupt_and_defaults(tmp_path):
    missing = tmp_path / "missing.json"
    with pytest.raises(FileNotFoundError):
        store.read_json(missing)
    assert store.read_json(missing, default={"d": 1}) == {"d": 1}
    assert store.read_text(missing, default="") == ""
    with pytest.raises(FileNotFoundError):
        store.read_text(missing)

    corrupt = tmp_path / "corrupt.json"
    corrupt.write_text("{not json", encoding="utf-8")
    with pytest.raises(ValueError):
        store.read_json(corrupt)
    with pytest.raises(ValueError):
        store.read_json(corrupt, default=None)


def test_locked_creates_sibling_lock_file_and_serializes_threads(tmp_path):
    path = tmp_path / "state.json"
    store.write_json(path, {"n": 0})
    errors: list[BaseException] = []
    threads = [threading.Thread(target=_increment, args=(path, 15, errors)) for _ in range(4)]
    with store.locked(path):
        lock_file = path.with_name(path.name + ".lock")
        assert lock_file.is_file()
        if os.name != "nt":
            assert stat.S_IMODE(lock_file.stat().st_mode) == 0o600
        for t in threads:
            t.start()
        # Other threads cannot enter the same lock while this thread holds it.
        time.sleep(0.1)
        assert all(t.is_alive() for t in threads)
    for t in threads:
        t.join(timeout=20)
    assert not errors
    assert store.read_json(path) == {"n": 60}


@pytest.mark.parametrize("fcntl_available", [True, False])
def test_locked_serializes_threads_with_and_without_fcntl(tmp_path, monkeypatch, fcntl_available):
    if not fcntl_available:
        monkeypatch.setattr(store, "fcntl", None)
    path = tmp_path / "state.json"
    errors: list[BaseException] = []
    threads = [threading.Thread(target=_increment, args=(path, 12, errors)) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=20)
    assert not errors
    assert store.read_json(path) == {"n": 48}


def test_locked_is_reentrant_in_the_same_thread(tmp_path):
    path = tmp_path / "state.json"
    done = threading.Event()
    errors: list[BaseException] = []

    def nested() -> None:
        try:
            with store.locked(path):
                with store.locked(path):
                    store.write_json(path, {"nested": True})
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)
        finally:
            done.set()

    thread = threading.Thread(target=nested, daemon=True)
    thread.start()
    assert done.wait(5), "nested locked() deadlocked"
    assert not errors
    assert store.read_json(path) == {"nested": True}


@pytest.mark.skipif(store.fcntl is None, reason="cross-process locking needs fcntl")
def test_locked_serializes_across_processes_and_writes_do_not_lose_updates(tmp_path):
    path = tmp_path / "state.json"
    store.write_json(path, {"n": 0})
    procs = [subprocess.Popen([sys.executable, "-c", INCREMENT_CODE, RUNTIME_DIR, str(path), "20"])
             for _ in range(3)]
    for proc in procs:
        assert proc.wait(timeout=30) == 0
    assert store.read_json(path) == {"n": 60}

    log = tmp_path / "order.log"
    other = tmp_path / "other.json"
    holder_code = """
import sys, time
sys.path.insert(0, sys.argv[1])
import store
with store.locked(sys.argv[2]):
    with open(sys.argv[3], "a", encoding="utf-8") as log:
        log.write("holder-start\\n")
    time.sleep(0.5)
    with open(sys.argv[3], "a", encoding="utf-8") as log:
        log.write("holder-end\\n")
"""
    waiter_code = """
import sys
sys.path.insert(0, sys.argv[1])
import store
with store.locked(sys.argv[2]):
    with open(sys.argv[3], "a", encoding="utf-8") as log:
        log.write("waiter\\n")
"""
    holder = subprocess.Popen([sys.executable, "-c", holder_code, RUNTIME_DIR, str(other), str(log)])
    deadline = time.time() + 15
    while time.time() < deadline:
        if log.exists() and "holder-start" in log.read_text(encoding="utf-8"):
            break
        time.sleep(0.02)
    else:
        holder.kill()
        pytest.fail("holder process did not acquire the lock")
    waiter = subprocess.Popen([sys.executable, "-c", waiter_code, RUNTIME_DIR, str(other), str(log)])
    assert holder.wait(timeout=20) == 0
    assert waiter.wait(timeout=20) == 0
    assert log.read_text(encoding="utf-8").splitlines() == ["holder-start", "holder-end", "waiter"]
