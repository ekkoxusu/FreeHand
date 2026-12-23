"""Headless-browser seam for the React bots UI: sidebar, settings, schedules, inbox and createBot card."""
from __future__ import annotations

import base64
import json
import threading
import time

import pytest

import test_web_e2e as e2e
from fake_providers import FakeChat
from freehand import bots, server, session


@pytest.fixture()
def page(chrome_binary):
    p = e2e.CDPPage(chrome_binary)
    try:
        yield p
    finally:
        p.close()


def wait_for(cond, timeout=10.0, what="condition"):
    end = time.time() + timeout
    while time.time() < end:
        try:
            if cond():
                return
        except OSError:
            pass
        time.sleep(0.02)
    raise AssertionError(f"timed out waiting for {what}")


def set_input(page, selector: str, value: str):
    page.eval(
        "((sel, val) => { const el = document.querySelector(sel);"
        " const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;"
        " Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);"
        " el.dispatchEvent(new Event('input', {bubbles: true})); })"
        f"({json.dumps(selector)}, {json.dumps(value)})"
    )


def stop(httpd):
    httpd.shutdown()
    httpd.server_close()


def goto_en(page, url: str):
    """Load `url` with English UI locale so assertions on English labels are deterministic."""
    page.navigate(url)
    page.eval("localStorage.setItem('freehand.language', 'en')")
    page.navigate(url)


def test_bot_sidebar_switching_settings_schedules_inbox_and_create_form(tmp_path, isolated_home, page):
    session.save_setting("mcp_servers", {"files": {"command": "true"}})
    session.set_trust(tmp_path, True)
    bots.create_bot("helper", name="Helper", description="helps out")
    skill = bots.bot_dir("helper") / "skills" / "review"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text("---\nname: review\ndescription: Review code\n---\n")
    command = bots.bot_dir("helper") / "commands"
    command.mkdir(parents=True, exist_ok=True)
    (command / "daily.md").write_text("daily command text")

    calls = []

    def runner(bot_id, session_id, text):
        calls.append((bot_id, text))
        return "reply from helper"

    httpd, hub = server.make_server(tmp_path, 0)
    hub.a2a.runner = runner
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        d_default = hub.create(tmp_path).dir
        (d_default / ".state").mkdir(exist_ok=True)
        (d_default / ".state" / "meta.json").write_text(json.dumps({"turn": 1}))
        session.set_title(d_default, "Default session")
        d_helper = hub.create(None, bot="helper").dir
        (d_helper / ".state").mkdir(exist_ok=True)
        (d_helper / ".state" / "meta.json").write_text(json.dumps({"turn": 1}))
        session.set_title(d_helper, "Helper session")
        hub.a2a.send_message("default", "helper", type="ask", subject="Ping", body="hello helper")
        assert hub.a2a.wait_idle()

        goto_en(page, server.address(httpd, hub))
        page.wait_for("document.querySelectorAll('.bot-row').length >= 2")
        # Single owner on desktop: Bots live ONLY in the top floating dock, never duplicated in the left sidebar.
        assert page.eval("document.querySelectorAll('.sidebar .bots-section').length") == 0
        assert page.eval("document.querySelectorAll('[data-bot-id=helper]').length") == 1
        assert page.eval("document.querySelectorAll('.spatial-dock .spatial-add-bot').length") == 1
        assert "Default session" in page.eval("document.querySelector('.sidebar-scroll').textContent")
        assert "Helper session" not in page.eval("document.querySelector('.sidebar-scroll').textContent")
        assert "Ping" not in page.eval("document.querySelector('.bot-row[data-bot-id=helper]').textContent")

        # switching the first-level bot filters the sessions and shows its nav
        page.eval("document.querySelector('.bot-row[data-bot-id=helper]').click()")
        page.wait_for("document.querySelector('.bot-nav')?.dataset.activeBot === 'helper'")
        page.wait_for("document.querySelector('.sidebar-scroll').textContent.includes('Helper session')")
        assert "Default session" not in page.eval("document.querySelector('.sidebar-scroll').textContent")
        assert "1" in page.eval("document.querySelector('.bot-row[data-bot-id=helper] .bot-unread')?.textContent || ''")

        # new bot form: opened from the single owner in the top dock
        page.eval("document.querySelector('.spatial-dock .spatial-add-bot').click()")
        page.wait_for("Boolean(document.querySelector('.bot-create-form'))")
        assert page.eval("document.querySelector('.bot-create-form textarea[name=soul]').value") == ""
        set_input(page, ".bot-create-form input[name=id]", "formbot")
        set_input(page, ".bot-create-form input[name=name]", "Form Bot")
        set_input(page, ".bot-create-form input[name=description]", "made in a form")
        page.eval("document.querySelector('.bot-create-form').requestSubmit()")
        page.wait_for("Boolean(document.querySelector('.bot-row[data-bot-id=formbot]'))")
        assert json.loads((bots.bot_dir("formbot") / "bot.json").read_text())["name"] == "Form Bot"
        assert (bots.bot_dir("formbot") / "SOUL.md").read_text() == ""
        page.wait_for("!document.querySelector('.bot-create-form')")
        page.eval("document.querySelector('.spatial-dock .spatial-add-bot').click()")
        page.wait_for("Boolean(document.querySelector('.bot-create-form'))")
        set_input(page, ".bot-create-form input[name=id]", "default")
        page.eval("document.querySelector('.bot-create-form').requestSubmit()")
        page.wait_for("Boolean(document.querySelector('.bot-form-error'))")
        assert "already exists" in page.eval("document.querySelector('.bot-form-error').textContent")
        page.eval("[...document.querySelectorAll('.bot-create-form button')].find(b => b.textContent.includes('Cancel')).click()")
        page.wait_for("!document.querySelector('.bot-create-form')")

        # open helper's settings panel
        page.eval("document.querySelector('.bot-row[data-bot-id=helper]').click()")
        page.wait_for("document.querySelector('.bot-nav')?.dataset.activeBot === 'helper'")
        page.eval("document.querySelectorAll('.bot-nav button')[2].click()")
        page.wait_for("Boolean(document.querySelector('.bot-panel[data-bot-panel=helper]'))")
        page.wait_for("Boolean(document.querySelector('.bot-general-form input[name=name]'))")
        set_input(page, ".bot-general-form input[name=name]", "Helper Renamed")
        set_input(page, ".bot-general-form input[name=description]", "updated description")
        page.eval("document.querySelector('.bot-general-form input[name=mcp-files]').click()")
        page.eval("document.querySelector('.bot-general-form').requestSubmit()")
        wait_for(lambda: json.loads((bots.bot_dir("helper") / "bot.json").read_text()).get("name") == "Helper Renamed")
        saved = json.loads((bots.bot_dir("helper") / "bot.json").read_text())
        assert saved["mcp_servers"] == ["files"] and saved["description"] == "updated description"

        # SOUL editor
        page.eval("document.querySelector('.bot-tab[data-tab=soul]').click()")
        page.wait_for("Boolean(document.querySelector('.bot-soul-form textarea[name=soul]'))")
        set_input(page, ".bot-soul-form textarea[name=soul]", "# Edited soul\n")
        page.eval("document.querySelector('.bot-soul-form').requestSubmit()")
        wait_for(lambda: (bots.bot_dir("helper") / "SOUL.md").read_text() == "# Edited soul\n")

        # memory viewer/editor and new memory file
        page.eval("document.querySelector('.bot-tab[data-tab=memory]').click()")
        page.wait_for("Boolean(document.querySelector('.bot-memory textarea[name=memory]'))")
        set_input(page, ".bot-memory textarea[name=memory]", "remember this\n")
        page.eval("document.querySelector('.bot-memory').requestSubmit()")
        wait_for(lambda: (bots.bot_dir("helper") / "MEMORY.md").read_text() == "remember this\n")
        page.wait_for("Boolean(document.querySelector('.bot-memory input[name=newMemoryFile]'))")
        set_input(page, ".bot-memory input[name=newMemoryFile]", "notes")
        set_input(page, ".bot-memory textarea[name=memory]", "topic note\n")
        time.sleep(0.1)
        page.eval("document.querySelector('.bot-memory').requestSubmit()")
        wait_for(lambda: (bots.bot_dir("helper") / "memory" / "notes.md").read_text() == "topic note\n")
        page.wait_for("Boolean(document.querySelector('.memory-file[data-file=\"memory/notes.md\"]'))")

        # skills/commands lists
        page.eval("document.querySelector('.bot-tab[data-tab=skills]').click()")
        page.wait_for("document.querySelector('.bot-skills').textContent.includes('review')")
        assert "daily" in page.eval("document.querySelector('.bot-skills').textContent")

        # schedules CRUD and run history
        hub.scheduler.runner = lambda bot_id, sid, prompt: ("ok", "")
        page.eval("document.querySelector('.bot-tab[data-tab=schedules]').click()")
        page.wait_for("Boolean(document.querySelector('.schedule-add-form'))")
        set_input(page, ".schedule-add-form input[name=name]", "daily")
        set_input(page, ".schedule-add-form input[name=cron]", "0 9 * * *")
        set_input(page, ".schedule-add-form input[name=prompt]", "do the daily thing")
        page.eval("document.querySelector('.schedule-add-form').requestSubmit()")
        page.wait_for("Boolean(document.querySelector('.schedule-row[data-name=daily]'))")
        assert (bots.bot_dir("helper") / "schedules" / "daily.json").is_file()
        page.eval("document.querySelector('.schedule-row[data-name=daily] .schedule-actions button').click()")
        wait_for(lambda: json.loads((bots.bot_dir("helper") / "schedules" / "daily.json").read_text())["enabled"] is False)
        page.eval("[...document.querySelectorAll('.schedule-row[data-name=daily] button')].find(b => b.textContent.includes('Run now')).click()")
        assert hub.scheduler.wait_idle()
        wait_for(lambda: (bots.bot_dir("helper") / "schedules" / "runs.jsonl").is_file())
        page.eval("document.querySelector('.bot-schedules .section-head .mini-add').click()")
        page.wait_for("Boolean(document.querySelector('.schedule-run[data-status=ok]'))")
        page.eval("[...document.querySelectorAll('.schedule-row[data-name=daily] button')].find(b => b.textContent.includes('Delete')).click()")
        page.wait_for("!document.querySelector('.schedule-row[data-name=daily]')")
        assert not (bots.bot_dir("helper") / "schedules" / "daily.json").exists()

        # inbox: threads, messages, statuses and read badge refresh
        page.eval("document.querySelector('.bot-tab[data-tab=inbox]').click()")
        page.wait_for("Boolean(document.querySelector('.inbox-thread'))")
        page.eval("document.querySelector('.inbox-thread').click()")
        page.wait_for("document.querySelectorAll('.inbox-message').length >= 2")
        text = page.eval("document.querySelector('.inbox-thread-view').textContent")
        assert "Ping" in text and "reply from helper" in text
        assert "Replied" in text
        page.wait_for("!document.querySelector('.bot-row[data-bot-id=helper] .bot-unread')")

        # delete a bot (default's delete is disabled)
        page.eval("document.querySelector('.bot-tab[data-tab=general]').click()")
        page.wait_for("Boolean(document.querySelector('.bot-general-form'))")
        page.eval("window.confirm = () => true")
        page.eval("[...document.querySelectorAll('.bot-general-form button')].find(b => b.textContent.includes('Delete bot')).click()")
        page.wait_for("!document.querySelector('.bot-panel')")
        page.wait_for("!document.querySelector('.bot-row[data-bot-id=helper]')")
        assert not (bots.bot_dir("helper") / "bot.json").exists()
        page.eval("document.querySelector('.bot-row[data-bot-id=default]').click()")
        page.eval("document.querySelectorAll('.bot-nav button')[2].click()")
        page.wait_for("Boolean(document.querySelector('.bot-general-form'))")
        assert page.eval("[...document.querySelectorAll('.bot-general-form button')].find(b => b.textContent.includes('Delete bot')).disabled")
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)



def test_bot_avatar_sidebar_fallback_upload_error_and_remove(tmp_path, isolated_home, page):
    png = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
    good = tmp_path / "face.png"
    good.write_bytes(png)
    bad = tmp_path / "not-image.txt"
    bad.write_text("not an image")
    big = tmp_path / "too-big.png"
    big.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * (2 * 1024 * 1024))

    bots.create_bot("alpha", name="Alice")
    bots.create_bot("beta", name="Bob")
    (bots.bot_dir("beta") / "avatar.png").write_bytes(png)

    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        goto_en(page, server.address(httpd, hub))
        page.wait_for("document.querySelectorAll('.bot-row').length >= 3")
        # no avatar: stable-colour fallback with the display-name's first character
        assert page.eval("document.querySelector('.bot-row[data-bot-id=alpha] .bot-avatar').tagName") == "SPAN"
        assert page.eval("document.querySelector('.bot-row[data-bot-id=alpha] .bot-avatar').textContent.trim()") == "A"
        assert "Alice" in page.eval(
            "document.querySelector('.bot-row[data-bot-id=alpha] .bot-avatar').getAttribute('aria-label')")
        # existing avatar: real image in the sidebar
        page.wait_for("document.querySelector('.bot-row[data-bot-id=beta] .bot-avatar').tagName === 'IMG'")
        wait_for(lambda: page.eval(
            "(document.querySelector('.bot-row[data-bot-id=beta] .bot-avatar').naturalWidth || 0) > 0"))
        assert "Bob" in page.eval(
            "document.querySelector('.bot-row[data-bot-id=beta] .bot-avatar').getAttribute('aria-label')")
        # Active bot identity is owned by the top floating dock pill (not duplicated inside left sidebar).
        page.eval("document.querySelector('.bot-row[data-bot-id=beta]').click()")
        page.wait_for("document.querySelector('.bot-nav')?.dataset.activeBot === 'beta'")
        assert page.eval("document.querySelector('.bot-row.active[data-bot-id=beta] .bot-avatar')?.tagName") == "IMG"
        page.eval("document.querySelector('.bot-row[data-bot-id=alpha]').click()")
        page.wait_for("document.querySelector('.bot-nav')?.dataset.activeBot === 'alpha'")
        assert page.eval("document.querySelector('.bot-row.active[data-bot-id=alpha] .bot-avatar')?.tagName") == "SPAN"
        page.eval("document.querySelectorAll('.bot-nav button')[2].click()")
        page.wait_for("Boolean(document.querySelector('.bot-panel[data-bot-panel=alpha] .bot-avatar-editor input[type=file]'))")
        assert page.eval("document.querySelector('.bot-avatar-editor .bot-avatar').tagName") == "SPAN"
        assert page.eval("document.querySelector('.bot-avatar-editor input[type=file]').disabled") is False
        assert page.eval(
            "[...document.querySelectorAll('.bot-avatar-editor button')].find(b => b.textContent.includes('Remove avatar')).disabled")

        def set_file(path):
            doc = page.call("DOM.getDocument")
            node = page.call("DOM.querySelector", {"nodeId": doc["root"]["nodeId"],
                                                   "selector": ".bot-avatar-editor input[type=file]"})
            page.call("DOM.setFileInputFiles", {"nodeId": node["nodeId"], "files": [str(path)]})

        # upload through the real file input: settings preview and sidebar update together
        set_file(good)
        page.wait_for("Boolean(document.querySelector('.bot-avatar-editor .bot-avatar[src]'))")
        wait_for(lambda: (bots.bot_dir("alpha") / "avatar.png").is_file())
        assert (bots.bot_dir("alpha") / "avatar.png").read_bytes() == png
        page.wait_for("document.querySelector('.bot-row[data-bot-id=alpha] .bot-avatar').tagName === 'IMG'")
        page.wait_for("document.querySelector('.bot-row.active[data-bot-id=alpha] .bot-avatar')?.tagName === 'IMG'")

        # rejected upload shows an inline error in settings and keeps the avatar
        set_file(bad)
        page.wait_for("Boolean(document.querySelector('.bot-panel-error'))")
        page.wait_for("document.querySelector('.bot-panel-error').textContent.includes('PNG')")
        assert (bots.bot_dir("alpha") / "avatar.png").read_bytes() == png
        # too large is refused in the page before upload
        set_file(big)
        page.wait_for("document.querySelector('.bot-panel-error')?.textContent.includes('2 MB')")
        assert (bots.bot_dir("alpha") / "avatar.png").read_bytes() == png

        # remove falls back to the initial-character avatar in settings and sidebar
        page.eval("[...document.querySelectorAll('.bot-avatar-editor button')].find(b => b.textContent.includes('Remove avatar')).click()")
        page.wait_for("!document.querySelector('.bot-avatar-editor .bot-avatar[src]')")
        wait_for(lambda: not (bots.bot_dir("alpha") / "avatar.png").exists())
        page.wait_for("document.querySelector('.bot-row[data-bot-id=alpha] .bot-avatar').tagName === 'SPAN'")
        assert page.eval("document.querySelector('.bot-row[data-bot-id=alpha] .bot-avatar').textContent.trim()") == "A"
        assert page.eval("document.querySelector('.bot-row.active[data-bot-id=alpha] .bot-avatar')?.tagName") == "SPAN"
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)


CREATE_BOT_SPEC = {
    "root": "card",
    "state": {"id": "cardbot", "name": "Card Bot", "description": "made by a card", "soul": "# Card soul\n"},
    "elements": {
        "card": {
            "type": "Card",
            "props": {"title": "New bot", "description": "Create a bot"},
            "children": ["form", "submit"],
        },
        "form": {
            "type": "Stack",
            "props": {"direction": "vertical", "gap": "sm"},
            "children": ["id", "name", "description", "soul"],
        },
        "id": {"type": "Input", "props": {"label": "Bot id", "name": "id", "value": {"$bindState": "/id"}}, "children": []},
        "name": {"type": "Input", "props": {"label": "Display name", "name": "name", "value": {"$bindState": "/name"}}, "children": []},
        "description": {"type": "Input", "props": {"label": "Description", "name": "description", "value": {"$bindState": "/description"}}, "children": []},
        "soul": {"type": "Textarea", "props": {"label": "Initial SOUL", "name": "soul", "value": {"$bindState": "/soul"}}, "children": []},
        "submit": {
            "type": "Button",
            "props": {"label": "Create bot", "variant": "primary"},
            "on": {"press": {"action": "createBot", "params": {
                "id": {"$state": "/id"},
                "name": {"$state": "/name"},
                "description": {"$state": "/description"},
                "soul": {"$state": "/soul"},
            }}},
            "children": [],
        },
    },
}

FAIL_BOT_SPEC = {
    "root": "card",
    "state": {"id": "default"},
    "elements": {
        "card": {"type": "Card", "props": {"title": "New bot"}, "children": ["submit"]},
        "submit": {
            "type": "Button",
            "props": {"label": "Create bot", "variant": "primary"},
            "on": {"press": {"action": "createBot", "params": {"id": {"$state": "/id"}}}},
            "children": [],
        },
    },
}


def _card_session(tmp_path, isolated_home, page, responses):
    srv = FakeChat(responses)
    isolated_home.mkdir(parents=True, exist_ok=True)
    (isolated_home / "config.json").write_text(json.dumps({
        "provider": "openai-chat", "model": "fake", "api_base": srv.url + "/v1",
        "auth": "api_key", "api_key_env": "TEST_KEY"}))
    (isolated_home / "auth.json").write_text(json.dumps({"api_keys": {"TEST_KEY": "k"}}))
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    sid = hub.create(tmp_path).dir.name
    page.navigate(server.address(httpd, hub) + f"#{sid}")
    page.wait_for("Boolean(document.querySelector('#input'))")
    return httpd, hub, srv


def test_render_ui_create_bot_card_creates_refreshes_sidebar_and_continues(tmp_path, isolated_home, page):
    httpd, hub, srv = _card_session(tmp_path, isolated_home, page, [
        {"content": "填写表单", "tool_calls": [("render_ui", {"spec": CREATE_BOT_SPEC, "title": "Create"})]},
        {"content": "卡片已展示。"},
        {"content": "已创建并继续。"},
    ])
    try:
        set_input(page, "#input", "创建一个 bot")
        page.eval("document.querySelector('#composer .primary').click()")
        page.wait_for("Boolean(document.querySelector('.jsonrender-card'))", timeout=25)
        page.wait_for("Boolean([...document.querySelectorAll('.jsonrender-card button')].find(b => b.textContent.includes('Create bot')))")
        page.eval("[...document.querySelectorAll('.jsonrender-card button')].find(b => b.textContent.includes('Create bot')).click()")
        page.wait_for("Boolean(document.querySelector('.card-action-status.ok'))", timeout=15)
        assert "cardbot" in page.eval("document.querySelector('.card-action-status').textContent")
        wait_for(lambda: (bots.bot_dir("cardbot") / "bot.json").is_file())
        saved = json.loads((bots.bot_dir("cardbot") / "bot.json").read_text())
        assert saved["name"] == "Card Bot" and saved["description"] == "made by a card"
        assert (bots.bot_dir("cardbot") / "SOUL.md").read_text().strip() == "# Card soul"
        # sidebar refreshed automatically
        page.wait_for("Boolean(document.querySelector('.bot-row[data-bot-id=cardbot]'))", timeout=10)
        # the created message continues the conversation
        page.wait_for("document.body.innerText.includes('已创建并继续。')", timeout=25)
        wait_for(lambda: any(
            "已创建 bot `cardbot`" in str(m.get("content", ""))
            for req in srv.requests for m in req.get("messages", []) if m.get("role") == "user"))
        users = [str(m.get("content", "")) for req in srv.requests for m in req.get("messages", [])
                 if m.get("role") == "user"]
        assert any("已创建 bot `cardbot`" in text and "Card Bot" in text and "made by a card" in text for text in users)
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)
        srv.close()


def test_render_ui_create_bot_card_shows_inline_error_on_failure(tmp_path, isolated_home, page):
    httpd, hub, srv = _card_session(tmp_path, isolated_home, page, [
        {"content": "填写表单", "tool_calls": [("render_ui", {"spec": FAIL_BOT_SPEC})]},
        {"content": "should not be called"},
    ])
    try:
        set_input(page, "#input", "创建一个重复的 bot")
        page.eval("document.querySelector('#composer .primary').click()")
        page.wait_for("Boolean(document.querySelector('.jsonrender-card'))", timeout=25)
        page.eval("[...document.querySelectorAll('.jsonrender-card button')].find(b => b.textContent.includes('Create bot')).click()")
        page.wait_for("Boolean(document.querySelector('.card-action-status.error'))", timeout=15)
        assert "already exists" in page.eval("document.querySelector('.card-action-status.error').textContent")
        wait_for(lambda: len(srv.requests) >= 2)
        users = [str(m.get("content", "")) for m in srv.requests[-1]["messages"] if m.get("role") == "user"]
        assert not any("已创建 bot" in text for text in users)
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)
        srv.close()


def test_spatial_dock_and_island_layout_invariants(tmp_path, isolated_home, page):
    """Formal computed-geometry checks preventing legacy CSS leaks (e.g. .bot-row width:100%, .bot-nav borders)."""
    for i in range(1, 4):
        bots.create_bot(f"bot-{i}", name=f"Bot {i}")
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        page.navigate(server.address(httpd, hub))
        page.wait_for("document.querySelectorAll('.spatial-bot-pill').length >= 4")
        report = page.eval("""(() => {
            const pills = [...document.querySelectorAll('.spatial-bot-pill')].map(el => {
                const r = el.getBoundingClientRect();
                return { id: el.dataset.botId, left: r.left, right: r.right, top: r.top, width: r.width, height: r.height };
            });
            const group = document.querySelector('.spatial-pill-group').getBoundingClientRect();
            const actions = document.querySelector('.spatial-dock .topbar-actions').getBoundingClientRect();
            const icons = document.querySelector('.spatial-head-icons');
            const iconsStyle = icons ? getComputedStyle(icons) : null;
            return {
                pills,
                groupRight: group.right,
                actionsLeft: actions.left,
                iconsBorderTop: iconsStyle ? iconsStyle.borderTopWidth : null,
                iconsBorderBottom: iconsStyle ? iconsStyle.borderBottomWidth : null,
                sidebarBotsCount: document.querySelectorAll('.sidebar .bots-section').length,
                newBotButtons: document.querySelectorAll('.spatial-dock .spatial-add-bot').length,
                autoBadgeCount: document.querySelectorAll('.auto-badge').length,
            };
        })()""")

        pills = report["pills"]
        assert len(pills) >= 4
        # No pill may stretch like legacy `.bot-row { width: 100% }`.
        for p in pills:
            assert 40 <= p["width"] < 220, f"unexpected bot pill width: {p}"
        # All pills must align on a single horizontal row without overlapping.
        tops = [p["top"] for p in pills]
        assert max(tops) - min(tops) <= 2, f"bot pills wrapped across rows: {pills}"
        for prev, curr in zip(pills, pills[1:]):
            assert prev["right"] <= curr["left"] + 1, f"bot pills overlapped: {prev} vs {curr}"
        # Dock left pill group must not collide with right action pills.
        assert report["groupRight"] <= report["actionsLeft"] + 1, report
        # Left island header icons must stay completely borderless.
        assert report["iconsBorderTop"] == "0px", report
        assert report["iconsBorderBottom"] == "0px", report
        # Single desktop ownership & removed Full auto badge.
        assert report["sidebarBotsCount"] == 0
        assert report["newBotButtons"] == 1
        assert report["autoBadgeCount"] == 0
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)
