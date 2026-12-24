import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { apiGet, apiPost, bootstrapToken, ApiClientError, downloadSessionExport, errorText } from "./api";
import { Sidebar } from "./components/Sidebar";
import { ErrorBanner } from "./components/ui/ErrorBanner";
import { Chat } from "./components/Chat";
import { SettingsPanel } from "./components/Settings";
import { WorkbenchPanel } from "./components/Workbench";
import { BotPanel } from "./components/BotPanel";
import { BotAvatar } from "./components/BotAvatar";
import { RunnersPanel } from "./components/RunnersPanel";
import { SuLogo } from "./components/SuLogo";
import { SuSplash } from "./components/SuSplash";
import { I18nProvider, useI18n } from "./i18n";
import { VoiceModelProvider } from "./voice/VoiceProvider";

type View = "chat" | "settings" | "workbench" | "bot" | "runners";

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
            <SuLogo size={28} />
          </div>
          <button className="ghost small" onClick={() => setLang(lang === "zh" ? "en" : "zh")}>
            {lang === "zh" ? "English" : "简体中文"}
          </button>
        </div>
        <h1>{lang === "zh" ? "需要访问令牌" : "Access token required"}</h1>
        <p className="muted">
          {lang === "zh"
            ? "请使用启动服务时打印的地址（带 ?token=…）打开本页面，或在此粘贴令牌。"
            : "Open this page with the address Su printed (with ?token=…), or paste the token here."}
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
  const [theme, setTheme] = useState<string>("light");
  const [pendingWorkbenchFile, setPendingWorkbenchFile] = useState<{ sessionId: string; path: string } | null>(null);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [isWide, setIsWide] = useState(() => (typeof window !== "undefined" ? window.innerWidth >= 1100 : true));
  const [showDock, setShowDock] = useState(() => (typeof window !== "undefined" ? window.innerWidth > 900 : true));
  const [newBotSignal, setNewBotSignal] = useState(0);
  const [draggingBotId, setDraggingBotId] = useState<string | null>(null);
  const [dragOverBotId, setDragOverBotId] = useState<string | null>(null);
  const [workbenchSplitOpen, setWorkbenchSplitOpen] = useState(false);
  const [workbenchWidth, setWorkbenchWidth] = useState<number>(42);
  const [draggingSplit, setDraggingSplit] = useState(false);
  const [splashRunId, setSplashRunId] = useState(0);
  const splitRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    applyTheme("light");
  }, []);

  useEffect(() => {
    const onResize = () => {
      setIsWide(window.innerWidth >= 1100);
      setShowDock(window.innerWidth > 900);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const startSplitDrag = useCallback((e: ReactPointerEvent) => {
    e.preventDefault();
    setDraggingSplit(true);
    const onMove = (ev: PointerEvent) => {
      const box = splitRef.current?.getBoundingClientRect();
      if (!box || box.width <= 0) return;
      const pct = ((box.right - ev.clientX) / box.width) * 100;
      setWorkbenchWidth(Math.min(58, Math.max(26, pct)));
    };
    const onUp = () => {
      setDraggingSplit(false);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  }, []);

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
      const next = data.values?.web_theme || data.theme || "light";
      setTheme(next);
      applyTheme(next);
    } catch {
      // keep current appearance when settings cannot be read
    }
  }, []);

  useEffect(() => {
    const bots = Array.isArray(overview?.bots) ? overview.bots : [];
    if (bots.length && !bots.some((b: any) => b.id === activeBot)) setActiveBot("default");
    if (!activeId && bots.length) {
      const bot = bots.find((b: any) => b.id === activeBot) || bots.find((b: any) => b.id === "default") || bots[0];
      if (bot?.primary_session_id) setActiveId(bot.primary_session_id);
    }
  }, [overview, activeBot, activeId, setActiveBot, setActiveId]);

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
        if (window.innerWidth >= 1100) {
          setWorkbenchSplitOpen(true);
          setView("chat");
        } else {
          setView("workbench");
        }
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
    if (bot?.primary_session_id) return bot.primary_session_id;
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
      const isCurrentInBot =
        activeId && (bot?.primary_session_id === activeId || sessions.some((s: any) => s.id === activeId));
      setActiveId(isCurrentInBot ? activeId : bot?.primary_session_id || sessions[0]?.id || null);
      setView("chat");
    },
    [activeId, overview, setActiveBot, setActiveId],
  );

  const resetPrimarySession = useCallback(
    async (botId: string) => {
      setError("");
      try {
        const res = await apiPost(`/api/bots/${encodeURIComponent(botId)}/primary-session/reset`, {});
        await refreshOverview();
        if (res?.session_id) {
          setActiveId(res.session_id);
          setView("chat");
        }
      } catch (e) {
        setError(errorText(e));
      }
    },
    [refreshOverview, setActiveId],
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
                : `Trust the files in ${folder}? Su will read its AGENTS.md and project skills.`;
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

  const currentBotObj = useMemo(() => {
    const bots = Array.isArray(overview?.bots) ? overview.bots : [];
    return bots.find((b: any) => b.id === activeBot) || null;
  }, [overview, activeBot]);

  const activeSessionMeta = useMemo(() => {
    if (!activeId || !currentBotObj) return null;
    if (currentBotObj.primary_session_id === activeId) {
      return currentBotObj.primary_session || { id: activeId, role: "primary" };
    }
    const list = Array.isArray(currentBotObj.sessions) ? currentBotObj.sessions : [];
    return list.find((s: any) => s.id === activeId) || null;
  }, [activeId, currentBotObj]);

  if (!hasToken) {
    return (
      <>
        <SuSplash runId={splashRunId} />
        <TokenGate />
      </>
    );
  }

  const toggleWorkbench = () => {
    if (isWide) {
      if (view !== "chat") {
        setView("chat");
        setWorkbenchSplitOpen(true);
      } else {
        setWorkbenchSplitOpen((v) => !v);
      }
    } else {
      setView(view === "workbench" ? "chat" : "workbench");
    }
  };

  const workbenchActive = isWide ? view === "chat" && workbenchSplitOpen : view === "workbench";

  const chatBody = activeId ? (
    <Chat
      sessionId={activeId}
      bot={currentBotObj}
      sessionMeta={activeSessionMeta}
      onOpenPrimary={
        activeSessionMeta?.role === "worker" && (activeSessionMeta.parent_session_id || currentBotObj?.primary_session_id)
          ? () => selectSession(activeSessionMeta.parent_session_id || currentBotObj.primary_session_id)
          : undefined
      }
      onSelectSession={selectSession}
      sidebarCollapsed={sidebarCollapsed}
      onExpandSidebar={() => setSidebarCollapsed(false)}
      workbenchActive={workbenchActive}
      onToggleWorkbench={isWide ? undefined : toggleWorkbench}
      isWide={isWide}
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
          <SuLogo size={36} />
        </div>
        <h1>{t("Give the model a freehand.")}</h1>
        <p>{t("Your model. Your files. Room to get things done.")}</p>
        <button className="primary" onClick={() => void createSession(undefined)}>
          {t("Start a new conversation")}
        </button>
      </div>
    </div>
  );

  const reorderBots = useCallback(
    async (fromId: string, toId: string) => {
      if (!fromId || !toId || fromId === toId) return;
      const list: any[] = Array.isArray(overview?.bots) ? [...overview.bots] : [];
      const fromIdx = list.findIndex((b) => b.id === fromId);
      const toIdx = list.findIndex((b) => b.id === toId);
      if (fromIdx < 0 || toIdx < 0) return;
      const [moved] = list.splice(fromIdx, 1);
      list.splice(toIdx, 0, moved);
      const ids = list.map((b) => String(b.id));
      setOverview((prev: any) => (prev ? { ...prev, bots: list } : prev));
      try {
        await apiPost("/api/bots/reorder", { ids });
      } catch (e) {
        setError(errorText(e));
        void refreshOverview();
      }
    },
    [overview, refreshOverview],
  );

  const botsList: any[] = Array.isArray(overview?.bots) ? overview.bots : [];

  return (
    <div className="spatial-shell">
      <SuSplash runId={splashRunId} />
      <header className="spatial-dock" aria-label={t("Bots")}>
        <div className="spatial-pill-group">
          <SuLogo size={20} anchor="sidebar" />
          {botsList.length ? (
            <>
              <span className="spatial-divider" aria-hidden="true" />
              <div className="spatial-bot-pills">
                {botsList.map((b) => {
                  const isActive = activeBot === b.id;
                  const isDragging = draggingBotId === b.id;
                  const isDragOver = dragOverBotId === b.id && draggingBotId && draggingBotId !== b.id;
                  return (
                    <button
                      key={b.id}
                      type="button"
                      draggable
                      data-bot-id={b.id}
                      className={`bot-row spatial-bot-pill ${isActive ? "active" : ""}${isDragging ? " dragging" : ""}${isDragOver ? " drag-over" : ""}`}
                      onClick={() => selectBot(b.id)}
                      onDragStart={(e) => {
                        setDraggingBotId(b.id);
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", b.id);
                      }}
                      onDragOver={(e) => {
                        if (!draggingBotId || draggingBotId === b.id) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        if (dragOverBotId !== b.id) setDragOverBotId(b.id);
                      }}
                      onDragLeave={() => {
                        if (dragOverBotId === b.id) setDragOverBotId(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        const fromId = draggingBotId || e.dataTransfer.getData("text/plain");
                        setDraggingBotId(null);
                        setDragOverBotId(null);
                        void reorderBots(fromId, b.id);
                      }}
                      onDragEnd={() => {
                        setDraggingBotId(null);
                        setDragOverBotId(null);
                      }}
                      title={b.description || b.name || b.id}
                    >
                      <BotAvatar bot={b} size={22} />
                      <span className="spatial-bot-name">{b.name || b.id}</span>
                      {b.unread ? (
                        <span className="bot-unread spatial-unread-pill" title={t("Unread messages")}>
                          {b.unread}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className="spatial-add-bot"
                title={t("New bot")}
                aria-label={t("New bot")}
                onClick={() => setNewBotSignal((n) => n + 1)}
              >
                ＋
              </button>
            </>
          ) : null}
        </div>
        <div className="topbar-actions">
          <button
            type="button"
            className={`spatial-action-pill ${workbenchActive ? "active" : ""}`}
            onClick={toggleWorkbench}
            title={isWide ? t("Split workbench") : t("Workbench")}
          >
            ◫ {t("Workbench")}
          </button>
          <button
            type="button"
            className={`spatial-action-pill ${view === "runners" ? "active" : ""}`}
            onClick={() => setView(view === "runners" ? "chat" : "runners")}
          >
            ⌘ {t("Nodes")}
          </button>
          <button
            type="button"
            className={`spatial-action-pill ${view === "settings" ? "active" : ""}`}
            onClick={() => setView(view === "settings" ? "chat" : "settings")}
          >
            ⚙ {t("Settings")}
          </button>
        </div>
      </header>
      <div className="app-shell">
        <Sidebar
          overview={overview}
          activeId={activeId}
          activeBot={activeBot}
          showBrand={!showDock}
          showBotsList={!showDock}
          newBotSignal={newBotSignal}
          collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
        onSelect={selectSession}
        onSelectBot={selectBot}
        onResetPrimary={resetPrimarySession}
        onNew={(cwd) => void createSession(cwd)}
        onRefresh={() => void refreshOverview()}
        onOpenSettings={() => setView("settings")}
        onOpenRunners={() => setView("runners")}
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
            await downloadSessionExport(id, format);
          } catch (e) {
            setError(errorText(e));
          }
        }}
        onLanguage={(next) => setLang(next)}
      />
      <main className="main-area">
        {error ? (
          <ErrorBanner className="app-error" onDismiss={() => setError("")}>
            {error}
          </ErrorBanner>
        ) : null}
        {view !== "chat" || (!activeId && sidebarCollapsed) ? (
          <header className="topbar">
            <div className="topbar-left">
              {sidebarCollapsed ? (
                <button
                  className="topbar-btn"
                  title={t("Expand sidebar")}
                  aria-label={t("Expand sidebar")}
                  onClick={() => setSidebarCollapsed(false)}
                >
                  ⟩
                </button>
              ) : null}
              {view !== "chat" ? (
                <>
                  <button className="topbar-btn" onClick={() => setView("chat")}>
                    ← {t("Chat")}
                  </button>
                  <span className="topbar-title">
                    {view === "settings"
                      ? t("Settings")
                      : view === "runners"
                        ? t("Nodes")
                        : view === "workbench"
                          ? t("Workbench")
                          : botView?.botId || t("Bots")}
                  </span>
                </>
              ) : null}
            </div>
          </header>
        ) : null}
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
        ) : view === "runners" ? (
          <RunnersPanel onClose={() => setView("chat")} />
        ) : view === "settings" ? (
          <SettingsPanel
            onClose={() => setView("chat")}
            onThemeChange={handleThemeChange}
            onLanguageChange={setLang}
            lang={lang}
            settingsValues={settingsValues}
            onSettingsChange={() => {
              void refreshOverview();
              void refreshSettings();
            }}
            onReplaySplash={() => setSplashRunId((n) => n + 1)}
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
        ) : isWide && workbenchSplitOpen ? (
          <div
            ref={splitRef}
            className="workspace-split"
            style={{ "--workbench-width": `${workbenchWidth}%` } as CSSProperties}
          >
            <div className="workspace-chat-pane">{chatBody}</div>
            <div
              className={`split-resizer ${draggingSplit ? "dragging" : ""}`}
              onPointerDown={startSplitDrag}
              role="separator"
              aria-orientation="vertical"
            />
            <div className="workbench-pane">
              <WorkbenchPanel
                sessionId={activeId}
                onClose={() => setWorkbenchSplitOpen(false)}
                onSessionCreated={(id) => {
                  setActiveId(id);
                  void refreshOverview();
                }}
                pendingFile={pendingWorkbenchFile}
                onPendingFileHandled={() => setPendingWorkbenchFile(null)}
              />
            </div>
          </div>
        ) : (
          chatBody
        )}
      </main>
      </div>
    </div>
  );
}

export default function App() {
  return (
    <I18nProvider>
      <VoiceModelProvider>
        <AppInner />
      </VoiceModelProvider>
    </I18nProvider>
  );
}
