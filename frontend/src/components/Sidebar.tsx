import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost, errorText } from "../api";
import { useI18n } from "../i18n";
import { Modal } from "./Modal";
import { BotAvatar } from "./BotAvatar";
import { SuLogo } from "./SuLogo";

interface Props {
  overview: any;
  activeId: string | null;
  activeBot: string;
  showBrand?: boolean;
  showBotsList?: boolean;
  newBotSignal?: number;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onSelect: (id: string) => void;
  onSelectBot: (id: string) => void;
  onResetPrimary?: (botId: string) => Promise<void>;
  onNew: (cwd?: string | null) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
  onOpenRunners?: () => void;
  onOpenBot: (botId: string, tab: string) => void;
  onBotCreated: (id: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onFlag: (id: string, name: "pinned" | "archived", on: boolean) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onExport: (id: string, format: "html" | "md") => Promise<void>;
  onLanguage: (lang: "en" | "zh") => void;
}

export function Sidebar({
  overview,
  activeId,
  activeBot,
  showBrand = true,
  showBotsList = true,
  newBotSignal = 0,
  collapsed = false,
  onToggleCollapse,
  onSelect,
  onSelectBot,
  onResetPrimary,
  onNew,
  onRefresh,
  onOpenSettings,
  onOpenRunners,
  onOpenBot,
  onBotCreated,
  onRename,
  onFlag,
  onDelete,
  onExport,
  onLanguage,
}: Props) {
  const { t, lang } = useI18n();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<any[]>([]);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [archived, setArchived] = useState<any[]>([]);
  const [archivedFor, setArchivedFor] = useState("");
  const [newBotOpen, setNewBotOpen] = useState(false);
  const [botForm, setBotForm] = useState({
    id: "",
    name: "",
    description: "",
    model: "",
    workspace: "",
    soul: "",
  });
  const [botError, setBotError] = useState("");
  const [creatingBot, setCreatingBot] = useState(false);

  useEffect(() => {
    if (newBotSignal > 0) {
      setBotError("");
      setNewBotOpen(true);
    }
  }, [newBotSignal]);

  useEffect(() => {
    if (!query.trim()) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      apiGet(`/api/search?q=${encodeURIComponent(query.trim())}`)
        .then((d) => setHits(Array.isArray(d.hits) ? d.hits : []))
        .catch(() => setHits([]));
    }, 200);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    const close = () => setMenuFor(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, []);

  const loadArchived = useCallback(async () => {
    const projects = Array.isArray(overview?.projects) ? overview.projects : [];
    const requests: Promise<any>[] = [
      apiGet("/api/archived?no_project=1").catch(() => ({ hits: [] })),
      ...projects
        .filter((p: any) => p.path)
        .map((p: any) => apiGet(`/api/archived?path=${encodeURIComponent(p.path)}`).catch(() => ({ hits: [] }))),
    ];
    const results = await Promise.all(requests);
    const seen = new Set<string>();
    const rows: any[] = [];
    for (const res of results) {
      for (const h of res.hits || []) {
        if (!seen.has(h.id)) {
          seen.add(h.id);
          rows.push(h);
        }
      }
    }
    setArchived(rows);
    setArchivedFor("all");
  }, [overview]);

  useEffect(() => {
    if (showArchived) void loadArchived();
  }, [showArchived, loadArchived]);

  const bots: any[] = Array.isArray(overview?.bots) ? overview.bots : [];
  const active = bots.find((b) => b.id === activeBot) || bots.find((b) => b.id === "default") || bots[0];
  const primarySession: any = active?.primary_session || null;
  const botSessions: any[] = Array.isArray(active?.sessions) ? active.sessions : [];
  const workers = botSessions.filter((s) => s.role === "worker");
  const normalSessions = botSessions.filter((s) => s.role !== "worker");
  const pinned = normalSessions.filter((s) => s.pinned);
  const rest = normalSessions.filter((s) => !s.pinned);
  const visibleHits = query.trim() ? hits.filter((h) => !active || !h.bot || h.bot === active.id) : [];
  const visibleArchived = archived.filter((h) => !active || !h.bot || h.bot === active.id);

  const stop = (e: React.MouseEvent) => {
    e.stopPropagation();
  };

  const submitBot = async (e: React.FormEvent) => {
    e.preventDefault();
    setBotError("");
    setCreatingBot(true);
    try {
      const body: Record<string, string> = { id: botForm.id.trim() };
      for (const key of ["name", "description", "model", "workspace", "soul"] as const) {
        if (botForm[key].trim()) body[key] = botForm[key];
      }
      const res = await apiPost("/api/bots", body);
      const id = res?.bot?.id || botForm.id.trim();
      setNewBotOpen(false);
      setBotForm({ id: "", name: "", description: "", model: "", workspace: "", soul: "" });
      onBotCreated(id);
    } catch (err) {
      setBotError(errorText(err));
    } finally {
      setCreatingBot(false);
    }
  };

  const rowMenu = (s: any) => (
    <div className="row-menu-wrap" onClick={stop}>
      <button
        className="row-more"
        title={t("Actions")}
        aria-label={t("Actions")}
        onClick={(e) => {
          stop(e);
          setMenuFor(menuFor === s.id ? null : s.id);
        }}
      >
        ⋯
      </button>
      {menuFor === s.id ? (
        <div className="row-menu" onClick={stop}>
          <button
            onClick={() => {
              setMenuFor(null);
              setRenaming({ id: s.id, title: s.title || "" });
            }}
          >
            {t("Rename")}
          </button>
          <button
            onClick={() => {
              setMenuFor(null);
              void onFlag(s.id, "pinned", !s.pinned);
            }}
          >
            {s.pinned ? t("Unpin") : t("Pin")}
          </button>
          <button
            onClick={() => {
              setMenuFor(null);
              void onFlag(s.id, "archived", !s.archived);
            }}
          >
            {s.archived ? t("Unarchive") : t("Archive")}
          </button>
          <button
            onClick={() => {
              setMenuFor(null);
              void onExport(s.id, "html");
            }}
          >
            {t("Export HTML")}
          </button>
          <button
            onClick={() => {
              setMenuFor(null);
              void onExport(s.id, "md");
            }}
          >
            {t("Export Markdown")}
          </button>
          <button
            className="danger-text"
            onClick={() => {
              setMenuFor(null);
              if (window.confirm(t("Delete this conversation?"))) void onDelete(s.id);
            }}
          >
            {t("Delete")}
          </button>
        </div>
      ) : null}
    </div>
  );

  const renderSession = (s: any, showProject = false) => {
    const ren = renaming;
    if (ren && ren.id === s.id) {
      return (
        <form
          key={`rename-${s.id}`}
          className="rename-form"
          onSubmit={(e) => {
            e.preventDefault();
            const title = ren.title.trim();
            setRenaming(null);
            if (title) void onRename(s.id, title);
          }}
        >
          <input
            value={ren.title}
            onChange={(e) => setRenaming({ id: s.id, title: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape") setRenaming(null);
            }}
            autoFocus
          />
        </form>
      );
    }
    return (
      <div key={s.id} className={`session-row-wrap ${activeId === s.id ? "active" : ""}`}>
        <button
          className={`session-row ${activeId === s.id ? "active" : ""}`}
          onClick={() => {
            onSelect(s.id);
            setMobileOpen(false);
          }}
          title={s.title || t("New conversation")}
        >
          <span className="session-title-text">{s.title || t("New conversation")}</span>
          {s.busy ? <span className="busy-dot" title={t("Running")} /> : null}
          {s.archived ? <span className="mini-tag">{t("Archived")}</span> : null}
          {showProject && s.project ? <span className="session-project">{s.project}</span> : null}
        </button>
        {rowMenu(s)}
      </div>
    );
  };

  const body = (
    <div className="sidebar-inner spatial-sidebar-inner">
      <div className="brand spatial-island-head">
        {showBrand ? (
          <SuLogo size={22} anchor="sidebar-mobile" />
        ) : (
          <span className="spatial-island-title">{lang === "zh" ? "当前工作空间" : "Workspace"}</span>
        )}
        <span style={{ flex: 1 }} />
        {active ? (
          <div className="spatial-head-icons bot-nav" data-active-bot={active.id}>
            <button
              type="button"
              className="spatial-icon-btn"
              title={t("Schedules")}
              aria-label={t("Schedules")}
              onClick={() => onOpenBot(active.id, "schedules")}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="8" cy="8" r="6" />
                <path d="M8 4.8V8l2.2 1.4" />
              </svg>
            </button>
            <button
              type="button"
              className="spatial-icon-btn"
              title={active.unread ? `${t("Inbox")} (${active.unread})` : t("Inbox")}
              aria-label={t("Inbox")}
              onClick={() => onOpenBot(active.id, "inbox")}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.2 8.8 3.6 3.8A1 1 0 0 1 4.6 3h6.8a1 1 0 0 1 1 .8l1.4 5v3.2a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V8.8Z" />
                <path d="M2.2 8.8h3.3l1.1 1.7h2.8l1.1-1.7h3.3" />
              </svg>
              {active.unread ? <span className="spatial-icon-dot" /> : null}
            </button>
            <button
              type="button"
              className="spatial-icon-btn"
              title={t("Bot settings")}
              aria-label={t("Bot settings")}
              onClick={() => onOpenBot(active.id, "general")}
            >
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" />
                <circle cx="5.5" cy="4.5" r="1.4" fill="var(--bg-sidebar)" />
                <circle cx="10.5" cy="8" r="1.4" fill="var(--bg-sidebar)" />
                <circle cx="6.5" cy="11.5" r="1.4" fill="var(--bg-sidebar)" />
              </svg>
            </button>
          </div>
        ) : null}
        {active && onToggleCollapse ? <span className="spatial-head-sep" aria-hidden="true" /> : null}
        {onToggleCollapse ? (
          <button
            type="button"
            className="spatial-icon-btn"
            title={t("Collapse sidebar")}
            aria-label={t("Collapse sidebar")}
            onClick={onToggleCollapse}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M10 3.5 5.5 8l4.5 4.5" />
            </svg>
          </button>
        ) : null}
      </div>
      <div className="sidebar-scroll">
        {showBotsList ? (
          <div className="sidebar-section bots-section">
            <div className="section-head">
              <span>{t("Bots")}</span>
              <button
                className="mini-add"
                title={t("New bot")}
                aria-label={t("New bot")}
                onClick={() => {
                  setBotError("");
                  setNewBotOpen(true);
                }}
              >
                ＋
              </button>
            </div>
            {bots.map((b) => (
              <button
                key={b.id}
                className={`bot-row ${active?.id === b.id ? "active" : ""}`}
                data-bot-id={b.id}
                onClick={() => {
                  onSelectBot(b.id);
                  setMobileOpen(false);
                }}
                title={b.description || b.id}
              >
                <BotAvatar bot={b} />
                <span className="bot-row-name">{b.name || b.id}</span>
                <span className="bot-row-id">{b.id}</span>
                {b.unread ? (
                  <span className="bot-unread" title={t("Unread messages")}>
                    {b.unread}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : null}
        {query.trim() ? (
          <div className="sidebar-section">
            <div className="section-head">
              {t("Search sessions")} “{query.trim()}”
            </div>
            {visibleHits.length === 0 ? <div className="muted small">{t("No matching conversations")}</div> : null}
            {visibleHits.map((h) => (
              <div key={h.id}>
                {renderSession(h, true)}
                {h.line ? <div className="hit-line">{h.line}</div> : null}
              </div>
            ))}
          </div>
        ) : (
          <>
            {active && primarySession ? (
              <div className="spatial-primary-wrap">
                <button
                  className={`spatial-primary-card primary-session-card ${activeId === primarySession.id ? "active" : ""}`}
                  onClick={() => {
                    onSelect(primarySession.id);
                    setMobileOpen(false);
                  }}
                >
                  <div className="spatial-primary-top">
                    <span className="session-title-text">
                      {primarySession.title || `${active.name || active.id} · ${t("Primary session")}`}
                    </span>
                    {primarySession.busy ? <span className="busy-dot" title={t("Running")} /> : null}
                    {onResetPrimary ? (
                      <span
                        role="button"
                        tabIndex={0}
                        className="spatial-reset-icon"
                        title={t("Reset primary session")}
                        aria-label={t("Reset primary session")}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (window.confirm(t("Archive the current primary session and start a fresh one?"))) {
                            void onResetPrimary(active.id);
                          }
                        }}
                      >
                        ↺
                      </span>
                    ) : null}
                  </div>
                  <div className="spatial-primary-desc">
                    {active.description || active.name || active.id}
                  </div>
                </button>
              </div>
            ) : null}
            {workers.length ? (
              <div className="sidebar-section spatial-workers-section">
                <div className="spatial-section-label">{lang === "zh" ? "子任务" : "Subtasks"}</div>
                <div className="spatial-worker-cards">
                  {workers.map((w) => {
                    const status = w.busy ? "running" : w.dispatch_status || "done";
                    const statusLabel =
                      status === "running"
                        ? lang === "zh" ? "运行中" : "Running"
                        : status === "error"
                          ? lang === "zh" ? "失败" : "Failed"
                          : lang === "zh" ? "已完成" : "Done";
                    return (
                      <div
                        key={w.id}
                        className={`spatial-worker-card worker-row ${activeId === w.id ? "active" : ""}`}
                        title={w.dispatch_task || w.title}
                      >
                        <button
                          className="spatial-worker-main"
                          onClick={() => {
                            onSelect(w.id);
                            setMobileOpen(false);
                          }}
                        >
                          <div className="spatial-worker-top">
                            <span className={`worker-status-dot status-${status}`} />
                            <span className="session-title-text">{w.title || t("Worker session")}</span>
                          </div>
                          <div className="spatial-worker-meta mono">{statusLabel}</div>
                        </button>
                        {rowMenu(w)}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}
            {pinned.length ? (
              <div className="sidebar-section">
                <div className="spatial-section-label">{t("Pinned")}</div>
                {pinned.map((s) => renderSession(s, false))}
              </div>
            ) : null}
            <div className="sidebar-section">
              <div className="section-head">
                <span className="spatial-section-label" style={{ padding: 0 }}>
                  {t("Conversations")}
                  {rest.length ? <span className="count">{rest.length}</span> : null}
                </span>
                <button className="mini-add" title={t("New conversation")} onClick={() => onNew()}>
                  ＋
                </button>
              </div>
              {rest.length === 0 ? <div className="muted small" style={{ padding: "2px 4px" }}>{t("No conversations yet")}</div> : null}
              {rest.map((s) => renderSession(s, false))}
            </div>
          </>
        )}
        <div className="sidebar-section">
          <div className="section-head">
            <button className="link-btn spatial-section-label" style={{ padding: 0 }} onClick={() => setShowArchived((v) => !v)}>
              {t("Archived")}
            </button>
            {showArchived ? (
              <button className="mini-add" title={t("Refresh")} onClick={() => void loadArchived()}>
                ↻
              </button>
            ) : null}
          </div>
          {showArchived ? (
            archivedFor === "all" && visibleArchived.length === 0 ? (
              <div className="muted small">{t("No archived conversations")}</div>
            ) : (
              visibleArchived.map((s) => renderSession(s, true))
            )
          ) : null}
        </div>
      </div>
      <div className="spatial-search-foot">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("Search sessions…")}
          aria-label={t("Search sessions")}
        />
      </div>
      {showBotsList ? (
        <div className="sidebar-footer">
          {onOpenRunners ? (
            <button
              className="ghost full"
              onClick={() => {
                onOpenRunners();
                setMobileOpen(false);
              }}
            >
              🖥 {t("Nodes")}
            </button>
          ) : null}
          <button className="ghost full" onClick={onOpenSettings}>
            ⚙ {t("Settings")}
          </button>
          <div className="version-tag">v{overview?.version || "—"} · Web</div>
        </div>
      ) : null}
    </div>
  );

  return (
    <>
      <button className="mobile-menu-btn" onClick={() => setMobileOpen((v) => !v)} aria-label="Menu">
        ☰
      </button>
      <aside className={`sidebar ${mobileOpen ? "mobile-open" : ""} ${collapsed ? "collapsed" : ""}`}>{body}</aside>
      {mobileOpen ? <div className="sidebar-backdrop" onClick={() => setMobileOpen(false)} /> : null}
      {newBotOpen ? (
        <Modal title={t("New bot")} onClose={() => setNewBotOpen(false)}>
          <form className="bot-create-form" onSubmit={submitBot}>
            <label>
              {t("Bot id")}
              <input
                name="id"
                value={botForm.id}
                onChange={(e) => setBotForm({ ...botForm, id: e.target.value })}
                placeholder="helper"
                required
              />
            </label>
            <label>
              {t("Display name")}
              <input
                name="name"
                value={botForm.name}
                onChange={(e) => setBotForm({ ...botForm, name: e.target.value })}
                placeholder={t("Optional")}
              />
            </label>
            <label>
              {t("Description")}
              <input
                name="description"
                value={botForm.description}
                onChange={(e) => setBotForm({ ...botForm, description: e.target.value })}
              />
            </label>
            <label>
              {t("Model (optional)")}
              <input
                name="model"
                value={botForm.model}
                onChange={(e) => setBotForm({ ...botForm, model: e.target.value })}
                placeholder={t("Inherit default")}
              />
            </label>
            <label>
              {t("Workspace")}
              <input
                name="workspace"
                value={botForm.workspace}
                onChange={(e) => setBotForm({ ...botForm, workspace: e.target.value })}
                placeholder={t("Default bot workspace")}
              />
            </label>
            <label>
              {t("Initial SOUL")}
              <textarea
                name="soul"
                rows={8}
                value={botForm.soul}
                onChange={(e) => setBotForm({ ...botForm, soul: e.target.value })}
              />
            </label>
            {botError ? (
              <div className="bot-form-error" role="alert">
                {botError}
              </div>
            ) : null}
            <div className="modal-actions">
              <button className="ghost" type="button" onClick={() => setNewBotOpen(false)}>
                {t("Cancel")}
              </button>
              <button className="primary" type="submit" disabled={creatingBot}>
                {t("Create bot")}
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
    </>
  );
}
