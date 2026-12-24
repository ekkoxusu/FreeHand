"""Remote runner registration, long-poll dispatch, log streaming, cancel, revocation and MCP tools."""
from __future__ import annotations

import json
import threading

import pytest

from freehand import botmcp, daemon, runners, server


def _serve(tmp_path):
    tmp_path.mkdir(parents=True, exist_ok=True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    state = {"url": server.address(httpd, hub), "token": hub.token, "pid": 0}
    path = daemon.state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(state), encoding="utf-8")
    return httpd, hub, path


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


def test_runner_binding_guardrails_and_mcp_tools_over_http(tmp_path, isolated_home, monkeypatch):
    from freehand import bots

    httpd, hub, state_path = _serve(tmp_path / "serve")
    try:
        bots.ensure_default()
        sid = hub.ensure_primary_session("default")
        r1 = hub.runners.create_runner("Mac Studio")["runner"]["id"]
        r2 = hub.runners.create_runner("Win Dev")["runner"]["id"]
        hub.runners.poll(r1, capabilities={"os": "darwin", "docker_ready": True}, wait_s=0.01)
        hub.runners.poll(r2, capabilities={"os": "windows", "docker_ready": True}, wait_s=0.01)
        monkeypatch.setenv("FREEHAND_BOT_ID", "default")
        monkeypatch.setenv("FREEHAND_SESSION_ID", sid)

        names = {t["name"] for t in botmcp.TOOLS}
        assert {"runner_list", "runner_install_env", "runner_deploy", "runner_job_status"} <= names

        listed = json.loads(botmcp.call_tool("runner_list", {}))
        assert {r["id"] for r in listed["runners"]} == {r1, r2}
        assert all(r["online"] for r in listed["runners"])

        saved = json.loads(botmcp.call_tool("session_deploy_target", {
            "runner_id": r1, "local_path": "~/work",
            "repo_url": "https://example.com/demo.git", "branch": "main",
        }))
        assert saved["deploy_target"]["runner_id"] == r1
        assert saved["deploy_target"]["runner_name"] == "Mac Studio"
        assert saved["deploy_target"]["online"] is True

        # Omitting runner_id inherits the bound target and its fields.
        deployed = json.loads(botmcp.call_tool("runner_deploy", {}))
        assert deployed["runner_id"] == r1
        assert deployed["params"]["repo_url"] == "https://example.com/demo.git"
        assert deployed["params"]["branch"] == "main"

        # A different runner without override is refused; override=true is allowed.
        with pytest.raises(botmcp.ToolError, match="bound to runner Mac Studio"):
            botmcp.call_tool("runner_deploy", {"runner_id": r2})
        other = json.loads(botmcp.call_tool("runner_deploy", {"runner_id": r2, "override": True}))
        assert other["runner_id"] == r2

        exec_job = json.loads(botmcp.call_tool("runner_exec", {"command": "echo hi", "wait": False}))
        assert exec_job["runner_id"] == r1
        assert exec_job["params"]["command"] == "echo hi"
        assert exec_job["params"]["workdir"] == "~/work"
        with pytest.raises(botmcp.ToolError, match="bound to runner"):
            botmcp.call_tool("runner_exec", {"command": "echo hi", "runner_id": r2})

        status = json.loads(botmcp.call_tool("runner_job_status", {"job_id": deployed["id"]}))
        assert status["id"] == deployed["id"]
        assert status["type"] == "deploy"

        cleared = json.loads(botmcp.call_tool("session_deploy_target", {"clear": True}))
        assert cleared["deploy_target"] is None

        # Clearing the binding makes runner_deploy refuse to guess and list online runners.
        with pytest.raises(botmcp.ToolError, match="no bound deploy_target") as exc_info:
            botmcp.call_tool("runner_deploy", {})
        assert "Mac Studio" in str(exc_info.value)
    finally:
        httpd.shutdown()
        httpd.server_close()
        state_path.unlink(missing_ok=True)
