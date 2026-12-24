"""Runner binding guardrail and deploy field whitelist shared by the MCP tools and the HTTP API."""
from __future__ import annotations

from typing import Any

DEPLOY_FIELDS = (
    "repo_url",
    "branch",
    "local_path",
    "project_name",
    "compose_file",
    "dockerfile",
    "image",
    "container",
    "port_map",
    "health_url",
)


class DeployError(Exception):
    """A deploy/exec request refused because it would silently switch the session's bound runner."""


def clean_fields(data: Any) -> dict[str, str]:
    """The deploy fields in *data*, stripped, with None and blank values dropped."""
    if not isinstance(data, dict):
        return {}
    out: dict[str, str] = {}
    for key in DEPLOY_FIELDS:
        value = data.get(key)
        if value is None:
            continue
        text = str(value).strip()
        if text:
            out[key] = text
    return out


def check_target(bound: Any, asked_rid: Any, override: Any = False) -> str:
    """The runner id to target: the asked one when allowed, else the bound one; refuses silent switches."""
    bound = bound if isinstance(bound, dict) else {}
    asked = str(asked_rid or "").strip()
    bound_rid = str(bound.get("runner_id") or "").strip()
    if bound_rid and asked and asked != bound_rid and not override:
        raise DeployError(
            f"This session is bound to runner {bound.get('runner_name') or bound_rid} ({bound_rid}), "
            f"not {asked}. Ask the user before switching, or pass override=true / update session_deploy_target."
        )
    return asked or bound_rid


def online_rows(runners: Any) -> list[dict[str, Any]]:
    """Online runner id/name/os rows for the 'which machine?' error messages."""
    rows: list[dict[str, Any]] = []
    for runner in runners or []:
        if not isinstance(runner, dict) or not runner.get("online"):
            continue
        capabilities = runner.get("capabilities")
        rows.append({
            "id": runner.get("id"),
            "name": runner.get("name"),
            "os": capabilities.get("os") if isinstance(capabilities, dict) else None,
        })
    return rows
