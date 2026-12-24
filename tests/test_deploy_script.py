"""Static checks for the vm118 deploy script and delivery guard (no network or remote mutation)."""
from __future__ import annotations

import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEPLOY = ROOT / "scripts" / "deploy-vm118.sh"
GUARD = ROOT / "skills" / "delivery-guard" / "check.sh"


def test_deploy_script_is_executable_and_documents_its_flags():
    assert DEPLOY.stat().st_mode & 0o111
    syntax = subprocess.run(["bash", "-n", str(DEPLOY)], capture_output=True, text=True)
    assert syntax.returncode == 0, syntax.stderr
    help_out = subprocess.run([str(DEPLOY), "--help"], capture_output=True, text=True)
    assert help_out.returncode == 0
    assert "--check" in help_out.stdout and "--skip-tests" in help_out.stdout


def test_deploy_script_backs_up_excludes_private_state_and_checks_health():
    text = DEPLOY.read_text(encoding="utf-8")
    for needle in (
        "scripts/voice-assets.py",
        "app-before-",
        "docker-compose-before-",
        "Dockerfile-before-",
        "--exclude=Dockerfile",
        "--exclude=home/",
        "--exclude=backups/",
        "--exclude='.env'",
        "--exclude=node_modules/",
        "--exclude=__pycache__/",
        "docker compose build",
        "docker compose up -d",
        "127.0.0.1:18799",
        "https://su.46666666.xyz/",
    ):
        assert needle in text, f"deploy script is missing {needle}"
    for forbidden in ("FREEHAND_WEB_TOKEN", "printenv", "set -x", "cat .env"):
        assert forbidden not in text, f"deploy script must not reference {forbidden}"
    assert all(len(line) <= 120 for line in text.splitlines())


def test_dockerfile_installs_toolchain_and_is_wired_into_deploy():
    dockerfile = ROOT / "Dockerfile"
    text = dockerfile.read_text(encoding="utf-8")
    for needle in (
        "openjdk-21-jdk",
        "temurin-8-jdk",
        "maven",
        "nodejs",
        "npm",
        "postgresql-client",
        "default-mysql-client",
        "ripgrep",
        "jq",
        "openpyxl",
        "uv==",
    ):
        assert needle in text, f"Dockerfile is missing {needle}"
    deploy = (ROOT / "scripts" / "deploy-vm118.sh").read_text(encoding="utf-8")
    assert "$ROOT/Dockerfile" in deploy and "$REMOTE/Dockerfile" in deploy


def test_delivery_guard_is_executable_and_never_prints_tokens():
    assert GUARD.exists()
    assert GUARD.stat().st_mode & 0o111
    syntax = subprocess.run(["bash", "-n", str(GUARD)], capture_output=True, text=True)
    assert syntax.returncode == 0, syntax.stderr
    text = GUARD.read_text(encoding="utf-8")
    assert "spatial-bot-pills" in text and "turn-status" in text
    assert all(len(line) <= 120 for line in text.splitlines())
    for forbidden in ("FREEHAND_WEB_TOKEN", "printenv", "Authorization", "token="):
        assert forbidden not in text
