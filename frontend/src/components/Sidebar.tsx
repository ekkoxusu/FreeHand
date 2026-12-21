import { useEffect, useState } from "react";
import { apiGet } from "../api";

interface Props {
  overview: any;
  activeId: string | null;
  onSelect: (id: string) => void;
  onNew: (cwd?: string | null) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
}

export function Sidebar({ overview, activeId, onSelect, onNew, onRefresh, onOpenSettings }: Props) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<any[]>([]);
  const [mobileOpen, setMobileOpen] = useState(false);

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

  const projects: any[] = Array.isArray(overview?.projects) ? overview.projects : [];
  const pinned: any[] = Array.isArray(overview?.pinned) ? overview.pinned : [];
  const noProject = overview?.no_project || { sessions: [], count: 0 };
  const firstProject = projects.find((p) => p.path)?.path || undefined;

  const renderSession = (s: any, showProject = false) => (
    <button
      key={s.id}
      className={`session-row ${activeId === s.id ? "active" : ""}`}
      onClick={() => {
        onSelect(s.id);
        setMobileOpen(false);
      }}
      title={s.title || "新对话"}
    >
      <span className="session-title-text">{s.title || "新对话"}</span>
      {s.busy ? <span className="busy-dot" /> : null}
      {showProject && s.project ? <span className="session-project">{s.project}</span> : null}
    </button>
  );

  const body = (
    <div className="sidebar-inner">
      <div className="brand">
        <span className="brand-mark">F</span>
        <span className="brand-name">FreeHand</span>
        <button className="icon-btn" title="刷新" onClick={onRefresh}>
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
        ＋ 新对话
      </button>
      <div className="search-box">
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索对话…"
          aria-label="搜索对话"
        />
      </div>
      <div className="sidebar-scroll">
        {query.trim() ? (
          <div className="sidebar-section">
            <div className="section-head">搜索「{query.trim()}」</div>
            {hits.length === 0 ? <div className="muted small">没有匹配的对话</div> : null}
            {hits.map((h) => (
              <div key={h.id}>
                {renderSession(h, true)}
                {h.line ? <div className="hit-line">{h.line}</div> : null}
              </div>
            ))}
          </div>
        ) : (
          <>
            {pinned.length ? (
              <div className="sidebar-section">
                <div className="section-head">已置顶</div>
                {pinned.map((s) => renderSession(s, true))}
              </div>
            ) : null}
            {noProject.count > 0 || noProject.sessions?.length ? (
              <div className="sidebar-section">
                <div className="section-head">
                  <span>无项目</span>
                  <button className="mini-add" title="在无项目会话中新建" onClick={() => onNew(null)}>
                    ＋
                  </button>
                </div>
                {(noProject.sessions || []).map((s: any) => renderSession(s, false))}
              </div>
            ) : (
              <div className="sidebar-section">
                <div className="section-head">
                  <span>无项目</span>
                  <button className="mini-add" title="新建无项目会话" onClick={() => onNew(null)}>
                    ＋
                  </button>
                </div>
              </div>
            )}
            {projects.map((p) => (
              <div className="sidebar-section" key={p.path || p.name}>
                <div className="section-head">
                  <span className="project-name" title={p.path || p.name}>
                    {p.name}
                    {p.count ? <span className="count">{p.count}</span> : null}
                  </span>
                  {p.path ? (
                    <button className="mini-add" title={`在 ${p.name} 新建对话`} onClick={() => onNew(p.path)}>
                      ＋
                    </button>
                  ) : null}
                </div>
                {(p.sessions || []).map((s: any) => renderSession(s, false))}
              </div>
            ))}
          </>
        )}
      </div>
      <div className="sidebar-footer">
        <button className="ghost full" onClick={onOpenSettings}>
          ⚙ 设置
        </button>
        <div className="version-tag">v{overview?.version || "—"} · Web</div>
      </div>
    </div>
  );

  return (
    <>
      <button className="mobile-menu-btn" onClick={() => setMobileOpen((v) => !v)} aria-label="菜单">
        ☰
      </button>
      <aside className={`sidebar ${mobileOpen ? "mobile-open" : ""}`}>{body}</aside>
      {mobileOpen ? <div className="sidebar-backdrop" onClick={() => setMobileOpen(false)} /> : null}
    </>
  );
}
