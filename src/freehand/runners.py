"""Remote runner nodes: registration, revocable per-node tokens, long-poll dispatch and job logs."""
from __future__ import annotations

import hashlib
import json
import os
import secrets
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from freehand.runtime import auth

ONLINE_TTL_S = 60.0
MAX_JOBS = 100
MAX_LOG_LINES = 2000
ALLOWED_DOWNLOADS = (
    "su-runner-darwin-arm64",
    "su-runner-linux-amd64",
    "su-runner-windows-amd64.exe",
)


class RunnerError(ValueError):
    status = 400


def _hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _atomic_write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{uuid.uuid4().hex[:6]}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def downloads_dir() -> Path:
    return auth.home() / "downloads"


def available_downloads() -> list[dict[str, Any]]:
    d = downloads_dir()
    out = []
    for name in ALLOWED_DOWNLOADS:
        p = d / name
        if p.is_file():
            out.append({"name": name, "size": p.stat().st_size, "url": f"/api/runners/download/{name}"})
    return out


class RunnerManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._conds: dict[str, threading.Condition] = {}
        self._pending_jobs: dict[str, list[dict[str, Any]]] = {}
        self._pending_cancels: dict[str, list[str]] = {}
        self._jobs: dict[str, dict[str, Any]] = {}
        self._job_events: dict[str, threading.Event] = {}
        self._job_order: list[str] = []
        self._runtime: dict[str, dict[str, Any]] = {}

    def _store_path(self) -> Path:
        return auth.home() / "runners.json"

    def _load_locked(self) -> dict[str, dict[str, Any]]:
        path = self._store_path()
        if not path.is_file():
            return {}
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                return raw
        except Exception:  # noqa: BLE001
            pass
        return {}

    def _save_locked(self, data: dict[str, dict[str, Any]]) -> None:
        _atomic_write(self._store_path(), json.dumps(data, indent=1, ensure_ascii=False) + "\n")

    def _cond_locked(self, rid: str) -> threading.Condition:
        c = self._conds.get(rid)
        if c is None:
            c = threading.Condition(self._lock)
            self._conds[rid] = c
        return c

    def _public_runner(self, rid: str, rec: dict[str, Any]) -> dict[str, Any]:
        rt = self._runtime.get(rid) or {}
        last_seen = float(rt.get("last_seen") or rec.get("last_seen") or 0)
        online = bool(last_seen and (time.time() - last_seen) < ONLINE_TTL_S and not rec.get("revoked"))
        caps = rt.get("capabilities") or rec.get("capabilities") or {}
        return {
            "id": rid,
            "name": rec.get("name") or rid,
            "tags": rec.get("tags") or [],
            "created": rec.get("created") or "",
            "revoked": bool(rec.get("revoked")),
            "online": online,
            "last_seen": last_seen,
            "capabilities": caps,
        }

    def list_runners(self) -> list[dict[str, Any]]:
        with self._lock:
            data = self._load_locked()
            rows = [self._public_runner(rid, rec) for rid, rec in data.items()]
        rows.sort(key=lambda r: (not r["online"], r["name"].lower()))
        return rows

    def create_runner(self, name: str, tags: list[str] | None = None) -> dict[str, Any]:
        clean_name = " ".join(str(name or "").split())[:64]
        if not clean_name:
            raise RunnerError("Runner name is required.")
        rid = "rn-" + uuid.uuid4().hex[:8]
        token = "sur_" + secrets.token_urlsafe(24)
        clean_tags = [str(t).strip()[:32] for t in (tags or []) if str(t).strip()][:10]
        rec = {
            "id": rid,
            "name": clean_name,
            "tags": clean_tags,
            "token_hash": _hash_token(token),
            "revoked": False,
            "created": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        }
        with self._lock:
            data = self._load_locked()
            data[rid] = rec
            self._save_locked(data)
            pub = self._public_runner(rid, rec)
        return {"runner": pub, "token": token}

    def revoke_runner(self, rid: str) -> dict[str, Any]:
        with self._lock:
            data = self._load_locked()
            rec = data.get(rid)
            if not rec:
                err = RunnerError(f"Unknown runner {rid!r}.")
                err.status = 404
                raise err
            rec["revoked"] = True
            self._save_locked(data)
            cond = self._conds.get(rid)
            if cond is not None:
                cond.notify_all()
            return self._public_runner(rid, rec)

    def delete_runner(self, rid: str) -> None:
        with self._lock:
            data = self._load_locked()
            if rid not in data:
                err = RunnerError(f"Unknown runner {rid!r}.")
                err.status = 404
                raise err
            data.pop(rid, None)
            self._save_locked(data)
            self._runtime.pop(rid, None)
            self._pending_jobs.pop(rid, None)
            self._pending_cancels.pop(rid, None)
            cond = self._conds.get(rid)
            if cond is not None:
                cond.notify_all()

    def authenticate(self, token: str) -> str | None:
        clean = str(token or "").strip()
        if not clean:
            return None
        digest = _hash_token(clean)
        with self._lock:
            data = self._load_locked()
            for rid, rec in data.items():
                if rec.get("revoked"):
                    continue
                if secrets.compare_digest(str(rec.get("token_hash") or ""), digest):
                    return rid
        return None

    def poll(self, rid: str, capabilities: dict[str, Any] | None = None, wait_s: float = 25.0) -> dict[str, Any]:
        deadline = time.time() + max(0.0, min(wait_s, 30.0))
        with self._lock:
            data = self._load_locked()
            rec = data.get(rid)
            if not rec or rec.get("revoked"):
                err = RunnerError("Runner token revoked.")
                err.status = 401
                raise err
            now = time.time()
            rt = self._runtime.setdefault(rid, {})
            rt["last_seen"] = now
            if isinstance(capabilities, dict) and capabilities:
                rt["capabilities"] = capabilities
                rec["capabilities"] = capabilities
                rec["last_seen"] = now
                self._save_locked(data)
            cond = self._cond_locked(rid)
            while True:
                data = self._load_locked()
                rec = data.get(rid)
                if not rec or rec.get("revoked"):
                    err = RunnerError("Runner token revoked.")
                    err.status = 401
                    raise err
                cancels = list(self._pending_cancels.pop(rid, []))
                jobs = self._pending_jobs.get(rid) or []
                job = jobs.pop(0) if jobs else None
                if job is not None or cancels:
                    if job is not None and job["id"] in self._jobs:
                        self._jobs[job["id"]]["status"] = "running"
                    return {"job": job, "cancel_ids": cancels}
                rem = deadline - time.time()
                if rem <= 0:
                    rt["last_seen"] = time.time()
                    return {"job": None, "cancel_ids": []}
                cond.wait(timeout=rem)

    def enqueue_job(self, rid: str, job_type: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        with self._lock:
            data = self._load_locked()
            rec = data.get(rid)
            if not rec:
                err = RunnerError(f"Unknown runner {rid!r}.")
                err.status = 404
                raise err
            if rec.get("revoked"):
                raise RunnerError("Runner token has been revoked.")
            pub = self._public_runner(rid, rec)
            if not pub["online"]:
                raise RunnerError(f"Runner {pub['name']!r} is offline; start su-runner on that machine first.")
            jid = "job-" + time.strftime("%H%M%S") + "-" + uuid.uuid4().hex[:6]
            payload: dict[str, Any] = {"id": jid, "type": job_type, **(params or {})}
            job_rec = {
                "id": jid,
                "runner_id": rid,
                "runner_name": pub["name"],
                "type": job_type,
                "status": "queued",
                "detail": "",
                "params": dict(params or {}),
                "created": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
                "finished": "",
                "logs": [],
            }
            self._jobs[jid] = job_rec
            self._job_events[jid] = threading.Event()
            self._job_order.append(jid)
            while len(self._job_order) > MAX_JOBS:
                old = self._job_order.pop(0)
                self._jobs.pop(old, None)
                self._job_events.pop(old, None)
            self._pending_jobs.setdefault(rid, []).append(payload)
            self._cond_locked(rid).notify_all()
            return self._job_view(job_rec)

    def append_log(self, rid: str, job_id: str, line: str) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or job["runner_id"] != rid:
                return
            logs = job["logs"]
            logs.append(str(line)[:4000])
            if len(logs) > MAX_LOG_LINES:
                del logs[: len(logs) - MAX_LOG_LINES]
            rt = self._runtime.setdefault(rid, {})
            rt["last_seen"] = time.time()

    def finish_job(self, rid: str, job_id: str, status: str, detail: str = "",
                   capabilities: dict[str, Any] | None = None) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job and job["runner_id"] == rid:
                job["status"] = str(status or "done")
                job["detail"] = str(detail or "")
                job["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
            ev = self._job_events.get(job_id)
            if ev is not None:
                ev.set()
            rt = self._runtime.setdefault(rid, {})
            rt["last_seen"] = time.time()
            if isinstance(capabilities, dict) and capabilities:
                rt["capabilities"] = capabilities
                data = self._load_locked()
                if rid in data:
                    data[rid]["capabilities"] = capabilities
                    data[rid]["last_seen"] = rt["last_seen"]
                    self._save_locked(data)

    def cancel_job(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                err = RunnerError(f"Unknown job {job_id!r}.")
                err.status = 404
                raise err
            rid = job["runner_id"]
            if job["status"] == "queued":
                q = self._pending_jobs.get(rid) or []
                self._pending_jobs[rid] = [j for j in q if j.get("id") != job_id]
                job["status"] = "canceled"
                job["detail"] = "canceled_before_start"
                job["finished"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
                ev = self._job_events.get(job_id)
                if ev is not None:
                    ev.set()
            elif job["status"] == "running":
                self._pending_cancels.setdefault(rid, []).append(job_id)
                self._cond_locked(rid).notify_all()
            return self._job_view(job)

    def wait_job(self, job_id: str, timeout_s: float = 120.0) -> dict[str, Any]:
        with self._lock:
            if job_id not in self._jobs:
                err = RunnerError(f"Unknown job {job_id!r}.")
                err.status = 404
                raise err
            ev = self._job_events.get(job_id)
        if ev is not None:
            ev.wait(timeout=max(1.0, min(float(timeout_s), 600.0)))
        return self.get_job(job_id)

    def _job_view(self, job: dict[str, Any], include_logs: bool = False) -> dict[str, Any]:
        out = {k: v for k, v in job.items() if k != "logs"}
        out["log_count"] = len(job["logs"])
        if include_logs:
            out["logs"] = list(job["logs"])
        return out

    def get_job(self, job_id: str) -> dict[str, Any]:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                err = RunnerError(f"Unknown job {job_id!r}.")
                err.status = 404
                raise err
            return self._job_view(job, include_logs=True)

    def list_jobs(self, runner_id: str | None = None, limit: int = 30) -> list[dict[str, Any]]:
        with self._lock:
            out = []
            for jid in reversed(self._job_order):
                job = self._jobs.get(jid)
                if not job:
                    continue
                if runner_id and job["runner_id"] != runner_id:
                    continue
                out.append(self._job_view(job, include_logs=False))
                if len(out) >= limit:
                    break
            return out
