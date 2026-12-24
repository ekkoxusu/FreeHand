"""Unit tests for the shared deploy guardrail/field module and its frontend/Go field contract."""
from __future__ import annotations

import re
from pathlib import Path

import pytest

from freehand import deploy

ROOT = Path(__file__).resolve().parent.parent


def test_deploy_fields_match_the_existing_order():
    assert deploy.DEPLOY_FIELDS == (
        "repo_url", "branch", "local_path", "project_name", "compose_file",
        "dockerfile", "image", "container", "port_map", "health_url",
    )


def test_clean_fields_drops_blank_values_and_unknown_keys():
    assert deploy.clean_fields(None) == {}
    assert deploy.clean_fields({}) == {}
    assert deploy.clean_fields({
        "repo_url": " https://example.com/a.git ",
        "branch": "",
        "local_path": None,
        "port_map": "   ",
        "project_name": "demo",
        "runner_id": "rn-1",
    }) == {"repo_url": "https://example.com/a.git", "project_name": "demo"}
    assert list(deploy.clean_fields({"project_name": "demo", "repo_url": "u"})) == ["repo_url", "project_name"]
    assert deploy.clean_fields({"image": 123, "container": "web"}) == {"image": "123", "container": "web"}


def test_check_target_guardrail():
    bound = {"runner_id": "rn-1", "runner_name": "Mac Studio"}
    assert deploy.check_target(bound, "", False) == "rn-1"
    assert deploy.check_target(bound, "rn-1", False) == "rn-1"
    assert deploy.check_target(bound, " rn-1 ", False) == "rn-1"
    assert deploy.check_target(bound, "rn-2", True) == "rn-2"
    assert deploy.check_target({}, "rn-2", False) == "rn-2"
    assert deploy.check_target(None, None, False) == ""

    with pytest.raises(deploy.DeployError) as exc:
        deploy.check_target(bound, "rn-2", False)
    assert str(exc.value) == (
        "This session is bound to runner Mac Studio (rn-1), not rn-2. "
        "Ask the user before switching, or pass override=true / update session_deploy_target."
    )

    with pytest.raises(deploy.DeployError) as exc:
        deploy.check_target({"runner_id": "rn-1"}, "rn-2", False)
    assert str(exc.value) == (
        "This session is bound to runner rn-1 (rn-1), not rn-2. "
        "Ask the user before switching, or pass override=true / update session_deploy_target."
    )


def test_online_rows_filters_offline_and_handles_missing_fields():
    runners = [
        {"id": "rn-1", "name": "Mac Studio", "online": True, "capabilities": {"os": "darwin"}},
        {"id": "rn-2", "name": "Win Dev", "online": False, "capabilities": {"os": "windows"}},
        {"id": "rn-3", "name": "Bare", "online": True},
        {"id": "rn-4", "name": "NullCap", "online": True, "capabilities": None},
        {"id": "rn-5", "name": "BadCap", "online": True, "capabilities": "nope"},
        "garbage",
    ]
    assert deploy.online_rows(runners) == [
        {"id": "rn-1", "name": "Mac Studio", "os": "darwin"},
        {"id": "rn-3", "name": "Bare", "os": None},
        {"id": "rn-4", "name": "NullCap", "os": None},
        {"id": "rn-5", "name": "BadCap", "os": None},
    ]
    assert deploy.online_rows(None) == []


def _state_keys(path: Path, name: str) -> set[str]:
    text = path.read_text(encoding="utf-8")
    match = re.search(rf"const \[{name}, set\w+\] = useState\(\{{(.*?)\}}\)", text, re.S)
    assert match, f"{name} initializer not found in {path.name}"
    return set(re.findall(r"(\w+):", match.group(1)))


def test_frontend_and_go_deploy_fields_match_python_contract():
    go = (ROOT / "runner" / "main.go").read_text(encoding="utf-8")
    job = re.search(r"type Job struct \{(.*?)\n\}", go, re.S)
    assert job, "Job struct not found in runner/main.go"
    go_fields = set(re.findall(r'json:"(\w+)(?:,omitempty)?"', job.group(1)))
    assert set(deploy.DEPLOY_FIELDS) <= go_fields

    panel_keys = _state_keys(ROOT / "frontend/src/components/RunnersPanel.tsx", "deployForm")
    assert panel_keys <= set(deploy.DEPLOY_FIELDS)
    assert {"repo_url", "branch", "local_path", "port_map", "health_url"} <= panel_keys

    chat_keys = _state_keys(ROOT / "frontend/src/components/Chat.tsx", "deployDraft")
    assert chat_keys == {"runner_id", "local_path"}
    assert chat_keys - {"runner_id"} <= set(deploy.DEPLOY_FIELDS)


def test_python_callers_no_longer_duplicate_the_deploy_field_list():
    for rel in ("src/freehand/botmcp.py", "src/freehand/server.py"):
        text = (ROOT / rel).read_text(encoding="utf-8")
        assert '"repo_url", "branch"' not in text, rel
