"""Regression tests for the shipped React frontend: auth, theme, i18n, chat, settings, sidebar, workbench."""
from __future__ import annotations

import base64
import json
import re
import subprocess
import threading
import time
import urllib.request
from pathlib import Path

import pytest

import test_web_e2e as e2e
from browser_ui import click
from fake_providers import FakeChat
from fakes import FakeResponses, call, say
from freehand import server, session

CARD_SPEC = {
    "root": "card",
    "state": {"followup": "Follow up from state"},
    "elements": {
        "card": {
            "type": "Card",
            "props": {"title": "Project overview", "description": "Weekly delivery snapshot", "maxWidth": "lg"},
            "children": ["body"],
        },
        "body": {
            "type": "Stack",
            "props": {"direction": "vertical", "gap": "md"},
            "children": ["heading", "top", "metrics", "progress", "tasks", "table", "alert", "actions", "link"],
        },
        "heading": {"type": "Heading", "props": {"text": "Release readiness", "level": "h2"}, "children": []},
        "top": {
            "type": "Stack",
            "props": {"direction": "horizontal", "gap": "sm", "align": "center"},
            "children": ["badge", "topText"],
        },
        "badge": {"type": "Badge", "props": {"text": "On track", "variant": "default"}, "children": []},
        "topText": {"type": "Text", "props": {"text": "18 of 20 tasks complete", "variant": "muted"}, "children": []},
        "metrics": {"type": "Grid", "props": {"columns": 3, "gap": "md"}, "children": ["m1", "m2", "m3"]},
        "m1": {
            "type": "Metric",
            "props": {"label": "Revenue", "value": "$48.2k", "hint": "+12% vs last week", "trend": "up"},
            "children": [],
        },
        "m2": {
            "type": "Metric",
            "props": {"label": "Active users", "value": "1,284", "hint": "+3.1%", "trend": "up"},
            "children": [],
        },
        "m3": {
            "type": "Metric",
            "props": {"label": "Churn", "value": "1.8%", "hint": "-0.4%", "trend": "down"},
            "children": [],
        },
        "progress": {"type": "Progress", "props": {"value": 82, "label": "Sprint progress"}, "children": []},
        "tasks": {"type": "Stack", "props": {"direction": "vertical", "gap": "sm"}, "children": ["task1", "task2"]},
        "task1": {"type": "Checkbox", "props": {"label": "Ship renderer", "name": "ship", "checked": True}, "children": []},
        "task2": {"type": "Checkbox", "props": {"label": "Write docs", "name": "docs", "checked": False}, "children": []},
        "table": {
            "type": "Table",
            "props": {"columns": ["Member", "Role"], "rows": [["Alice", "Admin"], ["Bob", "Editor"]], "caption": "Team"},
            "children": [],
        },
        "alert": {
            "type": "Alert",
            "props": {"title": "Deployment", "message": "All checks passed", "type": "success"},
            "children": [],
        },
        "actions": {
            "type": "Stack",
            "props": {"direction": "horizontal", "gap": "sm"},
            "children": ["ask", "followup", "openDocs"],
        },
        "ask": {
            "type": "Button",
            "props": {"label": "Tell me more", "variant": "primary"},
            "on": {"press": {"action": "continueConversation", "params": {"message": "Tell me more about this week"}}},
            "children": [],
        },
        "followup": {
            "type": "Button",
            "props": {"label": "Follow up", "variant": "secondary"},
            "on": {"press": {"action": "continueConversation", "params": {"message": {"$state": "/followup"}}}},
            "children": [],
        },
        "openDocs": {
            "type": "Button",
            "props": {"label": "Open docs", "variant": "secondary"},
            "on": {"press": {"action": "openUrl", "params": {"url": "https://example.com/docs"}}},
            "children": [],
        },
        "link": {
            "type": "Link",
            "props": {"label": "Docs link", "href": "https://example.com/docs"},
            "on": {"press": {"action": "openUrl", "params": {"url": "https://example.com/docs"}}},
            "children": [],
        },
    },
}

OPENURL_SPEC = {
    "root": "card",
    "elements": {
        "card": {"type": "Card", "props": {"title": "Links"}, "children": ["actions"]},
        "actions": {"type": "Stack", "props": {"direction": "horizontal", "gap": "sm"}, "children": ["safe", "js", "data"]},
        "safe": {
            "type": "Button",
            "props": {"label": "Safe docs", "variant": "primary"},
            "on": {"press": {"action": "openUrl", "params": {"url": "https://example.com/docs"}}},
            "children": [],
        },
        "js": {
            "type": "Button",
            "props": {"label": "Js link", "variant": "secondary"},
            "on": {"press": {"action": "openUrl", "params": {"url": "javascript:alert(1)"}}},
            "children": [],
        },
        "data": {
            "type": "Button",
            "props": {"label": "Data link", "variant": "secondary"},
            "on": {"press": {"action": "openUrl", "params": {"url": "data:text/html,<script>alert(1)</script>"}}},
            "children": [],
        },
    },
}

INVALID_SPEC = {"root": "missing", "elements": {}}
LEGACY_OPENUI = 'root = Card([header])\nheader = CardHeader("Legacy", "Old")'


@pytest.fixture()
def page(chrome_binary):
    p = e2e.CDPPage(chrome_binary)
    try:
        yield p
    finally:
        p.close()


def serve(tmp_path, page, hash_id: str = ""):
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    page.navigate(server.address(httpd, hub) + (f"#{hash_id}" if hash_id else ""))
    page.wait_for("Boolean(document.querySelector('.sidebar'))")
    return httpd, hub


def stop(httpd, *fakes):
    httpd.shutdown()
    httpd.server_close()
    for f in fakes:
        f.close()


def open_session(tmp_path, page):
    """Serve *tmp_path* and open the page on a session just created in it."""
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    sid = hub.create(tmp_path).dir.name
    page.navigate(server.address(httpd, hub) + f"#{sid}")
    page.wait_for("Boolean(document.querySelector('#input'))")
    return httpd, hub, sid


def set_input(page, selector: str, value: str):
    page.eval(
        "((sel, val) => { const el = document.querySelector(sel);"
        " const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;"
        " Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val);"
        " el.dispatchEvent(new Event('input', {bubbles: true})); })"
        f"({json.dumps(selector)}, {json.dumps(value)})"
    )


def send_message(page, text: str):
    set_input(page, "#input", text)
    page.eval("document.querySelector('#composer .primary').click()")


def test_page_theme_language_and_settings_persist(tmp_path, isolated_home, page):
    session.save_setting("web_theme", "light")
    httpd, hub = serve(tmp_path, page)
    url = server.address(httpd, hub)
    try:
        page.wait_for("document.documentElement.dataset.theme === 'light' && "
                      "document.documentElement.getAttribute('data-openui-theme') === 'light'")
        assert page.eval("document.documentElement.lang") == "en"

        # switch to Chinese from the sidebar; it persists through the legacy appearance key
        page.eval("document.querySelector('.sidebar button[title=\"Language\"]').click()")
        page.wait_for("document.documentElement.lang === 'zh-CN'")
        assert "设置" in page.eval("document.querySelector('.sidebar-footer').textContent")
        assert page.eval("JSON.parse(localStorage.getItem('freehand.appearance')).language") == "zh"

        page.navigate(url)
        page.wait_for("Boolean(document.querySelector('.sidebar'))")
        page.wait_for("document.documentElement.lang === 'zh-CN' && document.documentElement.dataset.theme === 'light'")

        # open Settings: general switch updates the server setting
        page.eval("document.querySelector('.sidebar-footer .ghost').click()")
        page.wait_for("Boolean(document.querySelector('.settings-nav'))")
        page.wait_for("Boolean(document.querySelector('.setting-card'))")
        assert "设置" in page.eval("document.querySelector('.settings-panel .panel-head h2').textContent")
        page.eval("document.querySelector('.setting-card .switch-btn').click()")
        deadline = time.time() + 5
        while time.time() < deadline and session.read_settings().get("ui_tool") is not False:
            time.sleep(0.05)
        assert session.read_settings().get("ui_tool") is False

        # appearance tab theme select changes server theme and html attribute immediately
        page.eval("[...document.querySelectorAll('.settings-nav button')].find(b => b.dataset.tab === 'appearance').click()")
        page.wait_for("Boolean(document.querySelector('.settings-pane select[aria-label=\"主题\"]'))")
        page.eval("""(() => { const s = document.querySelector('.settings-pane select[aria-label="主题"]');
            s.value = 'dark'; s.dispatchEvent(new Event('change', {bubbles: true})); })()""")
        page.wait_for("document.documentElement.dataset.theme === 'dark'")
        deadline = time.time() + 5
        while time.time() < deadline and session.load_settings().get("web_theme") != "dark":
            time.sleep(0.05)
        assert session.load_settings().get("web_theme") == "dark"
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)


def test_chat_streams_tool_reply_and_renders_markdown(tmp_path, isolated_home, page):
    srv = FakeResponses([
        [call("bash", 1, command="echo e2e-ok > ran.txt")],
        [say("Here is **bold** and [docs](https://example.com/docs).")],
    ])
    session.save_setting("api_base", srv.url)
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('.chat-panel')) && Boolean(document.querySelector('#input'))")
        send_message(page, "please run echo")
        page.wait_for("document.body.innerText.includes('Here is bold') && !document.querySelector('.working-line')",
                      timeout=25)
        assert (tmp_path / "ran.txt").read_text() == "e2e-ok\n"
        assert page.eval("document.querySelector('.msg.assistant strong')?.textContent") == "bold"
        assert page.eval("document.querySelector('.msg.assistant a')?.getAttribute('href')") == "https://example.com/docs"
        assert page.eval("document.querySelector('.msg.user .user-text')?.textContent") == "please run echo"
        # tool output was captured in the transcript details
        assert "e2e-ok" in page.eval("document.querySelector('.tool-details')?.textContent || ''")
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def _tool_session(tmp_path, isolated_home, page, responses):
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
    return httpd, srv


def test_agui_render_ui_card_is_rendered_and_action_continues_backend_flow(tmp_path, isolated_home, page):
    httpd, srv = _tool_session(tmp_path, isolated_home, page, [
        {"content": "先看卡片", "tool_calls": [("render_ui", {"spec": CARD_SPEC, "title": "Demo"})]},
        {"content": "卡片已展示。"},
        {"content": "继续回复已收到。"},
    ])
    try:
        send_message(page, "给我一张卡片")
        page.wait_for("Boolean(document.querySelector('.jsonrender-card [data-slot=\"card\"]'))", timeout=25)
        text = page.eval("document.querySelector('.jsonrender-card').textContent")
        for expected in ("Project overview", "Release readiness", "Revenue", "$48.2k", "Alice", "Ship renderer",
                         "All checks passed", "Demo", "Follow up", "Docs link"):
            assert expected in text, expected
        assert page.eval("document.querySelector('.jsonrender-card [data-slot=\"card\"]').getBoundingClientRect().width") > 600
        assert page.eval("document.querySelectorAll('.jsonrender-card [data-slot=\"metric\"]').length") == 3
        assert page.eval("Boolean(document.querySelector('.jsonrender-card [data-slot=\"table\"]'))")
        assert page.eval("document.querySelector('.jsonrender-card a')?.getAttribute('href')") == "https://example.com/docs"
        # shadcn styling is actually generated and applied, not unstyled fallback markup
        styles = page.eval("""(() => {
          const card = document.querySelector('.jsonrender-card');
          const btn = [...document.querySelectorAll('.jsonrender-card button')].find(b => b.textContent.includes('Tell me more'));
          return [getComputedStyle(card).backgroundColor, getComputedStyle(card).borderRadius,
                  getComputedStyle(btn).backgroundColor, getComputedStyle(btn).color,
                  getComputedStyle(btn).borderRadius, btn.getAttribute('data-slot')];
        })()""")
        assert styles[0] not in ("rgba(0, 0, 0, 0)", "transparent")
        assert styles[1] == "16px"
        assert styles[2] not in ("rgba(0, 0, 0, 0)", "transparent")
        assert styles[3] != styles[2]
        assert styles[4] != "0px"
        assert styles[5] == "button"
        page.wait_for("document.body.innerText.includes('卡片已展示')", timeout=25)
        page.wait_for("!document.querySelector('.working-line')", timeout=10)

        # the state-bound continueConversation action resolves $state and sends the next user message
        page.eval("""[...document.querySelectorAll('.jsonrender-card button')]
          .find(b => b.textContent.includes('Follow up')).click()""")
        page.wait_for("document.body.innerText.includes('继续回复已收到') && !document.querySelector('.working-line')",
                      timeout=25)
        deadline = time.time() + 5
        while time.time() < deadline and not (
            len(srv.requests) >= 2 and any(
                m.get("role") == "user" and "Follow up from state" in str(m.get("content", ""))
                for m in srv.requests[-1].get("messages", [])
            )
        ):
            time.sleep(0.05)
        users = [str(m.get("content", "")) for m in srv.requests[-1]["messages"] if m.get("role") == "user"]
        assert any("Follow up from state" in text for text in users), users[-2:]
        assert all("$state" not in text for text in users[-2:])
        page.set_viewport(390, 844)
        time.sleep(0.2)
        overflow = page.eval("""(() => {
          const card = document.querySelector('.jsonrender-card');
          return {doc: document.documentElement.scrollWidth <= innerWidth + 1,
                  card: card.scrollWidth <= card.clientWidth + 1,
                  tableScroll: getComputedStyle(document.querySelector('[data-slot="table-container"]')).overflowX};
        })()""")
        assert overflow == {"doc": True, "card": True, "tableScroll": "auto"}, overflow
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_agui_render_ui_open_url_only_allows_http_and_https(tmp_path, isolated_home, page):
    httpd, srv = _tool_session(tmp_path, isolated_home, page, [
        {"content": "links", "tool_calls": [("render_ui", {"spec": OPENURL_SPEC})]},
        {"content": "完成"},
    ])
    try:
        send_message(page, "给我链接")
        page.wait_for("Boolean(document.querySelector('.jsonrender-card [data-slot=\"card\"]'))", timeout=25)
        page.eval("window.__opened = []; window.open = function() { window.__opened.push([...arguments]); return null; }")
        page.eval("""[...document.querySelectorAll('.jsonrender-card button')]
          .find(b => b.textContent.includes('Safe docs')).click()""")
        page.wait_for("window.__opened.length === 1")
        opened = page.eval("window.__opened")
        assert opened == [["https://example.com/docs", "_blank", "noopener,noreferrer"]]
        page.eval("""[...document.querySelectorAll('.jsonrender-card button')]
          .find(b => b.textContent.includes('Js link')).click()""")
        page.eval("""[...document.querySelectorAll('.jsonrender-card button')]
          .find(b => b.textContent.includes('Data link')).click()""")
        time.sleep(0.2)
        assert page.eval("window.__opened.length") == 1
        page.wait_for("document.body.innerText.includes('完成') && !document.querySelector('.working-line')", timeout=20)
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_agui_render_ui_invalid_or_missing_spec_falls_back(tmp_path, isolated_home, page):
    httpd, srv = _tool_session(tmp_path, isolated_home, page, [
        {"content": "坏卡片", "tool_calls": [
            ("render_ui", {"spec": INVALID_SPEC, "title": "Broken"}),
            ("render_ui", {"title": "No spec"}),
        ]},
        {"content": "降级完成"},
    ])
    try:
        send_message(page, "坏卡片")
        page.wait_for("document.body.innerText.includes('降级完成') && !document.querySelector('.working-line')",
                      timeout=25)
        page.wait_for("Boolean(document.querySelector('.jsonrender-card[data-jsonrender-card=\"invalid\"]'))")
        assert page.eval("document.querySelectorAll('.card-fallback').length") >= 2
        card_text = page.eval("document.querySelector('.jsonrender-card').textContent")
        assert "missing" in card_text and "Broken" in card_text
        raw = page.eval("document.querySelector('.jsonrender-card pre')?.textContent || ''")
        assert '"root"' in raw and '"missing"' in raw
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_legacy_openui_history_renders_collapsible_source(tmp_path, isolated_home, page):
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        log = session.sessions_dir() / sid / "log"
        log.mkdir(parents=True, exist_ok=True)
        now = time.time()
        events = [
            {"kind": "user", "text": "旧卡片", "ts": now},
            {"kind": "tool_call", "tool": "render_ui",
             "args": json.dumps({"openui": LEGACY_OPENUI, "title": "Legacy"}), "ts": now + 1},
            {"kind": "tool_result", "tool": "render_ui", "title": "Legacy", "chars": len(LEGACY_OPENUI),
             "ts": now + 2},
            {"kind": "assistant", "text": "旧回复", "ts": now + 3},
        ]
        (log / "journal.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n")
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('.jsonrender-card[data-jsonrender-card=\"legacy\"]'))", timeout=15)
        assert "Legacy" in page.eval("document.querySelector('.jsonrender-card').textContent")
        assert page.eval("Boolean(document.querySelector('.legacy-openui summary'))")
        assert page.eval("document.querySelector('.legacy-openui').open") is False
        assert "root = Card" in page.eval("document.querySelector('.legacy-openui pre').textContent")
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)


def test_sidebar_sessions_pin_archive_rename_search_and_delete(tmp_path, isolated_home, page):
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        a = hub.create(tmp_path)
        b = hub.create(tmp_path)
        for ctrl in (a, b):
            (ctrl.dir / ".state").mkdir(exist_ok=True)
            (ctrl.dir / ".state" / "meta.json").write_text(json.dumps({"turn": 1}))
        session.set_title(a.dir, "Alpha")
        session.set_title(b.dir, "Beta")
        page.navigate(server.address(httpd, hub))
        page.wait_for("document.querySelectorAll('.session-row-wrap').length >= 2")
        assert "Alpha" in page.eval("document.querySelector('.sidebar-scroll').textContent")
        assert "Beta" in page.eval("document.querySelector('.sidebar-scroll').textContent")

        # search finds a session and shows its name
        set_input(page, ".search-box input", "Beta")
        page.wait_for("document.querySelectorAll('.session-row-wrap').length === 1")
        assert "Beta" in page.eval("document.querySelector('.session-row-wrap').textContent")
        set_input(page, ".search-box input", "")
        page.wait_for("document.querySelectorAll('.session-row-wrap').length >= 2")

        # pin from row menu
        page.eval("""(() => { const rows = [...document.querySelectorAll('.session-row-wrap')];
            const row = rows.find(r => r.textContent.includes('Alpha'));
            row.querySelector('.row-more').click(); })()""")
        page.wait_for("Boolean(document.querySelector('.row-menu'))")
        page.eval("[...document.querySelectorAll('.row-menu button')].find(b => b.textContent === 'Pin').click()")
        page.wait_for("/pinned/i.test(document.body.innerText)")
        assert session.info(a.dir).get("pinned") is True

        # rename from row menu
        page.eval("""(() => { const rows = [...document.querySelectorAll('.session-row-wrap')];
            const row = rows.find(r => r.textContent.includes('Alpha'));
            row.querySelector('.row-more').click(); })()""")
        page.wait_for("Boolean(document.querySelector('.row-menu'))")
        page.eval("[...document.querySelectorAll('.row-menu button')].find(b => b.textContent === 'Rename').click()")
        page.wait_for("Boolean(document.querySelector('.rename-form input'))")
        set_input(page, ".rename-form input", "Renamed")
        page.eval("document.querySelector('.rename-form').requestSubmit()")
        deadline = time.time() + 5
        while time.time() < deadline and session.info(a.dir).get("title") != "Renamed":
            time.sleep(0.05)
        assert session.info(a.dir).get("title") == "Renamed"
        page.wait_for("document.querySelector('.sidebar-scroll').textContent.includes('Renamed')")

        # archive from row menu, then find it in Archived and unarchive
        page.eval("""(() => { const rows = [...document.querySelectorAll('.session-row-wrap')];
            const row = rows.find(r => r.textContent.includes('Renamed'));
            row.querySelector('.row-more').click(); })()""")
        page.wait_for("Boolean(document.querySelector('.row-menu'))")
        page.eval("[...document.querySelectorAll('.row-menu button')].find(b => b.textContent === 'Archive').click()")
        deadline = time.time() + 5
        while time.time() < deadline and session.info(a.dir).get("archived") is not True:
            time.sleep(0.05)
        assert session.info(a.dir).get("archived") is True
        page.wait_for("!document.body.innerText.includes('Renamed')")
        page.eval("[...document.querySelectorAll('.link-btn')].find(b => b.textContent === 'Archived').click()")
        page.wait_for("document.body.innerText.includes('Renamed')")

        # delete with confirm; shell moved to trash, sidebar refreshes
        page.eval("window.confirm = () => true")
        page.eval("""(() => { const rows = [...document.querySelectorAll('.session-row-wrap')];
            const row = rows.find(r => r.textContent.includes('Beta'));
            row.querySelector('.row-more').click(); })()""")
        page.wait_for("Boolean(document.querySelector('.row-menu'))")
        page.eval("[...document.querySelectorAll('.row-menu button')].find(b => b.textContent === 'Delete').click()")
        deadline = time.time() + 5
        while time.time() < deadline and (session.sessions_dir() / b.dir.name).exists():
            time.sleep(0.05)
        assert not (session.sessions_dir() / b.dir.name).exists()
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)


def test_workbench_files_preview_git_terminal_and_scripts(tmp_path, isolated_home, page):
    work = tmp_path
    (work / "readme.md").write_text("# Readme\n\n- **item** one\n")
    (work / "data.csv").write_text('name,value\n"A,B",42\n')
    (work / "index.html").write_text("<!doctype html><h1>Local page</h1>")
    (work / "notes.txt").write_text("editable text\n")
    subprocess.run(["git", "init", "-b", "main"], cwd=work, check=True, capture_output=True)
    subprocess.run(["git", "config", "user.email", "test@example.test"], cwd=work, check=True)
    subprocess.run(["git", "config", "user.name", "Test"], cwd=work, check=True)
    subprocess.run(["git", "add", "."], cwd=work, check=True)
    subprocess.run(["git", "commit", "-m", "initial"], cwd=work, check=True, capture_output=True)
    (work / "data.csv").write_text('name,value\n"A,B",43\n')
    session.set_trust(work, True)
    httpd, hub = server.make_server(work, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(work).dir.name
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('.chat-panel'))")
        page.eval("[...document.querySelectorAll('.view-tab')].find(b => b.textContent === 'Workbench').click()")
        page.wait_for("Boolean(document.querySelector('.workbench-panel'))")

        # files tree and previews
        page.wait_for("document.querySelector('.file-list')?.textContent.includes('readme.md')")
        page.wait_for("document.querySelector('.file-list')?.textContent.includes('data.csv')")
        page.eval("[...document.querySelectorAll('.tree-row.file')].find(b => b.textContent.includes('readme.md')).click()")
        page.wait_for("document.querySelector('.preview-markdown')?.querySelector('h1')?.textContent === 'Readme'")
        page.eval("[...document.querySelectorAll('.tree-row.file')].find(b => b.textContent.includes('data.csv')).click()")
        page.wait_for("Boolean(document.querySelector('.csv-table'))")
        assert "A,B" in page.eval("document.querySelector('.csv-table').textContent")
        page.eval("[...document.querySelectorAll('.tree-row.file')].find(b => b.textContent.includes('index.html')).click()")
        page.wait_for("Boolean(document.querySelector('.preview-frame'))")
        src = page.eval("document.querySelector('.preview-frame').src")
        assert src.startswith("http://127.0.0.1:") and src.endswith("/index.html")
        assert "allow-scripts" in page.eval("document.querySelector('.preview-frame').getAttribute('sandbox')")

        # editing text and saving a copy through the existing save-as endpoint
        page.eval("[...document.querySelectorAll('.tree-row.file')].find(b => b.textContent.includes('notes.txt')).click()")
        page.wait_for("Boolean(document.querySelector('.file-editor'))")
        set_input(page, ".file-editor", "edited copy content\n")
        page.eval("window.prompt = () => " + json.dumps(str(work / "copy-notes.txt")))
        page.eval("[...document.querySelectorAll('.preview-actions button')].find(b => b.textContent === 'Save as…').click()")
        deadline = time.time() + 5
        while time.time() < deadline and not (work / "copy-notes.txt").exists():
            time.sleep(0.05)
        assert (work / "copy-notes.txt").read_text() == "editable text\n"

        # search files
        set_input(page, ".file-search input", "data")
        page.eval("document.querySelector('.file-search').requestSubmit()")
        page.wait_for("document.querySelector('.file-list')?.textContent.includes('data.csv')")

        # git panel shows changed file and its diff, then stages and commits it
        page.eval("[...document.querySelectorAll('.wb-tab')].find(b => b.textContent === 'Git').click()")
        page.wait_for("Boolean(document.querySelector('.git-tab'))")
        page.wait_for("document.querySelector('.git-tab')?.textContent.includes('data.csv')")
        page.eval("document.querySelector('.git-file-main').click()")
        page.wait_for("document.querySelector('.git-side-col .diff-text')?.textContent.includes('43')")
        page.eval("document.querySelector('.git-file-row input[type=checkbox]').click()")
        page.eval("[...document.querySelectorAll('.git-bulk button')].find(b => b.textContent === 'Stage selected').click()")
        deadline = time.time() + 5
        while time.time() < deadline and not subprocess.run(
                ["git", "diff", "--cached", "--name-only"], cwd=work, capture_output=True, text=True).stdout.strip():
            time.sleep(0.05)
        set_input(page, ".git-message-row textarea", "Update data")
        page.eval("[...document.querySelectorAll('.git-message-row button')].find(b => b.textContent === 'Commit staged').click()")
        deadline = time.time() + 5
        while time.time() < deadline and "Update data" not in subprocess.run(
                ["git", "log", "-1", "--pretty=%s"], cwd=work, capture_output=True, text=True).stdout:
            time.sleep(0.05)
        assert "Update data" in subprocess.run(
            ["git", "log", "-1", "--pretty=%s"], cwd=work, capture_output=True, text=True).stdout

        # terminal starts, receives input and shows output
        page.eval("[...document.querySelectorAll('.wb-tab')].find(b => b.textContent === 'Terminal').click()")
        page.wait_for("Boolean(document.querySelector('.terminal-tab'))")
        page.eval("[...document.querySelectorAll('.terminal-bar button')].find(b => b.textContent.includes('New terminal')).click()")
        page.wait_for("Boolean(document.querySelector('.terminal-output'))")
        set_input(page, ".terminal-input input", "echo workbench-terminal-ok")
        page.eval("document.querySelector('.terminal-input').requestSubmit()")
        page.wait_for("document.querySelector('.terminal-output').textContent.includes('workbench-terminal-ok')", timeout=15)
        page.eval("[...document.querySelectorAll('.terminal-bar button')].find(b => b.textContent.includes('Close terminal')).click()")

        # project scripts save and edit
        page.eval("[...document.querySelectorAll('.wb-tab')].find(b => b.textContent === 'Project scripts').click()")
        page.wait_for("Boolean(document.querySelector('.scripts-tab'))")
        page.eval("[...document.querySelectorAll('.scripts-tab button')].find(b => b.textContent.includes('Add script')).click()")
        page.wait_for("Boolean(document.querySelector('.script-row'))")
        set_input(page, ".script-row > input:nth-of-type(1)", "dev")
        set_input(page, ".script-row > input:nth-of-type(2)", "echo dev")
        page.eval("[...document.querySelectorAll('.scripts-tab button')].find(b => b.textContent === 'Save').click()")
        deadline = time.time() + 5
        while time.time() < deadline and not session.load_settings().get("project_scripts"):
            time.sleep(0.05)
        assert session.load_settings().get("project_scripts")
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)


def test_image_attachment_and_queued_followup_in_chat(tmp_path, isolated_home, page):
    def slow(body):
        time.sleep(1.2)
        return [say("first reply done")]
    srv = FakeResponses([slow, [say("second reply done")]])
    session.save_setting("api_base", srv.url)
    session.set_trust(tmp_path, True)
    png = tmp_path / "pixel.png"
    png.write_bytes(base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="))
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('#input'))")
        # attach an image through the real file input
        doc = page.call("DOM.getDocument")
        node = page.call("DOM.querySelector", {"nodeId": doc["root"]["nodeId"], "selector": "#composer input[type=file]"})
        page.call("DOM.setFileInputFiles", {"nodeId": node["nodeId"], "files": [str(png)]})
        page.wait_for("Boolean(document.querySelector('.pending-image img'))")
        set_input(page, "#input", "look at this")
        page.eval("document.querySelector('#composer .primary').click()")
        page.wait_for("Boolean(document.querySelector('.working-line'))", timeout=10)
        # while it works, Ctrl+Enter queues a separate follow-up message
        set_input(page, "#input", "second message")
        page.eval("document.querySelector('#input').dispatchEvent(new KeyboardEvent('keydown', "
                  "{key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true}))")
        page.wait_for("document.querySelector('.queued-row')?.textContent.includes('second message')", timeout=10)
        page.wait_for("document.body.innerText.includes('first reply done') && "
                      "document.body.innerText.includes('second reply done') && !document.querySelector('.working-line')",
                      timeout=25)
        assert page.eval("document.querySelectorAll('.msg.user .user-images img').length") >= 1
        assert any("input_image" in json.dumps(req) for req in srv.requests)
        second_request = json.dumps(srv.requests[1])
        assert "second message" in second_request and "second message" not in json.dumps(srv.requests[0])
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_suggestion_is_offered_and_accepted_without_sending(tmp_path, isolated_home, page):
    srv = FakeResponses([[say("answer one")]])
    session.save_setting("api_base", srv.url)
    session.save_setting("next_question", True)
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        # Mock only the neighbour suggestion call (it would call the model API itself).
        script = """
          (() => {
            const real = window.fetch.bind(window);
            window.suggestionCalls = [];
            window.fetch = async (input, init) => {
              const url = typeof input === "string" ? input : input.url;
              if (url.endsWith("/suggestion")) {
                const body = JSON.parse(init && init.body || "{}");
                window.suggestionCalls.push(body);
                if (body.cancel) return new Response(JSON.stringify({turn: body.turn, status: "cancelled", text: ""}),
                  {status: 200, headers: {"Content-Type": "application/json"}});
                return new Response(JSON.stringify({turn: body.turn, status: "ready",
                  text: "Add a regression test"}), {status: 200, headers: {"Content-Type": "application/json"}});
              }
              return real(input, init);
            };
          })();
        """
        page.call("Page.addScriptToEvaluateOnNewDocument", {"source": script})
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('#input'))")
        send_message(page, "question")
        page.wait_for("document.body.innerText.includes('answer one') && !document.querySelector('.working-line')",
                      timeout=20)
        page.wait_for("Boolean(document.querySelector('.next-question'))", timeout=10)
        assert "Add a regression test" in page.eval("document.querySelector('.next-question').textContent")
        # Tab accepts into the composer; nothing is sent
        page.eval("document.querySelector('#input').focus()")
        page.eval("document.querySelector('#input').dispatchEvent(new KeyboardEvent('keydown', "
                  "{key: 'Tab', bubbles: true, cancelable: true}))")
        page.wait_for("document.querySelector('#input').value === 'Add a regression test'")
        assert not page.eval("Boolean(document.querySelector('.next-question'))")
        assert len(srv.requests) == 1
        assert page.eval("window.suggestionCalls.some(c => c.turn)") is True
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_settings_adds_connection_and_mcp_server_through_ui(tmp_path, isolated_home, page):
    srv = FakeResponses([])
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        page.navigate(server.address(httpd, hub))
        page.wait_for("Boolean(document.querySelector('.sidebar'))")
        page.eval("document.querySelector('.sidebar-footer .ghost').click()")
        page.wait_for("Boolean(document.querySelector('.settings-nav'))")
        page.eval("[...document.querySelectorAll('.settings-nav button')].find(b => b.dataset.tab === 'models').click()")
        page.wait_for("Boolean(document.querySelector('.preset-tile[data-service=deepseek]'))")
        page.eval("document.querySelector('.preset-tile[data-service=deepseek]').click()")
        page.wait_for("Boolean(document.querySelector('.connection-form input[type=password]'))")
        set_input(page, ".connection-form input[type=password]", "sk-deepseek-test")
        page.eval("[...document.querySelectorAll('.connection-form button')].find(b => b.textContent === 'Save connection').click()")
        deadline = time.time() + 8
        while time.time() < deadline:
            settings = session.load_settings()
            if "deepseek" in str(settings.get("api_base") or ""):
                break
            time.sleep(0.05)
        settings = session.load_settings()
        assert "deepseek" in str(settings.get("api_base") or "")
        assert settings.get("provider") == "openai-chat"
        page.wait_for("document.querySelector('.connections-list')?.textContent.includes('DeepSeek')")
        # a saved key is used only via credentials; the UI never echoes it back
        assert "sk-deepseek-test" not in page.eval("document.body.innerText")

        page.eval("[...document.querySelectorAll('.settings-nav button')].find(b => b.dataset.tab === 'mcp').click()")
        page.wait_for("Boolean(document.querySelector('.mcp-form'))")
        set_input(page, ".mcp-form label:nth-of-type(1) input", "notes")
        set_input(page, ".mcp-form label:nth-of-type(2) input", "npx -y notes-mcp")
        page.eval("document.querySelector('.mcp-form').requestSubmit()")
        page.wait_for("document.body.innerText.includes('notes-mcp')")
        assert "notes" in session.load_settings().get("mcp_servers", {})
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_context_changes_and_rewind_modals(tmp_path, isolated_home, page):
    srv = FakeResponses([[say("first answer")], [say("second answer")]])
    session.save_setting("api_base", srv.url)
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('#input'))")
        send_message(page, "remember this question")
        page.wait_for("document.body.innerText.includes('first answer') && !document.querySelector('.working-line')",
                      timeout=20)

        # context modal lists transcript items
        page.eval("document.querySelector('.session-toolbar button[aria-label=Actions]').click()")
        page.wait_for("Boolean(document.querySelector('.row-menu'))")
        page.eval("[...document.querySelectorAll('.row-menu button')].find(b => b.textContent === \"The model's context\").click()")
        page.wait_for("Boolean(document.querySelector('.context-view'))")
        assert page.eval("document.querySelectorAll('.ctx-table tbody tr').length >= 2") is True
        assert "User" in page.eval("document.querySelector('.ctx-table').textContent")
        page.eval("document.querySelector('.modal-head .icon-btn').click()")
        page.wait_for("!document.querySelector('.modal-backdrop')")

        # changes modal opens with current state
        page.eval("document.querySelector('.session-toolbar button[aria-label=Actions]').click()")
        page.wait_for("Boolean(document.querySelector('.row-menu'))")
        page.eval("[...document.querySelectorAll('.row-menu button')].find(b => b.textContent === 'Changes').click()")
        page.wait_for("Boolean(document.querySelector('.modal-backdrop'))")
        page.wait_for("Boolean(document.querySelector('.changes-view, .modal-body .muted'))")
        page.eval("document.querySelector('.modal-head .icon-btn').click()")
        page.wait_for("!document.querySelector('.modal-backdrop')")

        # rewind dialog lists the user message and rewinds the conversation
        page.eval("document.querySelector('.session-toolbar button[aria-label=Actions]').click()")
        page.wait_for("Boolean(document.querySelector('.row-menu'))")
        page.eval("[...document.querySelectorAll('.row-menu button')].find(b => b.textContent === 'Go back to an earlier message').click()")
        page.wait_for("Boolean(document.querySelector('.rewind-choice'))")
        page.eval("document.querySelector('.rewind-choice').click()")
        page.wait_for("Boolean(document.querySelector('.rewind-confirm-box'))")
        page.eval("[...document.querySelectorAll('.rewind-confirm-box button')].find(b => b.textContent === 'Rewind').click()")
        page.wait_for("!document.querySelector('.modal-backdrop')", timeout=15)
        page.wait_for("document.querySelector('#input').value === 'remember this question'", timeout=10)
        page.wait_for("!document.querySelector('.msg.user')", timeout=10)
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_assistant_local_image_is_served_with_ticket(tmp_path, isolated_home, page):
    (tmp_path / "pixel.png").write_bytes(base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="))
    srv = FakeResponses([[say("Here it is: ![pixel](pixel.png)")]])
    session.save_setting("api_base", srv.url)
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('#input'))")
        send_message(page, "show pixel")
        page.wait_for("document.querySelector('.msg.assistant img')?.naturalWidth > 0", timeout=20)
        src = page.eval("document.querySelector('.msg.assistant img').src")
        assert "/api/sessions/" in src and "path=pixel.png" in src and "ticket=" in src
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


VOICE_THROTTLE_SCRIPT = """
(() => {
  const realFetch = window.fetch.bind(window);
  window.__voiceFetched = [];
  window.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    if (!url.includes("/voice/") || url.endsWith(".js")) return realFetch(input, init);
    window.__voiceFetched.push(url);
    const response = await realFetch(input, init);
    if (!response.body) return response;
    const reader = response.body.getReader();
    const stream = new ReadableStream({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) { controller.close(); return; }
        await new Promise((resolve) => setTimeout(resolve, 4));
        controller.enqueue(value);
      },
    });
    return new Response(stream, { status: response.status, headers: response.headers });
  };
})();
"""


def voice_mic_script(wav_base64: str) -> str:
    """A fake microphone that plays the test WAV through WebAudio instead of capturing hardware."""
    return f"""
(() => {{
  const bytes = Uint8Array.from(atob({json.dumps(wav_base64)}), (c) => c.charCodeAt(0));
  navigator.mediaDevices.getUserMedia = async () => {{
    window.__micCalls = (window.__micCalls || 0) + 1;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctor({{ sampleRate: 16000 }});
    window.__micCtx = ctx;
    if (ctx.state === "suspended") await ctx.resume().catch(() => {{}});
    const buffer = await ctx.decodeAudioData(bytes.buffer.slice(0));
    const destination = ctx.createMediaStreamDestination();
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(destination);
    source.start();
    window.__micSource = source;
    return destination.stream;
  }};
}})();
"""


def read_state(httpd, hub, sid):
    """The session's state as the page's own request gets it."""
    req = urllib.request.Request(f"http://127.0.0.1:{httpd.server_address[1]}/api/sessions/{sid}",
                                 headers={"Authorization": f"Bearer {hub.token}"})
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.load(resp)["state"]


def press(page, key, **modifiers):
    page.eval("document.querySelector('#input').dispatchEvent(new KeyboardEvent('keydown', "
              + json.dumps({"key": key, "bubbles": True, "cancelable": True, **modifiers}) + "))")


def test_composer_shows_the_latest_calls_figures_and_what_they_stand_for(tmp_path, isolated_home, page):
    srv = FakeResponses([[call("bash", 1, command="echo ok > ran.txt")], [say("all done")]])
    session.save_setting("api_base", srv.url)
    session.save_setting("context_window", 20_000)
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("document.querySelector('.model-pill-name')?.textContent === "
                      + json.dumps(session.DEFAULT_MODEL))
        # before any call nothing is invented; the model and the effort moved from the header into the input's pill
        assert page.eval("document.querySelector('.metrics-text').textContent") == "No usage yet"
        assert not page.eval("Boolean(document.querySelector('.model-btn, .effort-select'))")
        assert page.eval("document.querySelector('.auto-badge-text').textContent") == "Full auto (Turbo)"
        assert "no per-call approval" in page.eval("document.querySelector('.auto-badge').title")
        # the shortcuts are said once, to assistive technology, in the words of the keys this machine has
        hint = page.eval("(() => { const s = getComputedStyle(document.querySelector('.composer-hint'));"
                         " return [s.position, s.clip,"
                         " document.querySelector('#input').getAttribute('aria-describedby')]; })()")
        assert hint == ["absolute", "rect(0px, 0px, 0px, 0px)", "composer-keys"]
        assert page.eval("/Enter (sends|steers)/.test(document.querySelector('.composer-hint').textContent)")
        assert page.eval("document.querySelector('#composer .primary').getAttribute('aria-label')") == "Send"
        assert page.eval("document.querySelector('#composer .primary').disabled") is True     # nothing to send yet

        send_message(page, "run it")
        page.wait_for("document.body.innerText.includes('all done') && !document.querySelector('.working-line')",
                      timeout=25)
        state = read_state(httpd, hub, sid)
        inp, cached = 1000 + 1, 900                       # the fake's second call, the latest one
        shown = page.eval("document.querySelector('.metrics-text').textContent")
        found = re.match(r"(\d+) tok/s · Ctx (\d+)% · Cache ([\d.]+)%$", shown)
        assert found, shown
        # rate, the window it filled, and this call's cache hit, as the server derived them from the call
        assert float(found.group(1)) == pytest.approx(state["tokens_per_s"], abs=0.5)
        assert float(found.group(2)) == pytest.approx(100 * state["context_share"], abs=0.5)
        assert float(found.group(3)) == pytest.approx(100 * cached / inp, abs=0.05)
        assert state["last_call"]["input_tokens"] == inp and state["last_call"]["cached_tokens"] == cached

        # the figures open a card with what each stands for
        page.eval("document.querySelector('.metrics').click()")
        page.wait_for("Boolean(document.querySelector('.usage-popover[role=dialog]'))")
        assert page.eval("document.querySelector('.metrics').getAttribute('aria-expanded')") == "true"
        text = page.eval("document.querySelector('.usage-popover').innerText")
        assert f"{inp:,} (New {inp - cached:,})" in text and f"{100 * cached / inp:.1f}% ({cached:,})" in text
        total_in = 1000 + 1001
        total_cached = cached + 900
        assert f"{100 * total_cached / total_in:.1f}% ({total_cached:,} / {total_in:,})" in text    # the session so far
        assert f"{100 * state['context_share']:.0f}% used · {inp:,} / 20,000 tokens · {20_000 - inp:,} left" in text
        assert re.search(r"Model calls\n2", text) and re.search(r"Last turn\n2 calls · [\d.]+ s", text)
        window = state["context_window"]
        assert page.eval("document.querySelector('.ctx-cached').style.width") == f"{100 * cached / window}%"
        assert page.eval("document.querySelector('.ctx-new').style.width") == f"{100 * (inp - cached) / window}%"
        # Escape closes the card and nothing else: the input's own Escape would have cleared the draft
        set_input(page, "#input", "keep this")
        page.eval("document.querySelector('#input').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}))")
        page.wait_for("!document.querySelector('.usage-popover')")                  # a press on the input closed it
        page.eval("document.querySelector('.metrics').click()")
        page.wait_for("Boolean(document.querySelector('.usage-popover'))")
        press(page, "Escape")
        page.wait_for("!document.querySelector('.usage-popover')")
        assert page.eval("document.querySelector('#input').value") == "keep this"
        assert page.eval("document.querySelector('.metrics').getAttribute('aria-expanded')") == "false"
        # a click anywhere else closes it; a click on the figures themselves closes it rather than reopening it
        page.eval("document.querySelector('.metrics').click()")
        page.wait_for("Boolean(document.querySelector('.usage-popover'))")
        page.eval("document.body.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}))")
        page.wait_for("!document.querySelector('.usage-popover')")
        page.eval("document.querySelector('.metrics').click()")
        page.wait_for("Boolean(document.querySelector('.usage-popover'))")
        page.eval("(() => { const b = document.querySelector('.metrics');"
                  " b.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true})); b.click(); })()")
        page.wait_for("!document.querySelector('.usage-popover')")
        # the slash menu still opens from the input
        set_input(page, "#input", "/mo")
        page.wait_for("[...document.querySelectorAll('.slash-menu button')].some((b) => "
                      "b.textContent.startsWith('/model'))")
        press(page, "Escape")
        page.wait_for("!document.querySelector('.slash-menu')")
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_model_pill_opens_the_picker_and_sets_the_effort(tmp_path, isolated_home, page):
    srv = FakeResponses([])
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('.model-pill'))")
        assert not page.eval("Boolean(document.querySelector('.model-btn, .effort-select'))")
        page.eval("document.querySelector('.model-pill').click()")
        page.wait_for("Boolean(document.querySelector('.effort-row'))")
        efforts = page.eval("[...document.querySelectorAll('.effort-row button')].map(b => b.textContent)")
        wanted = next(e for e in efforts if e != "Default")
        page.eval(f"[...document.querySelectorAll('.effort-row button')].find(b => b.textContent === "
                  f"{json.dumps(wanted)}).click()")
        page.wait_for(f"document.querySelector('.model-pill-effort')?.textContent === {json.dumps(wanted)}")
        assert read_state(httpd, hub, sid)["reasoning_effort"] == wanted
        # the needle follows the effort, and /effort still steps to the next one from the input
        before = page.eval("document.querySelector('.effort-gauge line').getAttribute('transform')")
        page.eval("document.querySelector('.modal-head .icon-btn').click()")
        page.wait_for("!document.querySelector('.modal-backdrop')")
        offered = read_state(httpd, hub, sid)["efforts"]
        set_input(page, "#input", "/effort")
        press(page, "Enter")
        nxt = offered[(offered.index(wanted) + 1) % len(offered)]
        page.wait_for(f"document.querySelector('.model-pill-effort')?.textContent === {json.dumps(nxt)}")
        assert page.eval("document.querySelector('.effort-gauge line').getAttribute('transform')") != before
        assert read_state(httpd, hub, sid)["reasoning_effort"] == nxt
        # /model opens the same picker
        set_input(page, "#input", "/model")
        press(page, "Enter")
        page.wait_for("Boolean(document.querySelector('.effort-row'))")
        assert page.eval("document.querySelector('.model-pill').getAttribute('aria-expanded')") == "true"
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_voice_input_setting_hides_microphone_and_asks_before_downloading(tmp_path, isolated_home, page):
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        base = server.address(httpd, hub)
        switch = 'button[role="switch"][aria-label="Voice input"]'
        page.navigate(base + "#settings")
        page.wait_for(f"Boolean(document.querySelector({json.dumps(switch)}))")
        page.wait_for("!document.querySelector('.settings-pane .muted')")
        assert page.eval(f"document.querySelector({json.dumps(switch)}).getAttribute('aria-checked')") == "true"
        click(page, switch)
        page.wait_for(f"document.querySelector({json.dumps(switch)}).getAttribute('aria-checked') === 'false'")
        deadline = time.time() + 5
        while time.time() < deadline and session.read_settings().get("voice_input") is not False:
            time.sleep(0.05)
        assert session.read_settings()["voice_input"] is False

        # Off hides the microphone entry in the chat composer, also after a refresh.
        page.navigate(base + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('#input'))")
        page.wait_for("!document.querySelector('.mic-btn')")
        page.navigate(base + "#settings")
        page.wait_for(f"Boolean(document.querySelector({json.dumps(switch)}))")
        page.wait_for("!document.querySelector('.settings-pane .muted')")
        page.wait_for(f"document.querySelector({json.dumps(switch)}).getAttribute('aria-checked') === 'false'")

        # Turning it on prompts for the model download; cancelling downloads nothing and keeps the switch on.
        click(page, switch)
        page.wait_for("Boolean(document.querySelector('.voice-download-modal'))")
        assert "38 MB" in page.eval("document.querySelector('.voice-download-modal').innerText")
        click(page, '[data-voice-action="cancel"]')
        page.wait_for("!document.querySelector('.voice-download-modal')")
        page.wait_for(f"document.querySelector({json.dumps(switch)}).getAttribute('aria-checked') === 'true'")
        deadline = time.time() + 5
        while time.time() < deadline and session.read_settings().get("voice_input") is not True:
            time.sleep(0.05)
        assert session.read_settings()["voice_input"] is True
        assert page.eval("caches.open('su-voice-v1').then((c) => c.keys()).then((k) => k.length)") == 0
        assert page.eval("window.__voiceFetched || []") == []
        page.navigate(base + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('.mic-btn'))")
        assert page.eval("document.querySelector('.mic-btn').disabled") is False
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)


def test_voice_streams_local_recognition_caches_model_and_reports_permission(tmp_path, isolated_home, page):
    voice_dir = Path(server.WEB) / "voice"
    needed = [
        "encoder.onnx",
        "decoder.onnx",
        "joiner.onnx",
        "tokens.txt",
        "sherpa-onnx-wasm-main-asr.wasm",
        "sherpa-onnx-wasm-main-asr.js",
        "sherpa-onnx-asr.js",
    ]
    if not all((voice_dir / name).is_file() for name in needed):
        pytest.skip("voice assets are not prepared; run scripts/voice-assets.py and npm run build in frontend/")
    wav = base64.b64encode((Path(__file__).parent / "fixtures" / "voice_zh.wav").read_bytes()).decode()
    page.call("Page.addScriptToEvaluateOnNewDocument", {"source": VOICE_THROTTLE_SCRIPT})
    page.call("Page.addScriptToEvaluateOnNewDocument", {"source": voice_mic_script(wav)})
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        base = server.address(httpd, hub)
        page.navigate(base + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('.mic-btn'))")
        assert page.eval("document.querySelector('.mic-btn').disabled") is False

        # First use: confirm dialog -> download with visible progress -> automatically starts recording.
        click(page, ".mic-btn")
        page.wait_for("Boolean(document.querySelector('.voice-download-modal'))")
        assert "38 MB" in page.eval("document.querySelector('.voice-download-modal').innerText")
        click(page, '[data-voice-action="download"]')
        page.wait_for("Boolean(document.querySelector('.voice-progress'))")
        page.wait_for("Number(document.querySelector('.voice-progress-text')?.dataset.voiceProgress || 0) > 0")
        page.wait_for("!document.querySelector('.voice-download-modal')", timeout=40)
        assert page.eval("Boolean(window.__voiceFetched && window.__voiceFetched.length >= 5)") is True
        assert page.eval("caches.match('/voice/__complete__.json').then(Boolean)") is True
        page.wait_for("document.querySelector('.mic-btn').getAttribute('aria-pressed') === 'true'", timeout=25)
        assert "listening" in page.eval("document.querySelector('.mic-btn').className")

        # Streaming: Chinese text appears while still listening and keeps growing.
        page.wait_for("document.querySelector('#input').value.length > 0", timeout=25)
        first = page.eval("document.querySelector('#input').value")
        assert re.search(r"[\u4e00-\u9fff]", first), first
        assert page.eval("document.querySelector('.mic-btn').getAttribute('aria-pressed')") == "true"
        page.wait_for(f"document.querySelector('#input').value.length > {len(first)}", timeout=20)
        streaming = page.eval("document.querySelector('#input').value")
        assert streaming.startswith(first) and len(streaming) > len(first)
        assert page.eval("document.querySelector('#composer .primary').disabled") is False

        # Stopping finalizes in place; it never sends automatically and the existing send button stays usable.
        click(page, ".mic-btn")
        page.wait_for("document.querySelector('.mic-btn').getAttribute('aria-pressed') === 'false'")
        final = page.eval("document.querySelector('#input').value")
        assert re.search(r"[\u4e00-\u9fff]", final) and len(final) >= len(streaming)
        assert page.eval("document.querySelector('#composer .primary').disabled") is False
        assert page.eval("document.querySelector('#composer .primary').getAttribute('aria-label')") == "Send"

        # Cached in browser storage: after a refresh the prompt is gone and recording starts directly.
        page.navigate(base + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('.mic-btn'))")
        click(page, ".mic-btn")
        page.wait_for("document.querySelector('.mic-btn').getAttribute('aria-pressed') === 'true'", timeout=25)
        assert page.eval("Boolean(document.querySelector('.voice-download-modal'))") is False
        click(page, ".mic-btn")
        page.wait_for("document.querySelector('.mic-btn').getAttribute('aria-pressed') === 'false'")

        # A refused microphone gets a friendly message and the button returns to idle.
        page.eval(
            "navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError'))"
        )
        click(page, ".mic-btn")
        page.wait_for("document.body.innerText.includes('Microphone access was denied')")
        page.wait_for("document.querySelector('.mic-btn').getAttribute('aria-pressed') === 'false'")
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)

def test_composer_folds_on_a_phone_and_speaks_the_page_language(tmp_path, isolated_home, page):
    httpd, hub, _ = open_session(tmp_path, page)
    try:
        page.wait_for("Boolean(document.querySelector('.model-pill'))")
        page.eval("document.querySelector('.sidebar button[title=\"Language\"]').click()")
        page.wait_for("document.documentElement.lang === 'zh-CN'")
        assert page.eval("document.querySelector('#input').placeholder") == \
            "向智能体提问 · 键入 @ 引用上下文 · 键入 / 调出快捷操作"
        assert page.eval("document.querySelector('.auto-badge-text').textContent") == "全自动放行 (Turbo)"
        assert "没有逐条审批" in page.eval("document.querySelector('.auto-badge').title")
        assert page.eval("document.querySelector('.metrics-text').textContent") == "暂无用量"
        assert page.eval("document.querySelector('.metrics').title") == "用量详情"
        assert page.eval("document.querySelector('#composer .primary').getAttribute('aria-label')") == "发送"

        page.call("Emulation.setDeviceMetricsOverride",
                  {"width": 390, "height": 760, "deviceScaleFactor": 1, "mobile": True})
        page.wait_for("matchMedia('(max-width: 600px)').matches")
        # every control stays in the box; the badge keeps its shield and drops its words; the figures get their own line
        assert page.eval("""(() => { const bar = document.querySelector('.composer-bar').getBoundingClientRect();
            return [...document.querySelectorAll('.composer-bar > *')].filter((el) => {
              const r = el.getBoundingClientRect();
              return r.right > bar.right + 0.5 || r.left < bar.left - 0.5; }).map((el) => el.className); })()""") == []
        assert page.eval("getComputedStyle(document.querySelector('.auto-badge-text')).display") == "none"
        assert page.eval("document.querySelector('.auto-badge').title.includes('没有逐条审批')")
        assert page.eval("document.querySelector('.metrics').getBoundingClientRect().top >= "
                         "document.querySelector('#composer .primary').getBoundingClientRect().bottom")
        assert page.eval("document.querySelector('.model-pill-name').getBoundingClientRect().width") > 60
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)

def test_reasoning_merges_into_a_single_thinking_block_and_survives_reload(tmp_path, isolated_home, page):
    httpd, srv = _tool_session(tmp_path, isolated_home, page, [
        {"reasoning": "Thought one", "content": "First progress.",
         "tool_calls": [("bash", {"command": "echo one"})]},
        {"reasoning": "Thought two", "content": "Second progress.",
         "tool_calls": [("bash", {"command": "echo two"})]},
        {"reasoning": "Thought three", "content": "Final answer."},
    ])
    try:
        send_message(page, "please think")
        page.wait_for("document.querySelectorAll('.msg.assistant').length === 3 && "
                      "document.body.innerText.includes('Final answer.') && !document.querySelector('.working-line')",
                      timeout=25)
        assert page.eval("document.querySelectorAll('.turn-block').length") == 1
        assert page.eval("document.querySelectorAll('.turn-block .reasoning').length") == 1
        assert page.eval("[...document.querySelectorAll('.reasoning-step')].map(n => n.textContent)") == \
            ["Thought one", "Thought two", "Thought three"]
        # Collapsed by default once the answer is complete, with real button semantics.
        assert page.eval("document.querySelector('.reasoning-toggle').tagName") == "BUTTON"
        assert page.eval("document.querySelector('.reasoning-toggle').getAttribute('aria-expanded')") == "false"
        assert page.eval("document.querySelector('.reasoning-body').hidden") is True
        assert page.eval("document.querySelector('.reasoning-body').id === "
                         "document.querySelector('.reasoning-toggle').getAttribute('aria-controls')") is True
        # Thinking stays inside the thinking block; the answer body has only user-facing text and tools.
        assert page.eval("document.querySelector('.reasoning').textContent.includes('progress')") is False
        assert page.eval("[...document.querySelectorAll('.msg.assistant .markdown')].every(n => "
                         "!n.textContent.includes('Thought'))") is True
        assert page.eval("[...document.querySelectorAll('.msg.assistant .markdown')].map(n => "
                         "n.textContent.trim())") == \
            ["First progress.", "Second progress.", "Final answer."]
        assert page.eval("document.querySelectorAll('.tool-details').length") == 2
        tool_text = page.eval("[...document.querySelectorAll('.tool-details')].map(n => n.textContent).join('\\n')")
        assert "echo one" in tool_text and "echo two" in tool_text
        children = page.eval("[...document.querySelector('.turn-block').children].map(n => n.className)")
        assert children[0].startswith("msg user") and "reasoning" in children[1]
        assert all("reasoning" not in name for name in children[2:])
        assert any("msg assistant" in name for name in children[2:])

        click(page, ".reasoning-toggle")
        page.wait_for("document.querySelector('.reasoning-toggle').getAttribute('aria-expanded') === 'true'")
        assert page.eval("document.querySelector('.reasoning-body').hidden") is False
        assert page.eval("document.querySelector('.reasoning-body').getBoundingClientRect().height") > 0
        click(page, ".reasoning-toggle")
        page.wait_for("document.querySelector('.reasoning-toggle').getAttribute('aria-expanded') === 'false'")

        # Reloading reads the same journal and still shows one block.
        page.call("Page.reload")
        page.wait_for("document.querySelectorAll('.reasoning').length === 1 && "
                      "document.querySelectorAll('.msg.assistant').length === 3", timeout=15)
        assert page.eval("[...document.querySelectorAll('.reasoning-step')].map(n => n.textContent)") == \
            ["Thought one", "Thought two", "Thought three"]
        assert page.eval("document.querySelector('.reasoning-toggle').getAttribute('aria-expanded')") == "false"

        # Both themes restyle the block, and the 390px layout does not overflow.
        colors = page.eval("""(() => {
          const root = document.documentElement;
          const el = document.querySelector('.reasoning');
          const light = getComputedStyle(el).backgroundColor;
          root.setAttribute('data-theme', 'dark');
          root.setAttribute('data-openui-theme', 'dark');
          root.classList.add('dark');
          const dark = getComputedStyle(el).backgroundColor;
          root.setAttribute('data-theme', 'light');
          root.setAttribute('data-openui-theme', 'light');
          root.classList.remove('dark');
          return [light, dark];
        })()""")
        assert colors[0] != colors[1]
        page.set_viewport(390, 844)
        page.wait_for("document.querySelector('.reasoning').getBoundingClientRect().width <= innerWidth")
        box = page.eval("(() => { const r = document.querySelector('.reasoning').getBoundingClientRect();"
                        " return [r.left, r.right, document.documentElement.scrollWidth, innerWidth]; })()")
        assert 0 <= box[0] and box[1] <= box[3] + 1
        assert box[2] <= box[3] + 1

        # Chinese UI labels the block and keeps the same single block from history.
        page.set_viewport(1280, 860)
        page.eval("localStorage.setItem('freehand.appearance', JSON.stringify({language: 'zh'}))")
        page.call("Page.reload")
        page.wait_for("document.documentElement.lang === 'zh-CN' && "
                      "document.querySelectorAll('.reasoning').length === 1", timeout=15)
        assert "思考" in page.eval("document.querySelector('.reasoning-toggle').textContent")
        assert page.eval("document.querySelector('.reasoning-toggle').getAttribute('aria-expanded')") == "false"
        click(page, ".reasoning-toggle")
        page.wait_for("document.querySelector('.reasoning-toggle').getAttribute('aria-expanded') === 'true'")
        assert page.eval("document.querySelectorAll('.reasoning-step').length") == 3
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


def test_live_interleaved_reasoning_text_and_tools_keep_one_expanded_thinking_block(tmp_path, isolated_home, page):
    httpd, hub, _ = open_session(tmp_path, page)
    try:
        page.eval(r"""(() => {
          const realFetch = window.fetch.bind(window);
          const enc = new TextEncoder();
          window.__failHistory = false;
          window.fetch = async (input, init) => {
            const url = typeof input === "string" ? input : input.url;
            if (url === "/ag-ui") {
              const stream = new ReadableStream({
                async start(controller) {
                  const send = (ev) => controller.enqueue(enc.encode("data: " + JSON.stringify(ev) + "\n\n"));
                  send({type: "RUN_STARTED"});
                  send({type: "REASONING_START", messageId: "rs1"});
                  send({type: "REASONING_MESSAGE_START", messageId: "r1", role: "reasoning"});
                  send({type: "REASONING_MESSAGE_CONTENT", messageId: "r1", delta: "First thought"});
                  await new Promise((resolve) => { window.__gate1 = () => { window.__gate1 = null; resolve(); }; });
                  send({type: "TEXT_MESSAGE_START", messageId: "t1", role: "assistant"});
                  send({type: "TEXT_MESSAGE_CONTENT", messageId: "t1", delta: "Progress one."});
                  send({type: "REASONING_MESSAGE_END", messageId: "r1"});
                  send({type: "REASONING_END", messageId: "rs1"});
                  send({type: "TEXT_MESSAGE_END", messageId: "t1"});
                  send({type: "TOOL_CALL_START", toolCallId: "c1", toolCallName: "bash"});
                  send({type: "TOOL_CALL_ARGS", toolCallId: "c1", delta: JSON.stringify({command: "echo one"})});
                  send({type: "TOOL_CALL_END", toolCallId: "c1"});
                  send({type: "REASONING_START", messageId: "rs2"});
                  send({type: "REASONING_MESSAGE_START", messageId: "r2", role: "reasoning"});
                  send({type: "REASONING_MESSAGE_CONTENT", messageId: "r2", delta: "Second thought"});
                  await new Promise((resolve) => { window.__gate2 = () => { window.__gate2 = null; resolve(); }; });
                  send({type: "REASONING_MESSAGE_END", messageId: "r2"});
                  send({type: "REASONING_END", messageId: "rs2"});
                  send({type: "TEXT_MESSAGE_START", messageId: "t2", role: "assistant"});
                  send({type: "TEXT_MESSAGE_CONTENT", messageId: "t2", delta: "Final answer."});
                  send({type: "TEXT_MESSAGE_END", messageId: "t2"});
                  send({type: "RUN_FINISHED"});
                  controller.close();
                }
              });
              return new Response(stream, {status: 200, headers: {"Content-Type": "text/event-stream"}});
            }
            if (window.__failHistory && url.includes("history=recent")) {
              return new Response(JSON.stringify({error: "keep streamed timeline"}), {
                status: 500, headers: {"Content-Type": "application/json"}});
            }
            return realFetch(input, init);
          };
        })()""")
        page.eval("window.__failHistory = true")
        send_message(page, "stream this")

        page.wait_for("Boolean(window.__gate1) && Boolean(document.querySelector('.reasoning'))", timeout=10)
        assert page.eval("document.querySelectorAll('.reasoning').length") == 1
        assert page.eval("document.querySelector('.reasoning-toggle').getAttribute('aria-expanded')") == "true"
        assert page.eval("document.querySelector('.reasoning-body').hidden") is False
        assert "Thinking…" in page.eval("document.querySelector('.reasoning-toggle').textContent")
        assert page.eval("[...document.querySelectorAll('.reasoning-step')].map(n => n.textContent)") == \
            ["First thought"]

        page.eval("window.__gate1()")
        page.wait_for("Boolean(window.__gate2) && document.querySelectorAll('.reasoning-step').length === 2 && "
                      "document.querySelectorAll('.msg.assistant').length === 1", timeout=10)
        assert page.eval("document.querySelectorAll('.reasoning').length") == 1
        assert page.eval("[...document.querySelectorAll('.reasoning-step')].map(n => n.textContent)") == \
            ["First thought", "Second thought"]
        assert "Thinking…" in page.eval("document.querySelector('.reasoning-toggle').textContent")
        assert page.eval("document.querySelector('.reasoning-toggle').getAttribute('aria-expanded')") == "true"
        children = page.eval("[...document.querySelector('.turn-block').children].map(n => n.className)")
        assert children[0].startswith("msg user") and "reasoning" in children[1]
        assert "msg assistant" in children[2] and "tool-details" in children[3]
        assert page.eval("document.querySelector('.reasoning').textContent.includes('Progress one.')") is False
        assert page.eval("document.querySelector('.tool-details').textContent.includes('echo one')") is True

        page.eval("window.__gate2()")
        page.wait_for("document.body.innerText.includes('Final answer.') && "
                      "document.querySelector('.reasoning-toggle').getAttribute('aria-expanded') === 'false' && "
                      "!document.querySelector('.working-line')", timeout=10)
        assert page.eval("document.querySelectorAll('.reasoning').length") == 1
        assert page.eval("document.querySelectorAll('.reasoning-step').length") == 2
        assert "Thinking" in page.eval("document.querySelector('.reasoning-toggle').textContent")
        assert "…" not in page.eval("document.querySelector('.reasoning-toggle').textContent")
        assert page.eval("document.querySelector('.reasoning-body').hidden") is True
        assert page.eval("[...document.querySelectorAll('.msg.assistant .markdown')].map(n => "
                         "n.textContent.trim())") == \
            ["Progress one.", "Final answer."]
        click(page, ".reasoning-toggle")
        page.wait_for("document.querySelector('.reasoning-toggle').getAttribute('aria-expanded') === 'true'")
        assert page.eval("document.querySelectorAll('.reasoning-step').length") == 2
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)


def test_legacy_history_with_multiple_reasoning_sections_renders_one_block_per_turn(tmp_path, isolated_home, page):
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        log = session.sessions_dir() / sid / "log"
        log.mkdir(parents=True, exist_ok=True)
        now = time.time()
        events = [
            {"kind": "user", "text": "old question", "ts": now},
            {"kind": "reasoning", "text": "Old thought one", "ts": now + 1},
            {"kind": "tool_call", "tool": "apply_patch", "args": json.dumps({"path": "a.txt"}), "ts": now + 2},
            {"kind": "tool_result", "tool": "apply_patch", "ts": now + 3},
            {"kind": "reasoning", "text": "Old thought two", "ts": now + 4},
            {"kind": "assistant", "text": "Old answer one.", "ts": now + 5},
            {"kind": "reasoning", "text": "Old thought three", "ts": now + 6},
            {"kind": "assistant", "text": "Old answer two.", "ts": now + 7},
            {"kind": "user", "text": "second question", "ts": now + 8},
            {"kind": "reasoning", "text": "Second turn thought", "ts": now + 9},
            {"kind": "assistant", "text": "Second answer.", "ts": now + 10},
        ]
        (log / "journal.jsonl").write_text("\n".join(json.dumps(e) for e in events) + "\n")
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("document.querySelectorAll('.reasoning').length === 2 && "
                      "document.querySelectorAll('.msg.assistant').length === 3", timeout=15)
        assert page.eval("[...document.querySelectorAll('.turn-block')].map(t => "
                         "t.querySelectorAll('.reasoning').length)") == [1, 1]
        assert page.eval("[...document.querySelectorAll('.reasoning')].map(r => "
                         "[...r.querySelectorAll('.reasoning-step')].map(n => n.textContent))") == \
            [["Old thought one", "Old thought two", "Old thought three"], ["Second turn thought"]]
        assert page.eval("[...document.querySelectorAll('.msg.assistant .markdown')].map(n => "
                         "n.textContent.trim())") == \
            ["Old answer one.", "Old answer two.", "Second answer."]
        assert page.eval("document.querySelectorAll('.tool-details').length") == 1
        assert page.eval("[...document.querySelectorAll('.reasoning-toggle')].every(b => "
                         "b.getAttribute('aria-expanded') === 'false')") is True
        page.set_viewport(390, 844)
        page.wait_for("document.querySelector('.reasoning').getBoundingClientRect().width <= innerWidth")
        assert page.eval("document.documentElement.scrollWidth <= innerWidth + 1") is True
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd)

def test_quote_recall_and_single_thinking_block_work_together(tmp_path, isolated_home, page):
    httpd, srv = _tool_session(tmp_path, isolated_home, page, [
        {"reasoning": "Thought for the first answer.", "content": "Initial answer text."},
        {"reasoning": "Thought after quoting.", "content": "Quoted reply."},
    ])
    try:
        send_message(page, "original question")
        page.wait_for("document.querySelectorAll('.msg.assistant .markdown').length === 1 && "
                      "document.body.innerText.includes('Initial answer text.') && "
                      "!document.querySelector('.working-line')", timeout=25)
        # Both features render together: one thinking block above the reply and message actions.
        assert page.eval("document.querySelectorAll('.reasoning').length") == 1
        assert page.eval("[...document.querySelectorAll('.reasoning-step')].map(n => n.textContent)") == \
            ["Thought for the first answer."]
        assert page.eval("document.querySelector('.msg.user button[title=\"Quote\"]') !== null") is True
        assert page.eval("document.querySelector('.msg.user button[title=\"Recall message and edit\"]') "
                         "!== null") is True
        assert page.eval("document.querySelector('.msg.assistant .assistant-actions "
                         "button[title=\"Quote\"]') !== null") is True
        assert page.eval("document.querySelectorAll('.msg.assistant .assistant-actions button').length") == 2

        # Quote an assistant reply: the quoted banner appears and can be cancelled.
        page.eval("document.querySelector('.msg.assistant .assistant-actions button[title=\"Quote\"]').click()")
        page.wait_for("Boolean(document.querySelector('.quoted-banner'))")
        assert "Quoting Assistant" in page.eval("document.querySelector('.quoted-banner').textContent")
        assert "Initial answer text." in page.eval("document.querySelector('.quoted-banner').textContent")
        page.eval("document.querySelector('.quoted-banner button[title=\"Cancel\"]').click()")
        page.wait_for("!document.querySelector('.quoted-banner')")

        # Quote the user's message, add text and send; the quoted block goes into the next user message.
        page.eval("document.querySelector('.msg.user button[title=\"Quote\"]').click()")
        page.wait_for("Boolean(document.querySelector('.quoted-banner'))")
        assert "Quoting You" in page.eval("document.querySelector('.quoted-banner').textContent")
        assert "original question" in page.eval("document.querySelector('.quoted-banner').textContent")
        page.set_viewport(390, 844)
        page.wait_for("document.querySelector('.quoted-banner').getBoundingClientRect().right <= innerWidth + 1")
        assert page.eval("document.documentElement.scrollWidth <= innerWidth + 1") is True
        page.set_viewport(1280, 860)
        send_message(page, "follow up")
        page.wait_for("document.body.innerText.includes('Quoted reply.') && !document.querySelector('.working-line')",
                      timeout=25)
        assert page.eval("!document.querySelector('.quoted-banner')") is True
        assert page.eval("document.querySelectorAll('.turn-block').length") == 2
        assert page.eval("document.querySelectorAll('.reasoning').length") == 2
        assert page.eval("[...document.querySelectorAll('.turn-block')].map(t => "
                         "t.querySelectorAll('.reasoning').length)") == [1, 1]
        assert page.eval("[...document.querySelectorAll('.msg.assistant .markdown')].map(n => "
                         "n.textContent.trim())") == ["Initial answer text.", "Quoted reply."]
        assert page.eval("[...document.querySelectorAll('.msg.user')].at(-1).textContent"
                         ".includes('original question')") is True
        assert page.eval("[...document.querySelectorAll('.msg.user')].at(-1).textContent.includes('follow up')") is True
        sent = json.dumps(srv.requests[-1])
        assert "> original question" in sent and "follow up" in sent

        # Recall the last user message: it rewinds that turn, restores the text into the editor, and keeps one block.
        page.eval("[...document.querySelectorAll('.msg.user')].at(-1).querySelector("
                  "'button[title=\"Recall message and edit\"]').click()")
        page.wait_for("document.querySelectorAll('.msg.user').length === 1 && "
                      "document.querySelector('#input').value.includes('follow up')", timeout=15)
        assert page.eval("document.querySelectorAll('.reasoning').length") == 1
        assert page.eval("document.querySelectorAll('.msg.assistant .markdown').length") == 1
        draft = page.eval("document.querySelector('#input').value")
        assert "original question" in draft and "follow up" in draft
        assert page.eval("document.querySelectorAll('.turn-block').length") == 1

        # Reload: quote/recall controls and the single thinking block both survive history load.
        page.call("Page.reload")
        page.wait_for("document.querySelectorAll('.reasoning').length === 1 && "
                      "document.querySelectorAll('.msg.assistant .markdown').length === 1", timeout=15)
        assert page.eval("document.querySelector('.msg.user button[title=\"Quote\"]') !== null") is True
        assert page.eval("document.querySelector('.msg.user button[title=\"Recall message and edit\"]') "
                         "!== null") is True
        assert page.eval("document.querySelectorAll('.reasoning-step').length") == 1
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)
