"""Regression tests for the shipped React frontend: auth, theme, i18n, chat, settings, sidebar, workbench."""
from __future__ import annotations

import base64
import json
import subprocess
import threading
import time

import pytest

import test_web_e2e as e2e
from fake_providers import FakeChat
from fakes import FakeResponses, call, say
from freehand import server, session

OPENUI = 'root = Card([header, txt])\nheader = CardHeader("Hello", "World")\ntxt = TextContent("Body")'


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


def test_agui_render_ui_card_is_rendered_and_action_continues_backend_flow(tmp_path, isolated_home, page):
    srv = FakeChat([
        {"content": "先看卡片", "tool_calls": [("render_ui", {"openui": OPENUI, "title": "Demo"})]},
        {"content": "卡片已展示。"},
    ])
    isolated_home.mkdir(parents=True, exist_ok=True)
    (isolated_home / "config.json").write_text(json.dumps({
        "provider": "openai-chat", "model": "fake", "api_base": srv.url + "/v1",
        "auth": "api_key", "api_key_env": "TEST_KEY"}))
    (isolated_home / "auth.json").write_text(json.dumps({"api_keys": {"TEST_KEY": "k"}}))
    session.set_trust(tmp_path, True)
    httpd, hub = server.make_server(tmp_path, 0)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    try:
        sid = hub.create(tmp_path).dir.name
        page.navigate(server.address(httpd, hub) + f"#{sid}")
        page.wait_for("Boolean(document.querySelector('#input'))")
        send_message(page, "给我一张卡片")
        page.wait_for("Boolean(document.querySelector('.openui-card'))", timeout=25)
        text = page.eval("document.querySelector('.openui-card').textContent")
        assert "Hello" in text and "World" in text
        assert "Demo" in text
        page.wait_for("document.body.innerText.includes('卡片已展示')", timeout=25)
        page.wait_for("!document.querySelector('.working-line')", timeout=10)
        assert not page.exceptions, page.exceptions
        assert not page.console_errors, page.console_errors
    finally:
        stop(httpd, srv)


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
