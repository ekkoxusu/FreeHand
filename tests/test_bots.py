"""Built-in bots: data model, context assembly, memory, skills and MCP whitelist."""
from __future__ import annotations

import json

import pytest

from freehand import bots, session
from freehand.runtime import auth


def test_default_bot_is_created_and_migrates_global_mcp_names(tmp_path, isolated_home):
    isolated_home.mkdir(parents=True)
    (isolated_home / "config.json").write_text(json.dumps({
        "mcp_servers": {"files": {"command": "x"}, "docs": {"url": "http://y"}, "broken": {}}}))
    bot = bots.ensure_default()
    assert bot["id"] == "default"
    assert bot["mcp_servers"] == ["files", "docs"]
    root = auth.home() / "bots" / "default"
    assert (root / "bot.json").is_file()
    for sub in ("SOUL.md", "MEMORY.md", "skills", "commands", "schedules", "tools", "workspace"):
        assert (root / sub).exists(), sub
    # the global config is left as it was
    saved = json.loads((isolated_home / "config.json").read_text())
    assert set(saved["mcp_servers"]) == {"files", "docs", "broken"}


def test_context_block_for_a_bot_layers_instructions_memory_skills_and_mcp(tmp_path, isolated_home):
    isolated_home.mkdir(parents=True)
    (isolated_home / "config.json").write_text(json.dumps({
        "mcp_servers": {"files": {"command": "x"}, "docs": {"url": "http://y"}}}))
    (isolated_home / "AGENTS.md").write_text("global rules\n")
    bot = bots.create_bot("helper", name="Helper", description="Helps out")
    assert bot["id"] == "helper"
    soul = auth.home() / "bots" / "helper" / "SOUL.md"
    soul.write_text("helper soul rules\n")
    (auth.home() / "bots" / "helper" / "MEMORY.md").write_text("remember this fact\n")
    (auth.home() / "bots" / "helper" / "memory" / "notes.md").write_text("long notes\n")

    # skills: global < bot < project workspace (same name is replaced by the later layer)
    work = tmp_path / "work"
    work.mkdir()
    for root, text in ((isolated_home / "skills" / "shared", "global shared"),
                       (auth.home() / "bots" / "helper" / "skills" / "shared", "bot shared"),
                       (auth.home() / "bots" / "helper" / "skills" / "only-bot", "bot only"),
                       (work / ".agents" / "skills" / "shared", "project shared"),
                       (work / ".freehand" / "skills" / "project-only", "project only")):
        root.mkdir(parents=True)
        (root / "SKILL.md").write_text(f"---\nname: {root.name}\ndescription: {text}\n---\n")

    bots.update_bot("helper", {"mcp_servers": ["files"]})
    block = session.context_block(work, bot="helper", project=True)
    assert "bot: helper" in block
    assert block.index("global rules") < block.index("helper soul rules")
    assert block.index("global rules") < block.index("project shared") or "project" not in block
    assert "<memory>" in block and "remember this fact" in block and "- notes.md" in block
    assert "- shared: project shared" in block
    assert "- only-bot: bot only" in block
    assert "- project-only: project only" in block
    assert "bot shared" not in block and "global shared" not in block
    assert "<mcp_servers>" in block
    assert "\n- bots\n" in block and "\n- files\n" in block and "\n- docs\n" not in block
    assert f"`{session.own_command()} mcp call <server> <tool> '<JSON arguments>'`" in block

    # undeclared mcp_servers means no external servers, only the built-in bots server
    bots.create_bot("bare")
    bare = session.context_block(work, bot="bare", project=False)
    assert "bot: bare" in bare
    assert "\n- bots\n</mcp_servers>" in bare
    assert "- files" not in bare and "<memory>" not in bare


def test_bot_workspace_and_model_overrides(tmp_path, isolated_home):
    custom = tmp_path / "custom-ws"
    custom.mkdir()
    bot = bots.create_bot("coder", model="m-1", provider="openai-chat", workspace=str(custom))
    assert bots.workspace(bot) == custom.resolve()
    d = session.create(None, interactive=True, bot="coder")
    info = session.info(d)
    assert info["bot"] == "coder" and info["cwd"] == str(custom.resolve())
    cfg = json.loads((d / "config.json").read_text())
    assert cfg["model"] == "m-1" and cfg["provider"] == "openai-chat"
    assert cfg["bot"] == "coder" and cfg["bot_tools_dir"] == str(auth.home() / "bots" / "coder" / "tools")
    assert info["project"] == str(custom.resolve())

    # a configured workspace that does not exist is an explicit error
    bot_json = auth.home() / "bots" / "coder" / "bot.json"
    data = json.loads(bot_json.read_text())
    data["workspace"] = str(tmp_path / "missing")
    bot_json.write_text(json.dumps(data))
    with pytest.raises(bots.BotError, match="does not exist"):
        bots.workspace(bots.get_bot("coder"))
    with pytest.raises(bots.BotError):
        session.create(None, interactive=True, bot="coder")


def test_old_sessions_without_a_bot_field_belong_to_default(tmp_path, isolated_home):
    d = session.create(tmp_path, interactive=True)
    info_path = d / "session.json"
    data = json.loads(info_path.read_text())
    data.pop("bot", None)
    info_path.write_text(json.dumps(data))
    assert session.info(d)["bot"] == "default"
    assert session.context_block(tmp_path, bot=session.info(d)["bot"]).count("bot: default") == 1


def test_memory_tools_only_touch_the_bots_own_files(tmp_path, isolated_home):
    bots.create_bot("writer")
    bots.memory_write("writer", "MEMORY.md", "first fact\n", mode="append")
    bots.memory_write("writer", "MEMORY.md", "second fact\n", mode="append")
    bots.memory_write("writer", "memory/topic.md", "topic body\n", mode="replace")
    assert "first fact\nsecond fact" in bots.read_memory_file("writer", "MEMORY.md")
    hits = bots.memory_search("writer", "topic")
    assert hits and hits[0]["file"] == "memory/topic.md" and hits[0]["text"] == "topic body"
    with pytest.raises(bots.BotError):
        bots.memory_file("writer", "../SOUL.md")
    with pytest.raises(bots.BotError):
        bots.memory_file("writer", "memory/../bot.json")
    assert [f["name"] for f in bots.memory_files("writer")] == ["MEMORY.md", "memory/topic.md"]


def test_empty_soul_auto_injects_bot_system_prompt(isolated_home):
    bots.ensure_default()
    assert (bots.bot_dir("default") / "SOUL.md").read_text(encoding="utf-8") == ""
    assert bots.soul_text("default") == ""

    bot = bots.create_bot("clean", name="Clean Bot", description="Handles ops")
    assert (bots.bot_dir("clean") / "SOUL.md").read_text(encoding="utf-8") == ""
    block = session.context_block(bots.workspace(bot), bot="clean", project=False)
    assert "<bot_system>" in block and "</bot_system>" in block
    assert "Clean Bot" in block and "Handles ops" in block
    assert "memory_write(file, content, mode)" in block
    assert "dispatch_session(" in block
    assert "<user_instructions" not in block


def test_custom_soul_coexists_with_bot_system_without_truncating_system(isolated_home):
    isolated_home.mkdir(parents=True, exist_ok=True)
    (isolated_home / "AGENTS.md").write_text("G" * 200, encoding="utf-8")
    bot = bots.create_bot("longsoul", name="Long Soul", soul="S" * 200)
    block = session.context_block(bots.workspace(bot), bot="longsoul", project=False, max_chars=120)
    assert "<bot_system>" in block
    assert "dispatch_session(" in block and "memory_write(file, content, mode)" in block
    assert "<user_instructions" in block and "…[truncated]" in block
    assert block.index("<bot_system>") < block.index("<user_instructions")


def test_legacy_soul_templates_are_deduplicated_without_hurting_custom_content(isolated_home):
    bot = bots.create_bot("legacy", name="Legacy", description="Old bot")
    # 1. Legacy template + custom tail
    (bots.bot_dir("legacy") / "SOUL.md").write_text(
        "# legacy\n\nYou are legacy (bot id: `legacy`).\nOld bot\n\n"
        "## Memory\n\n- Keep durable facts in `MEMORY.md`.\n- Use `memory_write` and `memory_search`.\n\n"
        "## Tools\n\n- `freehand mcp tools bots` lists its tools.\n- Talk with `send_message` and `schedule_list`.\n\n"
        "## Primary & Worker Sessions\n\n- Your primary session delegates via `dispatch_session` and `session_list`.\n\n"
        "## Style\n\nAlways reply in concise Chinese.\n",
        encoding="utf-8",
    )
    assert bots.soul_text("legacy") == "## Style\n\nAlways reply in concise Chinese."
    block = session.context_block(bots.workspace(bot), bot="legacy", project=False)
    assert block.count("memory_write") == 1
    assert block.count("dispatch_session") == 1
    assert "Always reply in concise Chinese." in block

    # 2. Pure custom SOUL with same headings must remain 100% intact
    custom = "# Analyst\n\n## Memory\n\nTrack quarterly revenue YoY.\n\n## Tools\n\nUse pandas.\n"
    bots.write_soul("legacy", custom)
    assert bots.soul_text("legacy") == custom


def test_bot_system_prompt_syncs_after_rename_and_description_update(isolated_home):
    bot = bots.create_bot("renameme", name="Before Name", description="Old desc")
    bots.update_bot("renameme", {"name": "After Name", "description": "Fresh desc"})
    block = session.context_block(bots.workspace(bot), bot="renameme", project=False)
    assert "After Name" in block and "Fresh desc" in block
    assert "Before Name" not in block and "Old desc" not in block


def test_reorder_bots_persists_and_appends_omitted(isolated_home):
    bots.ensure_default()
    bots.create_bot("alpha", name="Alpha")
    bots.create_bot("beta", name="Beta")
    bots.create_bot("gamma", name="Gamma")

    ordered = bots.reorder_bots(["gamma", "alpha"])
    assert [b["id"] for b in ordered] == ["gamma", "alpha", "default", "beta"]
    assert [b["id"] for b in bots.list_bots()] == ["gamma", "alpha", "default", "beta"]

    with pytest.raises(bots.BotError):
        bots.reorder_bots(["nonexistent"])
