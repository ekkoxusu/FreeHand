"""Remote runner registration, long-poll dispatch, log streaming, cancel, revocation and MCP tools."""
from __future__ import annotations

import json
import threading

import pytest

from freehand import botmcp, runners


def test_runner_lifecycle_poll_deploy_cancel_and_revoke(isolated_home):
    isolated_home.mkdir(parents=True)
    mgr = runners.RunnerManager()

    created = mgr.create_runner("My MacBook", tags=["mac", "arm64"])
    rid = created["runner"]["id"]
    token = created["token"]
    assert token.startswith("sur_")
    assert mgr.authenticate(token) == rid
    assert mgr.authenticate("wrong-token") is None

    # Offline runner cannot receive jobs
    with pytest.raises(runners.RunnerError):
        mgr.enqueue_job(rid, "install_docker", {})

    # Runner polls and reports capabilities -> becomes online
    poll1 = mgr.poll(
        rid,
        capabilities={"os": "darwin", "arch": "arm64", "docker_ready": True, "git_ready": True,
                      "provides": ["git", "jenkins", "devops"]},
        wait_s=0.05,
    )
    assert poll1["job"] is None
    listed = mgr.list_runners()
    assert len(listed) == 1
    assert listed[0]["online"] is True
    assert listed[0]["capabilities"]["os"] == "darwin"
    assert listed[0]["capabilities"]["provides"] == ["git", "jenkins", "devops"]

    # Enqueue deploy job while a long-poll thread is waiting -> wakes immediately
    polled: dict = {}

    def _bg_poll():
        polled.update(mgr.poll(rid, wait_s=5.0))

    t = threading.Thread(target=_bg_poll, daemon=True)
    t.start()
    job = mgr.enqueue_job(rid, "deploy", {"repo_url": "https://example.com/app.git", "branch": "main"})
    t.join(3.0)
    assert not t.is_alive()
    assert polled["job"]["id"] == job["id"]
    assert polled["job"]["type"] == "deploy"
    assert polled["job"]["repo_url"] == "https://example.com/app.git"

    # Stream logs and cancel
    mgr.append_log(rid, job["id"], "Step 1: cloning repo")
    mgr.append_log(rid, job["id"], "Step 2: docker build")
    mgr.cancel_job(job["id"])
    poll_cancel = mgr.poll(rid, wait_s=0.05)
    assert job["id"] in poll_cancel["cancel_ids"]

    mgr.finish_job(rid, job["id"], "canceled", detail="canceled_by_server")
    detail = mgr.get_job(job["id"])
    assert detail["status"] == "canceled"
    assert detail["logs"] == ["Step 1: cloning repo", "Step 2: docker build"]

    # Revoke token -> authenticate returns None and poll raises 401
    mgr.revoke_runner(rid)
    assert mgr.authenticate(token) is None
    with pytest.raises(runners.RunnerError) as exc_info:
        mgr.poll(rid, wait_s=0.05)
    assert exc_info.value.status == 401


def test_botmcp_runner_tools_forward_requests(monkeypatch):
    names = {t["name"] for t in botmcp.TOOLS}
    assert {"runner_list", "runner_install_env", "runner_deploy", "runner_job_status"} <= names

    calls: list[tuple[str, str, dict]] = []

    def fake_get(path: str, **params):
        calls.append(("GET", path, params))
        if path == "/api/runners":
            return {"runners": [{"id": "rn-1", "online": True}], "jobs": []}
        return {"id": "job-1", "status": "done", "logs": ["ok"]}

    def fake_post(path: str, body: dict, timeout: float = 30.0):
        calls.append(("POST", path, body))
        return {"job": {"id": "job-1", "status": "queued"}}

    monkeypatch.setenv("FREEHAND_BOT_ID", "default")
    monkeypatch.setattr(botmcp, "get", fake_get)
    monkeypatch.setattr(botmcp, "post", fake_post)

    out = json.loads(botmcp.call_tool("runner_list", {}))
    assert out["runners"][0]["id"] == "rn-1"

    dep = json.loads(botmcp.call_tool("runner_deploy", {"runner_id": "rn-1", "repo_url": "https://example.com/a.git"}))
    assert dep["id"] == "job-1"
    assert calls[-1][1] == "/api/runners/rn-1/deploy"

    st = json.loads(botmcp.call_tool("runner_job_status", {"job_id": "job-1"}))
    assert st["status"] == "done"


def test_session_deploy_target_binding_and_mcp_guardrails(tmp_path, isolated_home, monkeypatch):
    from freehand import bots, server

    isolated_home.mkdir(parents=True)
    hub = server.Hub(tmp_path)
    try:
        bots.ensure_default()
        sid = hub.ensure_primary_session("default")
        r1 = hub.runners.create_runner("Mac Studio")["runner"]["id"]
        r2 = hub.runners.create_runner("Win Dev")["runner"]["id"]
        hub.runners.poll(r1, capabilities={"os": "darwin", "docker_ready": True}, wait_s=0.01)
        hub.runners.poll(r2, capabilities={"os": "windows", "docker_ready": True}, wait_s=0.01)

        # Bind session to r1
        saved = hub.set_deploy_target(sid, {"runner_id": r1, "repo_url": "https://example.com/demo.git", "branch": "main"})
        assert saved["deploy_target"]["runner_id"] == r1
        assert saved["deploy_target"]["runner_name"] == "Mac Studio"
        assert saved["deploy_target"]["online"] is True

        # Deploy via session binding directly
        deployed = hub.deploy_session_target(sid)
        assert deployed["job"]["runner_id"] == r1
        assert deployed["last_deploy"]["runner_id"] == r1

        # MCP guardrails: mock HTTP calls against this hub
        def fake_get(path: str, **params):
            if path == f"/api/sessions/{sid}/deploy-target":
                return hub.get_deploy_target(sid)
            if path == "/api/runners":
                return {"runners": hub.runners.list_runners()}
            raise AssertionError(path)

        def fake_post(path: str, body: dict, timeout: float = 30.0):
            if path == f"/api/sessions/{sid}/deploy-now":
                return hub.deploy_session_target(sid, body)
            if path == f"/api/runners/{r2}/deploy":
                return {"job": hub.runners.enqueue_job(r2, "deploy", body)}
            raise AssertionError(path)

        monkeypatch.setenv("FREEHAND_BOT_ID", "default")
        monkeypatch.setenv("FREEHAND_SESSION_ID", sid)
        monkeypatch.setattr(botmcp, "get", fake_get)
        monkeypatch.setattr(botmcp, "post", fake_post)

        # Omitting runner_id inherits bound r1
        j1 = json.loads(botmcp.call_tool("runner_deploy", {}))
        assert j1["runner_id"] == r1

        # Different runner_id without override is blocked
        with pytest.raises(botmcp.ToolError, match="bound to runner"):
            botmcp.call_tool("runner_deploy", {"runner_id": r2})

        # With override=True is allowed
        j2 = json.loads(botmcp.call_tool("runner_deploy", {"runner_id": r2, "override": True}))
        assert j2["runner_id"] == r2

        # Clearing binding makes unbound runner_deploy refuse to guess
        hub.set_deploy_target(sid, {"clear": True})
        with pytest.raises(botmcp.ToolError, match="no bound deploy_target"):
            botmcp.call_tool("runner_deploy", {})
    finally:
        hub.close()
