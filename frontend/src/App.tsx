import { useCallback, useEffect, useRef, useState } from "react";
import { apiGet, apiPost, bootstrapToken, ApiClientError, errorText } from "./api";
import { Sidebar } from "./components/Sidebar";
import { Chat } from "./components/Chat";
import { SettingsPanel } from "./components/Settings";
import { WorkbenchPanel } from "./components/Workbench";
import { BotPanel } from "./components/BotPanel";
import { I18nProvider, useI18n } from "./i18n";

type View = "chat" | "settings" | "workbench" | "bot";

function resolveTheme(theme: string): "dark" | "light" {
  if (theme === "light") return "light";
  if (theme === "dark") return "dark";
  return window.matchMedia && window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyTheme(theme: string) {
  const resolved = resolveTheme(theme);
  document.documentElement.setAttribute("data-theme", resolved);
  document.documentElement.setAttribute("data-openui-theme", resolved);
  document.documentElement.classList.toggle("dark", resolved === "dark");
}

function TokenGate() {
  const { t, lang, setLang } = useI18n();
  const [tokenInput, setTokenInput] = useState("");
  return (
    <div className="token-gate">
      <div className="token-card">
        <div className="token-row">
          <div className="brand big">
            <span className="brand-mark">F</span>
            <span className="brand-name">FreeHand</span>
          </div>
          <button className="ghost small" onClick={() => setLang(lang === "zh" ? "en" : "zh")}>
            {lang === "zh" ? "English" : "简体中文"}
          </button>
        </div>
        <h1>{lang === "zh" ? "需要访问令牌" : "Access token required"}</h1>
        <p className="muted">
          {lang === "zh"
            ? "请使用启动服务时打印的地址（带 ?token=…）打开本页面，或在此粘贴令牌。"
            : "Open this page with the address freehand printed (with ?token=…), or paste the token here."}
        </p>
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
            placeholder={lang === "zh" ? "粘贴访问令牌" : "Paste access token"}
            autoFocus
          />
          <button className="primary" type="submit">
            {t("Sign in")}
          </button>
        </form>
      </div>
    </div>
  );
}

function AppInner() {
  const { t, lang, setLang } = useI18n();
  const [hasToken] = useState(() => Boolean(bootstrapToken()));
  const [overview, setOverview] = useState<any>(null);
  const [activeId, setActiveIdState] = useState<string | null>(
    () => {
      const hash = window.location.hash.slice(1);
      return hash || localStorage.getItem("freehand.session") || localStorage.getItem("freehand.lastSession") || null;
    },
  );
  const [view, setView] = useState<View>(() => (window.location.hash === "#settings" ? "settings" : "chat"));
  const [activeBot, setActiveBotState] = useState<string>(
    () => localStorage.getItem("freehand.bot") || "default",
  );
  const [botView, setBotView] = useState<{ botId: string; tab: string } | null>(null);
  const [error, setError] = useState("");
  const [settingsValues, setSettingsValues] = useState<any>({});
  const [theme, setTheme] = useState<string>("dark");
  const [pendingWorkbenchFile, setPendingWorkbenchFile] = useState<{ sessionId: string; path: string } | null>(null);

  const setActiveBot = useCallback((id: string) => {
    setActiveBotState(id);
    localStorage.setItem("freehand.bot", id);
  }, []);

  const setActiveId = useCallback((id: string | null) => {
    setActiveIdState(id);
    if (id) {
      localStorage.setItem("freehand.session", id);
      localStorage.setItem("freehand.lastSession", id);
      window.history.replaceState(null, "", `#${id}`);
    } else {
      localStorage.removeItem("freehand.session");
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
  }, []);

  const refreshOverview = useCallback(async () => {
    try {
      const data = await apiGet("/api/state?projects=100&all_no_project=1");
      setOverview(data);
      setError("");
    } catch (e) {
      if (e instanceof ApiClientError && (e.status === 403 || e.status === 401)) {
        localStorage.removeItem("freehand.token");
        window.location.reload();
      } else {
        setError(errorText(e));
      }
    }
  }, []);

  const refreshSettings = useCallback(async () => {
    try {
      const data = await apiGet("/api/settings");
      setSettingsValues(data.values || {});
      const next = data.values?.web_theme || data.theme || "dark";
      setTheme(next);
      applyTheme(next);
    } catch {
      // keep current appearance when settings cannot be read
    }
  }, []);

  useEffect(() => {
    const bots = Array.isArray(overview?.bots) ? overview.bots : [];
    if (bots.length && !bots.some((b: any) => b.id === activeBot)) setActiveBot("default");
  }, [overview, activeBot, setActiveBot]);

  useEffect(() => {
    if (!hasToken) return;
    void refreshOverview();
    void refreshSettings();
    const timer = setInterval(() => {
      if (!document.hidden) void refreshOverview();
    }, 8000);
    return () => clearInterval(timer);
  }, [hasToken, refreshOverview, refreshSettings]);

  useEffect(() => {
    const onOpenFile = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail?.path) {
        setPendingWorkbenchFile({ sessionId: detail.sessionId || activeId || "", path: detail.path });
        setView("workbench");
      }
    };
    const onNewChat = () => {
      const projects = Array.isArray(overview?.projects) ? overview.projects : [];
      const cwd = projects.find((p: any) => p.path && !p.missing)?.path || undefined;
      void createSessionRef.current(cwd);
    };
    window.addEventListener("freehand-open-file", onOpenFile);
    window.addEventListener("freehand-new-chat", onNewChat);
    return () => {
      window.removeEventListener("freehand-open-file", onOpenFile);
      window.removeEventListener("freehand-new-chat", onNewChat);
    };
  }, [activeId, overview]);

  useEffect(() => {
    if (theme !== "system") return;
    const mq = window.matchMedia?.("(prefers-color-scheme: light)");
    if (!mq) return;
    const onChange = () => applyTheme("system");
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, [theme]);

  useEffect(() => {
    const onHash = () => {
      const id = window.location.hash.slice(1);
      if (id && id !== "settings" && id !== activeId) {
        setActiveId(id);
        setView("chat");
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [activeId, setActiveId]);

  const selectSession = (id: string) => {
    setActiveId(id);
    setView("chat");
  };

  const firstSessionId = (data: any, botId: string): string | null => {
    if (!data) return null;
    const bot = Array.isArray(data.bots) ? data.bots.find((b: any) => b.id === botId) : null;
    if (bot && Array.isArray(bot.sessions) && bot.sessions.length) return bot.sessions[0].id;
    if (Array.isArray(data.pinned) && data.pinned[0]?.id) return data.pinned[0].id;
    for (const p of data.projects || []) {
      if (Array.isArray(p.sessions) && p.sessions.length) return p.sessions[0].id;
    }
    return data.no_project?.sessions?.[0]?.id || null;
  };

  const selectBot = useCallback(
    (id: string) => {
      setActiveBot(id);
      const bot = Array.isArray(overview?.bots) ? overview.bots.find((b: any) => b.id === id) : null;
      const sessions = Array.isArray(bot?.sessions) ? bot.sessions : [];
      const current = sessions.find((s: any) => s.id === activeId);
      setActiveId(current ? activeId : sessions[0]?.id || null);
      setView("chat");
    },
    [activeBot, activeId, overview, setActiveBot, setActiveId],
  );

  const openBot = useCallback(
    (botId: string, tab: string) => {
      setActiveBot(botId);
      setBotView({ botId, tab });
      setView("bot");
    },
    [setActiveBot],
  );

  const handleBotCreated = useCallback(
    async (id: string) => {
      setActiveBot(id);
      await refreshOverview();
      setView("chat");
    },
    [refreshOverview, setActiveBot],
  );

  const handleSessionDeleted = useCallback(async () => {
    try {
      const data = await apiGet("/api/state?projects=100&all_no_project=1");
      setOverview(data);
      setActiveId(firstSessionId(data, activeBot));
      setView("chat");
    } catch {
      setActiveId(null);
      setView("chat");
    }
  }, [activeBot, setActiveId]);

  const createSession = useCallback(
    async (cwd?: string | null, worktree?: any) => {
      setError("");
      const makeBody = () => {
        if (worktree) return { cwd, worktree, bot: activeBot };
        if (cwd === null) return { no_project: true, bot: activeBot };
        if (cwd) return { cwd, bot: activeBot };
        return { bot: activeBot };
      };
      try {
        let res;
        try {
          res = await apiPost("/api/sessions", makeBody());
        } catch (e) {
          if (e instanceof ApiClientError && e.body?.code === "needs_trust") {
            const folder = e.body?.project || e.body?.cwd || cwd || "";
            const message =
              lang === "zh"
                ? `是否信任文件夹 ${folder}？信任后会读取其中的 AGENTS.md 和项目技能。`
                : `Trust the files in ${folder}? FreeHand will read its AGENTS.md and project skills.`;
            if (!window.confirm(message)) return;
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
    },
    [activeBot, lang, refreshOverview, setActiveId],
  );

  const createSessionRef = useRef(createSession);
  useEffect(() => {
    createSessionRef.current = createSession;
  }, [createSession]);

  const handleThemeChange = useCallback((next: string) => {
    setTheme(next);
    applyTheme(next);
  }, []);

  if (!hasToken) return <TokenGate />;

  return (
    <div className="app-shell">
      <Sidebar
        overview={overview}
        activeId={activeId}
        activeBot={activeBot}
        onSelect={selectSession}
        onSelectBot={selectBot}
        onNew={(cwd) => void createSession(cwd)}
        onRefresh={() => void refreshOverview()}
        onOpenSettings={() => setView("settings")}
        onOpenBot={openBot}
        onBotCreated={(id) => void handleBotCreated(id)}
        onRename={async (id, title) => {
          try {
            await apiPost(`/api/sessions/${encodeURIComponent(id)}/title`, { title });
            await refreshOverview();
          } catch (e) {
            setError(errorText(e));
          }
        }}
        onFlag={async (id, name, on) => {
          try {
            await apiPost(`/api/sessions/${encodeURIComponent(id)}/flag`, { name, on });
            await refreshOverview();
          } catch (e) {
            setError(errorText(e));
          }
        }}
        onDelete={async (id) => {
          try {
            await apiPost(`/api/sessions/${encodeURIComponent(id)}/delete`, {});
            if (id === activeId) await handleSessionDeleted();
            else await refreshOverview();
          } catch (e) {
            setError(errorText(e));
          }
        }}
        onExport={async (id, format) => {
          try {
            const blob = await (await fetch(`/api/sessions/${encodeURIComponent(id)}/export?format=${format}`, {
              headers: { Authorization: `Bearer ${localStorage.getItem("freehand.token") || ""}` },
            })).blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `freehand-${id}.${format}`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          } catch (e) {
            setError(errorText(e));
          }
        }}
        onLanguage={(next) => setLang(next)}
      />
      <main className="main-area">
        {error ? (
          <div className="error-banner app-error">
            {error}
            <button className="mini-btn" onClick={() => setError("")}>
              ✕
            </button>
          </div>
        ) : null}
        <div className="view-tabs">
          <button className={view === "chat" ? "view-tab active" : "view-tab"} onClick={() => setView("chat")}>
            {t("Chat")}
          </button>
          <button
            className={view === "workbench" ? "view-tab active" : "view-tab"}
            onClick={() => setView("workbench")}
          >
            {t("Workbench")}
          </button>
          <button
            className={view === "settings" ? "view-tab active" : "view-tab"}
            onClick={() => setView("settings")}
          >
            {t("Settings")}
          </button>
        </div>
        {view === "bot" && botView ? (
          <BotPanel
            botId={botView.botId}
            initialTab={botView.tab}
            onClose={() => setView("chat")}
            onChanged={() => void refreshOverview()}
            onDeleted={(id) => {
              void refreshOverview();
              if (id === activeBot) selectBot("default");
              setView("chat");
            }}
          />
        ) : view === "settings" ? (
          <SettingsPanel
            onClose={() => setView(activeId ? "chat" : "chat")}
            onThemeChange={handleThemeChange}
            onLanguageChange={setLang}
            lang={lang}
            settingsValues={settingsValues}
            onSettingsChange={() => {
              void refreshOverview();
              void refreshSettings();
            }}
          />
        ) : view === "workbench" ? (
          <WorkbenchPanel
            sessionId={activeId}
            onClose={() => setView("chat")}
            onSessionCreated={(id) => {
              setActiveId(id);
              void refreshOverview();
            }}
            pendingFile={pendingWorkbenchFile}
            onPendingFileHandled={() => setPendingWorkbenchFile(null)}
          />
        ) : activeId ? (
          <Chat
            sessionId={activeId}
            onSessionMetaChanged={() => void refreshOverview()}
            onBotsChanged={() => void refreshOverview()}
            onTitleChanged={() => void refreshOverview()}
            onSessionDeleted={() => void handleSessionDeleted()}
            onOpenSettings={() => setView("settings")}
            settingsValues={settingsValues}
          />
        ) : (
          <div className="welcome-main">
            <div className="welcome-card">
              <div className="brand big">
                <span className="brand-mark">F</span>
                <span className="brand-name">FreeHand</span>
              </div>
              <h1>{t("Give the model a freehand.")}</h1>
              <p>{t("Your model. Your files. Room to get things done.")}</p>
              <button className="primary" onClick={() => void createSession(undefined)}>
                {t("Start a new conversation")}
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <I18nProvider>
      <AppInner />
    </I18nProvider>
  );
}
