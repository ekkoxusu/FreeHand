import { useCallback, useEffect, useState } from "react";
import { apiGet } from "../api";
import { useI18n } from "../i18n";

interface Props {
  overview: any;
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: (cwd?: string | null) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
  onAddProject: (path?: string) => void;
  onHideProject: (path: string) => void;
  onRename: (id: string, title: string) => Promise<void>;
  onFlag: (id: string, name: "pinned" | "archived", on: boolean) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onExport: (id: string, format: "html" | "md") => Promise<void>;
  onLanguage: (lang: "en" | "zh") => void;
}

export function Sidebar({
  overview,
  activeId,
  onSelect,
  onNew,
  onRefresh,
  onOpenSettings,
  onAddProject,
  onHideProject,
  onRename,
  onFlag,
  onDelete,
  onExport,
  onLanguage,
}: Props) {
  const { t, lang } = useI18n();
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<any[]>([]);
  const [foundProjects, setFoundProjects] = useState<any[]>([]);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<{ id: string; title: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [archived, setArchived] = useState<any[]>([]);
  const [archivedFor, setArchivedFor] = useState("");

  useEffect(() => {
    if (!query.trim()) {
      setHits([]);
      setFoundProjects([]);
      return;
    }
    const timer = setTimeout(() => {
      apiGet(`/api/search?q=${encodeURIComponent(query.trim())}`)
        .then((d) => {
          setHits(Array.isArray(d.hits) ? d.hits : []);
          setFoundProjects(Array.isArray(d.projects) ? d.projects : []);
        })
        .catch(() => {
          setHits([]);
          setFoundProjects([]);
        });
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

  const projects: any[] = Array.isArray(overview?.projects) ? overview.projects : [];
  const pinned: any[] = Array.isArray(overview?.pinned) ? overview.pinned : [];
  const noProject = overview?.no_project || { sessions: [], count: 0 };
  const firstProject = projects.find((p) => p.path && !p.missing)?.path || undefined;

  const stop = (e: React.MouseEvent) => {
    e.stopPropagation();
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
    <div className="sidebar-inner">
      <div className="brand">
        <span className="brand-mark">F</span>
        <span className="brand-name">FreeHand</span>
        <button
          className="icon-btn small-text"
          title={t("Language")}
          onClick={() => onLanguage(lang === "zh" ? "en" : "zh")}
        >
          {lang === "zh" ? "EN" : "中"}
        </button>
        <button className="icon-btn" title={t("Refresh")} onClick={onRefresh}>
          ↻
        </button>
      </div>
      <button
        className="new-chat-btn"
        onClick={() => {
          onNew(firstProject ?? undefined);
          setMobileOpen(false);
        }}
      >
        ＋ {t("New conversation")}
      </button>
      <div className="search-box">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("Search sessions…")}
          aria-label={t("Search sessions")}
        />
      </div>
      <div className="sidebar-scroll">
        {query.trim() ? (
          <>
            <div className="sidebar-section">
              <div className="section-head">{t("Search sessions")} “{query.trim()}”</div>
              {hits.length === 0 ? <div className="muted small">{t("No matching conversations")}</div> : null}
              {hits.map((h) => (
                <div key={h.id}>
                  {renderSession(h, true)}
                  {h.line ? <div className="hit-line">{h.line}</div> : null}
                </div>
              ))}
            </div>
            {foundProjects.length ? (
              <div className="sidebar-section">
                <div className="section-head">{t("Projects")}</div>
                {foundProjects.map((p) => (
                  <button key={p.path} className="project-found" onClick={() => onNew(p.path)} title={p.path}>
                    {p.name} <span className="muted small">{p.count}</span>
                  </button>
                ))}
              </div>
            ) : null}
          </>
        ) : (
          <>
            {pinned.length ? (
              <div className="sidebar-section">
                <div className="section-head">{t("Pinned")}</div>
                {pinned.map((s) => renderSession(s, true))}
              </div>
            ) : null}
            <div className="sidebar-section">
              <div className="section-head">
                <span>
                  {t("No project")}
                  {noProject.count ? <span className="count">{noProject.count}</span> : null}
                </span>
                <button className="mini-add" title={t("New conversation")} onClick={() => onNew(null)}>
                  ＋
                </button>
              </div>
              {(noProject.sessions || []).map((s: any) => renderSession(s, false))}
            </div>
            {projects.map((p) => (
              <div className="sidebar-section" key={p.path || p.name}>
                <div className="section-head">
                  <span className="project-name" title={p.path || p.name}>
                    {p.name}
                    {p.count ? <span className="count">{p.count}</span> : null}
                    {p.missing ? <span className="mini-tag">{t("Missing")}</span> : null}
                  </span>
                  <span className="side-head-actions">
                    {p.path ? (
                      <button className="mini-add" title={`${t("New conversation")} · ${p.name}`} onClick={() => onNew(p.path)}>
                        ＋
                      </button>
                    ) : null}
                    {p.path ? (
                      <button
                        className="mini-remove"
                        title={t("Remove from sidebar")}
                        onClick={() => {
                          if (window.confirm(t("Remove this project from the sidebar? Its sessions are kept."))) {
                            onHideProject(p.path);
                          }
                        }}
                      >
                        ×
                      </button>
                    ) : null}
                  </span>
                </div>
                {(p.sessions || []).map((s: any) => renderSession(s, false))}
              </div>
            ))}
            <div className="sidebar-section">
              <div className="section-head">
                <span>{t("Projects")}</span>
                <span className="side-head-actions">
                  <button className="mini-add" title={t("Add project")} onClick={() => onAddProject()}>
                    ＋
                  </button>
                  <button
                    className="mini-add"
                    title={t("Restore project (folder path)")}
                    onClick={() => {
                      const path = window.prompt(t("Restore project (folder path)"), "");
                      if (path && path.trim()) onAddProject(path.trim());
                    }}
                  >
                    ↺
                  </button>
                </span>
              </div>
              {projects.length === 0 ? <div className="muted small">{t("No projects yet")}</div> : null}
            </div>
          </>
        )}
        <div className="sidebar-section">
          <div className="section-head">
            <button className="link-btn" onClick={() => setShowArchived((v) => !v)}>
              {t("Archived")}
            </button>
            {showArchived ? (
              <button className="mini-add" title={t("Refresh")} onClick={() => void loadArchived()}>
                ↻
              </button>
            ) : null}
          </div>
          {showArchived ? (
            archivedFor === "all" && archived.length === 0 ? (
              <div className="muted small">{t("No archived conversations")}</div>
            ) : (
              archived.map((s) => renderSession(s, true))
            )
          ) : null}
        </div>
      </div>
      <div className="sidebar-footer">
        <button className="ghost full" onClick={onOpenSettings}>
          ⚙ {t("Settings")}
        </button>
        <div className="version-tag">v{overview?.version || "—"} · Web</div>
      </div>
    </div>
  );

  return (
    <>
      <button className="mobile-menu-btn" onClick={() => setMobileOpen((v) => !v)} aria-label="Menu">
        ☰
      </button>
      <aside className={`sidebar ${mobileOpen ? "mobile-open" : ""}`}>{body}</aside>
      {mobileOpen ? <div className="sidebar-backdrop" onClick={() => setMobileOpen(false)} /> : null}
    </>
  );
}
