import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost, bootstrapToken, ApiClientError, errorText } from "./api";
import { Sidebar } from "./components/Sidebar";
import { Chat } from "./components/Chat";
import { SettingsPanel } from "./components/Settings";
import { WorkbenchPanel } from "./components/Workbench";

type View = "chat" | "settings" | "workbench";

function applyTheme(theme: string) {
  const resolved =
    theme === "system"
      ? window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches
        ? "light"
        : "dark"
      : theme === "light"
        ? "light"
        : "dark";
  document.documentElement.setAttribute("data-theme", resolved);
  document.documentElement.setAttribute("data-openui-theme", resolved);
}

export default function App() {
  const [hasToken] = useState(() => Boolean(bootstrapToken()));
  const [tokenInput, setTokenInput] = useState("");
  const [overview, setOverview] = useState<any>(null);
  const [activeId, setActiveId] = useState<string | null>(() => localStorage.getItem("freehand.session") || null);
  const [view, setView] = useState<View>("chat");
  const [error, setError] = useState("");

  const refreshOverview = useCallback(async () => {
    try {
      const data = await apiGet("/api/state?projects=80&all_no_project=1");
      setOverview(data);
      setError("");
    } catch (e) {
      if (e instanceof ApiClientError && e.status === 403) {
        localStorage.removeItem("freehand.token");
        window.location.reload();
      } else {
        setError(errorText(e));
      }
    }
  }, []);

  useEffect(() => {
    if (!hasToken) return;
    void refreshOverview();
    apiGet("/api/settings")
      .then((d) => {
        const theme = d.values?.web_theme || "dark";
        applyTheme(theme);
      })
      .catch(() => applyTheme("dark"));
    const timer = setInterval(() => void refreshOverview(), 12000);
    return () => clearInterval(timer);
  }, [hasToken, refreshOverview]);

  useEffect(() => {
    if (activeId) localStorage.setItem("freehand.session", activeId);
    else localStorage.removeItem("freehand.session");
  }, [activeId]);

  const selectSession = (id: string) => {
    setActiveId(id);
    setView("chat");
  };

  const firstSessionId = (data: any): string | null => {
    if (!data) return null;
    if (Array.isArray(data.pinned) && data.pinned[0]?.id) return data.pinned[0].id;
    for (const p of data.projects || []) {
      if (Array.isArray(p.sessions) && p.sessions[0]?.id) return p.sessions[0].id;
    }
    for (const p of data.projects || []) {
      if (Array.isArray(p.sessions) && p.sessions.length) return p.sessions[0].id;
    }
    return data.no_project?.sessions?.[0]?.id || null;
  };

  const handleSessionDeleted = useCallback(async () => {
    try {
      const data = await apiGet("/api/state?projects=80&all_no_project=1");
      setOverview(data);
      setActiveId(firstSessionId(data));
      setView("chat");
    } catch {
      setActiveId(null);
      setView("chat");
    }
  }, []);

  const createSession = async (cwd?: string | null) => {
    setError("");
    const makeBody = () => (cwd === null ? { no_project: true } : cwd ? { cwd } : {});
    try {
      let res;
      try {
        res = await apiPost("/api/sessions", makeBody());
      } catch (e) {
        if (e instanceof ApiClientError && e.body?.code === "needs_trust") {
          const folder = e.body?.project || cwd || "";
          const ok = window.confirm(`是否信任文件夹 ${folder}？信任后会读取其中的 AGENTS.md 和项目技能。`);
          if (!ok) return;
          await apiPost("/api/trust", { cwd: folder, trusted: true });
          res = await apiPost("/api/sessions", makeBody());
        } else {
          throw e;
        }
      }
      if (res?.id) {
        setActiveId(res.id);
        setView("chat");
        await refreshOverview();
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const handleMetaChanged = useCallback(() => {
    void refreshOverview();
  }, [refreshOverview]);

  if (!hasToken) {
    return (
      <div className="token-gate">
        <div className="token-card">
          <div className="brand big">
            <span className="brand-mark">F</span>
            <span className="brand-name">FreeHand</span>
          </div>
          <h1>需要访问令牌</h1>
          <p className="muted">请使用启动服务时打印的地址（带 ?token=…）打开本页面，或在此粘贴令牌。</p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!tokenInput.trim()) return;
              localStorage.setItem("freehand.token", tokenInput.trim());
              window.location.reload();
            }}
          >
            <input
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="粘贴访问令牌"
              autoFocus
            />
            <button className="primary" type="submit">
              进入
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <Sidebar
        overview={overview}
        activeId={activeId}
        onSelect={selectSession}
        onNew={(cwd) => void createSession(cwd)}
        onRefresh={() => void refreshOverview()}
        onOpenSettings={() => setView("settings")}
      />
      <main className="main-area">
        {error ? <div className="error-banner app-error">{error}</div> : null}
        {activeId ? (
          <div className="view-tabs">
            <button className={view === "chat" ? "view-tab active" : "view-tab"} onClick={() => setView("chat")}>
              对话
            </button>
            <button
              className={view === "workbench" ? "view-tab active" : "view-tab"}
              onClick={() => setView("workbench")}
            >
              工作台
            </button>
            <button
              className={view === "settings" ? "view-tab active" : "view-tab"}
              onClick={() => setView("settings")}
            >
              设置
            </button>
          </div>
        ) : null}
        {view === "settings" ? (
          <SettingsPanel
            onClose={() => setView(activeId ? "chat" : "settings")}
            onThemeChange={applyTheme}
            onSettingsChange={() => void refreshOverview()}
          />
        ) : view === "workbench" && activeId ? (
          <WorkbenchPanel sessionId={activeId} onClose={() => setView("chat")} />
        ) : activeId ? (
          <Chat
            sessionId={activeId}
            onSessionMetaChanged={handleMetaChanged}
            onTitleChanged={() => void refreshOverview()}
            onSessionDeleted={() => void handleSessionDeleted()}
          />
        ) : (
          <div className="welcome-main">
            <div className="welcome-card">
              <h1>FreeHand</h1>
              <p>选择左侧对话，或新建一个对话开始。支持 AG-UI 流式对话与 OpenUI 可操作卡片。</p>
              <button className="primary" onClick={() => void createSession(undefined)}>
                开始新对话
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
