import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiBlob, apiGet, apiPost, authHeaders, errorText, saveBlob } from "../api";
import { useI18n } from "../i18n";
import { Markdown } from "./Markdown";

interface Props {
  sessionId: string | null;
  onClose: () => void;
  onSessionCreated?: (id: string) => void;
  pendingFile?: { sessionId: string; path: string } | null;
  onPendingFileHandled?: () => void;
}

type Tab = "files" | "git" | "terminal" | "preview" | "scripts" | "runner_logs";

export function WorkbenchPanel({ sessionId, onClose, onSessionCreated, pendingFile, onPendingFileHandled }: Props) {
  const { t } = useI18n();
  const [tab, setTab] = useState<Tab>(pendingFile ? "files" : "files");
  const [terminalCommand, setTerminalCommand] = useState("");
  const [pendingPath, setPendingPath] = useState<string | null>(pendingFile?.path || null);

  useEffect(() => {
    if (pendingFile && pendingFile.sessionId === sessionId) {
      setPendingPath(pendingFile.path);
      setTab("files");
    }
  }, [pendingFile, sessionId]);

  const tabs: [Tab, string][] = [
    ["files", "Files"],
    ["git", "Git"],
    ["terminal", "Terminal"],
    ["preview", "Preview"],
    ["scripts", "Project scripts"],
    ["runner_logs", "Node logs"],
  ];

  return (
    <div className="workbench-panel">
      <div className="panel-head">
        <div className="wb-tabs">
          {tabs.map(([key, label]) => (
            <button key={key} className={tab === key ? "wb-tab active" : "wb-tab"} onClick={() => setTab(key)}>
              {t(label)}
            </button>
          ))}
        </div>
        <button className="ghost" onClick={onClose}>
          {t("Back to chat")}
        </button>
      </div>
      {!sessionId ? (
        <div className="empty-hint small">{t("Choose a session to work in")}</div>
      ) : (
        <div className="wb-body">
          {tab === "files" ? (
            <FilesTab
              sessionId={sessionId}
              pendingPath={pendingPath}
              onPendingHandled={() => {
                setPendingPath(null);
                onPendingFileHandled?.();
              }}
            />
          ) : null}
          {tab === "git" ? <GitTab sessionId={sessionId} onSessionCreated={onSessionCreated} /> : null}
          {tab === "terminal" ? <TerminalTab sessionId={sessionId} startCommand={terminalCommand} /> : null}
          {tab === "preview" ? <PreviewTab sessionId={sessionId} /> : null}
          {tab === "scripts" ? (
            <ScriptsTab
              sessionId={sessionId}
              onRun={(command) => {
                setTerminalCommand(command);
                setTab("terminal");
              }}
            />
          ) : null}
          {tab === "runner_logs" ? <RunnerLogsTab /> : null}
        </div>
      )}
    </div>
  );
}

function FileTree({
  sessionId,
  item,
  depth,
  onOpenFile,
  selected,
  refreshKey,
}: {
  sessionId: string;
  item: any;
  depth: number;
  onOpenFile: (path: string) => void;
  selected: string;
  refreshKey: number;
}) {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<any[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setChildren(null);
    setOpen(false);
  }, [refreshKey]);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = await apiGet(
        `/api/workbench/files?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(item.path)}`,
      );
      setChildren(Array.isArray(res.items) ? res.items : []);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, [item.path, sessionId]);

  if (!item.directory) {
    return (
      <button
        className={`tree-row file ${selected === item.path ? "active" : ""}`}
        style={{ paddingLeft: 10 + depth * 14 }}
        onClick={() => onOpenFile(item.path)}
        title={item.path}
      >
        <span>{item.symlink ? "🔗" : "📄"}</span>
        <span className="file-name">{item.name}</span>
      </button>
    );
  }
  return (
    <>
      <button
        className="tree-row folder"
        style={{ paddingLeft: 10 + depth * 14 }}
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && children === null) void load();
        }}
        title={item.path}
      >
        <span>{open ? "▾" : "▸"}</span>
        <span>{item.symlink ? "🔗" : "📁"}</span>
        <span className="file-name">{item.name}</span>
      </button>
      {open && loading ? <div className="muted small tree-pad" style={{ paddingLeft: 24 + depth * 14 }}>…</div> : null}
      {open && error ? <div className="error-small tree-pad" style={{ paddingLeft: 24 + depth * 14 }}>{error}</div> : null}
      {open && children
        ? children.map((child: any) => (
            <FileTree
              key={child.path}
              sessionId={sessionId}
              item={child}
              depth={depth + 1}
              onOpenFile={onOpenFile}
              selected={selected}
              refreshKey={refreshKey}
            />
          ))
        : null}
    </>
  );
}

function FilesTab({
  sessionId,
  pendingPath,
  onPendingHandled,
}: {
  sessionId: string;
  pendingPath: string | null;
  onPendingHandled: () => void;
}) {
  const { t } = useI18n();
  const [rootItems, setRootItems] = useState<any[]>([]);
  const [rootPath, setRootPath] = useState("");
  const [preview, setPreview] = useState<any>(null);
  const [previewPath, setPreviewPath] = useState("");
  const [imageUrl, setImageUrl] = useState("");
  const [pdfUrl, setPdfUrl] = useState("");
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<string[] | null>(null);
  const [viewMode, setViewMode] = useState<"rendered" | "source">("rendered");
  const [editText, setEditText] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [loadingPreview, setLoadingPreview] = useState(false);

  useEffect(() => {
    apiGet(`/api/workbench/files?session=${encodeURIComponent(sessionId)}&path=.`)
      .then((res) => {
        setRootItems(Array.isArray(res.items) ? res.items : []);
        setRootPath(res.root || "");
      })
      .catch((e) => setError(errorText(e)));
  }, [sessionId, refreshKey]);

  const openFile = useCallback(
    async (path: string) => {
      setError("");
      setLoadingPreview(true);
      setPreviewPath(path);
      setPreview(null);
      setImageUrl("");
      setPdfUrl("");
      setEditText(null);
      setViewMode("rendered");
      try {
        const info = await apiGet(
          `/api/sessions/${encodeURIComponent(sessionId)}/file-preview?path=${encodeURIComponent(path)}`,
        );
        setPreview({ ...info, requestedPath: path });
        if (info.kind === "image") {
          const blob = await apiBlob(
            `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}`,
          );
          setImageUrl(URL.createObjectURL(blob));
        } else if (info.kind === "pdf") {
          const ticket = await apiGet(`/api/ticket?scope=${encodeURIComponent(`/api/sessions/${sessionId}/`)}`);
          setPdfUrl(
            `/api/sessions/${encodeURIComponent(sessionId)}/pdf?path=${encodeURIComponent(path)}&ticket=${encodeURIComponent(ticket.ticket)}`,
          );
        } else if (info.kind === "text" && info.text !== undefined) {
          setEditText(info.text);
        } else if (info.kind === "html" && info.text !== undefined) {
          setEditText(info.text);
        }
      } catch (e) {
        setError(errorText(e));
      } finally {
        setLoadingPreview(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    if (pendingPath) {
      void openFile(pendingPath);
      onPendingHandled();
    }
  }, [pendingPath, openFile, onPendingHandled]);

  useEffect(() => {
    return () => {
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [imageUrl]);

  const search = async () => {
    const q = query.trim();
    if (!q) {
      setSearchResults(null);
      return;
    }
    try {
      const res = await apiGet(`/api/files?cwd=${encodeURIComponent(rootPath)}&q=${encodeURIComponent(q)}`);
      setSearchResults(Array.isArray(res.files) ? res.files : []);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const fileAction = async (action: string) => {
    if (!preview) return;
    try {
      await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/file-action`, {
        path: preview.requestedPath,
        action,
        ...(action === "editor" ? { editor: localStorage.getItem("freehand.editor") || "code" } : {}),
      });
    } catch (e) {
      setError(errorText(e));
    }
  };

  const saveCopy = async () => {
    if (!preview) return;
    const suggested = `${rootPath}/${preview.name}`;
    const destination = window.prompt(
      t("Save a copy to (absolute destination path)"),
      suggested.replace(/(\.[^./]+)?$/, ".copy$1"),
    );
    if (!destination) return;
    try {
      await apiPost("/api/workbench/save-as", {
        session: sessionId,
        path: preview.requestedPath,
        destination,
      });
      setRefreshKey((k) => k + 1);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const isMarkdown = /\.(md|markdown)$/i.test(preview?.name || "");
  const isHtml = preview?.kind === "html";

  return (
    <div className="files-tab">
      {error ? (
        <div className="error-banner">
          {error}
          <button className="mini-btn" onClick={() => setError("")}>
            ✕
          </button>
        </div>
      ) : null}
      <div className="files-split">
        <div className="files-sidebar">
          <div className="files-toolbar">
            <button className="ghost small" title={t("Refresh")} onClick={() => setRefreshKey((k) => k + 1)}>
              ↻
            </button>
            <span className="mono small path-label" title={rootPath}>
              {rootPath.split("/").pop() || rootPath}
            </span>
          </div>
          <form
            className="file-search"
            onSubmit={(e) => {
              e.preventDefault();
              void search();
            }}
          >
            <input
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                if (!e.target.value.trim()) setSearchResults(null);
              }}
              placeholder={t("Search files…")}
              aria-label={t("Search files…")}
            />
          </form>
          <div className="file-list tree">
            {searchResults !== null ? (
              searchResults.length ? (
                searchResults.map((f) => (
                  <button
                    key={f}
                    className={`tree-row file ${previewPath === f ? "active" : ""}`}
                    onClick={() => void openFile(f)}
                    title={f}
                  >
                    📄 <span className="file-name">{f}</span>
                  </button>
                ))
              ) : (
                <div className="muted small">{t("No files matched")}</div>
              )
            ) : rootItems.length ? (
              rootItems.map((item) => (
                <FileTree
                  key={item.path}
                  sessionId={sessionId}
                  item={item}
                  depth={0}
                  onOpenFile={(p) => void openFile(p)}
                  selected={previewPath}
                  refreshKey={refreshKey}
                />
              ))
            ) : (
              <div className="muted small">{t("Empty folder")}</div>
            )}
          </div>
        </div>
        <div className="file-preview">
          {!preview && !loadingPreview ? <div className="empty-hint small">{t("Select a file to preview")}</div> : null}
          {loadingPreview ? <div className="muted small">{t("Loading file…")}</div> : null}
          {preview ? (
            <>
              <div className="preview-head">
                <div>
                  <b>{preview.name}</b>
                  <span className="muted small"> · {preview.kind}</span>
                </div>
                <div className="preview-actions">
                  {isMarkdown || isHtml ? (
                    <button
                      className="mini-btn"
                      onClick={() => setViewMode(viewMode === "rendered" ? "source" : "rendered")}
                    >
                      {viewMode === "rendered" ? t("Source") : t("Rendered")}
                    </button>
                  ) : null}
                  {preview.can_browse ? (
                    <button className="mini-btn" onClick={() => void fileAction("browser")}>
                      {t("Open in browser")}
                    </button>
                  ) : null}
                  {preview.can_edit ? (
                    <button className="mini-btn" onClick={() => void fileAction("editor")}>
                      {t("Open in editor")}
                    </button>
                  ) : null}
                  {preview.can_open ? (
                    <button className="mini-btn" onClick={() => void fileAction("open")}>
                      {t("Open")}
                    </button>
                  ) : null}
                  <button className="mini-btn" onClick={() => void saveCopy()}>
                    {t("Save as…")}
                  </button>
                  <button className="mini-btn" onClick={() => void fileAction("reveal")}>
                    {preview.reveal_label || t("Show in folder")}
                  </button>
                  <button
                    className="mini-btn"
                    onClick={async () => {
                      try {
                        const blob = await apiBlob(
                          `/api/sessions/${encodeURIComponent(sessionId)}/download?path=${encodeURIComponent(preview.requestedPath)}`,
                        );
                        saveBlob(blob, preview.name);
                      } catch (e) {
                        setError(errorText(e));
                      }
                    }}
                  >
                    {t("Download")}
                  </button>
                </div>
              </div>
              <div className="preview-body">
                {preview.kind === "image" && imageUrl ? (
                  <img className="preview-image" src={imageUrl} alt={preview.name} />
                ) : null}
                {preview.kind === "pdf" && pdfUrl ? (
                  <iframe className="preview-frame" title={preview.name} src={pdfUrl} />
                ) : null}
                {isHtml && viewMode === "rendered" && preview.preview_url ? (
                  <iframe className="preview-frame" title={preview.name} src={preview.preview_url} sandbox="allow-scripts" />
                ) : null}
                {isMarkdown && viewMode === "rendered" ? (
                  <div className="preview-markdown">
                    <Markdown text={preview.text || ""} onFile={(p) => void openFile(p)} />
                  </div>
                ) : null}
                {preview.kind === "csv" ? (
                  <div className="csv-wrap">
                    <table className="csv-table">
                      <tbody>
                        {(preview.rows || []).map((row: string[], i: number) => (
                          <tr key={i}>
                            {row.map((cell, j) => (
                              <td key={j}>{cell}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <div className="muted small">{t("Read only · first 1,000 rows / 100 columns")}</div>
                  </div>
                ) : null}
                {(preview.kind === "text" || ((isHtml || isMarkdown) && viewMode === "source")) && editText !== null ? (
                  <textarea
                    className="file-editor mono"
                    value={viewMode === "source" && isMarkdown ? preview.text || editText : editText}
                    onChange={(e) => setEditText(e.target.value)}
                    readOnly={false}
                    spellCheck={false}
                  />
                ) : null}
                {editText === null && !["image", "pdf", "csv", "html"].includes(preview.kind) && !isMarkdown ? (
                  <div className="muted small">
                    {t("This document type has no inline preview. Download it or open it with an app instead.")}
                  </div>
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function GitTab({ sessionId, onSessionCreated }: { sessionId: string; onSessionCreated?: (id: string) => void }) {
  const { t } = useI18n();
  const [summary, setSummary] = useState<any>(null);
  const [status, setStatus] = useState<any>(null);
  const [patch, setPatch] = useState("");
  const [diffPath, setDiffPath] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [note, setNote] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [branchName, setBranchName] = useState("");
  const [remoteName, setRemoteName] = useState("");
  const [remoteUrl, setRemoteUrl] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const [s, st] = await Promise.all([
        apiGet(`/api/workbench/git-summary?session=${encodeURIComponent(sessionId)}`),
        apiGet(`/api/workbench/git?session=${encodeURIComponent(sessionId)}`).catch(() => null),
      ]);
      setSummary(s);
      setStatus(st);
      if (st?.files) {
        setSelected((prev) => new Set([...prev].filter((p) => st.files.some((f: any) => f.path === p))));
      }
    } catch (e) {
      setError(errorText(e));
      setSummary({ repo: false });
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  const post = async (body: any) => {
    setError("");
    setNote("");
    try {
      const res = await apiPost("/api/workbench/git", { session: sessionId, ...body });
      if (res?.url) window.open(res.url, "_blank", "noopener,noreferrer");
      if (res?.output) setNote(String(res.output).slice(0, 2000));
      await load();
      return res;
    } catch (e) {
      setError(errorText(e));
      return undefined;
    }
  };

  const openDiff = async (path: string, staged = false, untracked = false) => {
    setDiffPath(path);
    try {
      const res = await apiGet(
        `/api/workbench/git-diff?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(path)}${staged ? "&staged=1" : ""}${untracked ? "&untracked=1" : ""}`,
      );
      setPatch(res.patch || t("No diff"));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const files: any[] = status?.files || [];
  const toggle = (path: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };
  const selectedList = () => [...selected];

  if (error && !summary) return <div className="error-banner">{error}</div>;
  if (!summary) return <div className="muted">{t("Loading…")}</div>;
  if (!summary.repo) return <div className="empty-hint small">{t("Not a Git repository")}</div>;

  const quick = summary.quick || {};
  const runQuick = async () => {
    const action = quick.action;
    if (!action) return;
    if (action === "commit") {
      if (!message.trim()) {
        setError(t("Write a commit message."));
        return;
      }
      await post({ action: "commit-all", message: message.trim() });
      setMessage("");
    } else if (action === "commit-push") {
      if (!message.trim()) {
        setError(t("Write a commit message."));
        return;
      }
      if (!window.confirm(t("Commit and push?"))) return;
      await post({ action: "commit-push", message: message.trim(), confirm: true, expect: summary.push_to || undefined });
      setMessage("");
    } else if (action === "commit-push-pr") {
      if (!message.trim()) {
        setError(t("Write a commit message."));
        return;
      }
      if (!window.confirm(t("Commit, push and open a pull request?"))) return;
      await post({ action: "create-pr", title: message.trim(), message: message.trim(), confirm: true, expect: summary.push_to || undefined });
      setMessage("");
    } else if (action === "push") {
      if (!window.confirm(t("Push?"))) return;
      await post({ action: "push-auto", confirm: true, expect: summary.push_to || undefined });
    } else if (action === "push-pr" || action === "pr") {
      if (!window.confirm(t("Open a pull request?"))) return;
      await post({ action: "create-pr", title: "", body: "", confirm: true, expect: summary.push_to || undefined });
    } else if (action === "pull") {
      if (!window.confirm(t("Pull?"))) return;
      await post({ action: "pull", confirm: true });
    } else if (action === "view-pr" && summary.pr?.url) {
      window.open(summary.pr.url, "_blank", "noopener,noreferrer");
    }
  };

  return (
    <div className="git-tab">
      {error ? <div className="error-banner">{error}</div> : null}
      {note ? <pre className="git-output">{note}</pre> : null}
      <div className="git-bar">
        <span className="chip">
          {t("Branch")}: <b>{summary.branch || "(detached)"}</b>
        </span>
        {summary.upstream ? <span className="chip">→ {summary.upstream}</span> : null}
        {summary.ahead || summary.behind ? (
          <span className="chip">
            ↑{summary.ahead || 0} ↓{summary.behind || 0}
          </span>
        ) : null}
        <span className="chip">{summary.changes || 0} {t("Changes")}</span>
        {summary.worktree ? <span className="chip">{t("Worktree")}: {summary.main}</span> : null}
        {summary.pr?.url ? (
          <a className="chip" href={summary.pr.url} target="_blank" rel="noreferrer noopener">
            PR #{summary.pr.number}
          </a>
        ) : null}
      </div>

      <div className="git-actions">
        {quick.action ? (
          <button className="primary small" onClick={() => void runQuick()}>
            {t(quick.label)}
          </button>
        ) : (
          <span className="muted small">{quick.hint ? `${quick.hint} (${t("Up to date")})` : ""}</span>
        )}
        <button
          className="ghost small"
          onClick={() => {
            if (!window.confirm(t("Fetch?"))) return;
            void post({ action: "fetch", confirm: true });
          }}
        >
          {t("Fetch")}
        </button>
        <button
          className="ghost small"
          onClick={() => {
            if (!window.confirm(t("Pull?"))) return;
            void post({ action: "pull", confirm: true });
          }}
        >
          {t("Pull")}
        </button>
        <button
          className="ghost small"
          onClick={() => {
            if (!window.confirm(t("Push?"))) return;
            void post({ action: "push-auto", confirm: true, expect: summary.push_to || undefined });
          }}
        >
          {t("Push")}
        </button>
        <button className="ghost small" onClick={() => void load()}>
          {t("Refresh")}
        </button>
      </div>

      <div className="git-message-row">
        <textarea
          rows={2}
          value={message}
          onChange={(e) => setMessage(e.target.value)}
          placeholder={t("Commit message")}
          aria-label={t("Commit message")}
        />
        <button
          className="primary"
          disabled={!message.trim() || !files.length}
          onClick={() => {
            void post({ action: "commit", message: message.trim() }).then((res) => {
              if (res) setMessage("");
            });
          }}
        >
          {t("Commit staged")}
        </button>
      </div>

      <div className="git-columns">
        <div className="git-files-col">
          <div className="section-head">
            <span>{t("Changed files")}</span>
            <span className="git-bulk">
              <button
                className="mini-btn"
                disabled={!selected.size}
                onClick={() => void post({ action: "stage", paths: selectedList() })}
              >
                {t("Stage selected")}
              </button>
              <button
                className="mini-btn"
                disabled={!selected.size}
                onClick={() => void post({ action: "unstage", paths: selectedList() })}
              >
                {t("Unstage")}
              </button>
              <button
                className="mini-btn danger-text"
                disabled={!selected.size}
                onClick={() => {
                  if (window.confirm(t("Discard unstaged changes to selected files?"))) {
                    void post({ action: "discard", paths: selectedList(), confirm: true });
                  }
                }}
              >
                {t("Discard")}
              </button>
              <button
                className="mini-btn"
                onClick={() => void post({ action: "stage", paths: files.map((f) => f.path) })}
              >
                {t("Stage all")}
              </button>
            </span>
          </div>
          {files.length === 0 ? <div className="muted small">{t("Working tree clean")}</div> : null}
          {files.map((f: any) => {
            const staged = f.index !== " " && f.index !== "?";
            const unstaged = f.worktree !== " ";
            const untracked = f.index === "?";
            return (
              <div key={f.path} className={`git-file-row ${diffPath === f.path ? "active" : ""}`}>
                <input type="checkbox" checked={selected.has(f.path)} onChange={() => toggle(f.path)} aria-label={f.path} />
                <button className="git-file-main" onClick={() => void openDiff(f.path, staged, untracked)} title={f.path}>
                  <span className={`status-code ${staged ? "staged" : ""} ${untracked ? "untracked" : ""}`}>
                    {staged ? "S" : untracked ? "?" : "M"}
                  </span>
                  <span className="file-name">{f.path}</span>
                </button>
                <span className="git-file-actions">
                  {staged ? (
                    <button className="mini-btn" onClick={() => void post({ action: "unstage", paths: [f.path] })}>
                      {t("Unstage")}
                    </button>
                  ) : (
                    <button className="mini-btn" onClick={() => void post({ action: "stage", paths: [f.path] })}>
                      {t("Stage")}
                    </button>
                  )}
                  {unstaged && !untracked ? (
                    <button
                      className="mini-btn danger-text"
                      onClick={() => {
                        if (window.confirm(t("Discard changes to {path}?", { path: f.path }))) {
                          void post({ action: "discard", paths: [f.path], confirm: true });
                        }
                      }}
                    >
                      {t("Discard")}
                    </button>
                  ) : null}
                </span>
              </div>
            );
          })}
        </div>
        <div className="git-side-col">
          <details open={Boolean(patch)}>
            <summary>{t("Diff")}</summary>
            <pre className="preview-text diff-text">{patch || t("No diff")}</pre>
          </details>

          <details>
            <summary>{t("Branches")}</summary>
            {(status?.branches || []).map((b: string) => (
              <div key={b} className="git-simple-row">
                <span className={b === status?.branch ? "branch-current" : ""}>{b}</span>
                {b !== status?.branch ? (
                  <button
                    className="mini-btn"
                    onClick={() => {
                      if (window.confirm(`${t("Switch branch")} → ${b}?`)) {
                        void post({ action: "switch", branch: b });
                      }
                    }}
                  >
                    {t("Switch")}
                  </button>
                ) : null}
              </div>
            ))}
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!branchName.trim()) return;
                void post({ action: "branch", branch: branchName.trim() }).then((res) => {
                  if (res) setBranchName("");
                });
              }}
            >
              <input
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder={t("New branch")}
                aria-label={t("New branch")}
              />
              <button className="primary small" type="submit" disabled={!branchName.trim()}>
                {t("Create branch")}
              </button>
            </form>
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!branchName.trim()) return;
                void post({ action: "merge", branch: branchName.trim() });
              }}
            >
              <input
                value={branchName}
                onChange={(e) => setBranchName(e.target.value)}
                placeholder={t("Merge from branch…")}
                aria-label={t("Merge")}
              />
              <button className="ghost small" type="submit" disabled={!branchName.trim()}>
                {t("Merge")}
              </button>
            </form>
          </details>

          <details>
            <summary>{t("Remotes")}</summary>
            {(status?.remotes || []).map((r: string) => (
              <div key={r} className="git-simple-row">
                <span className="mono small">{r}</span>
                <button
                  className="mini-btn danger-text"
                  onClick={() => {
                    if (window.confirm(`${t("Remove remote")} ${r}?`)) {
                      void post({ action: "remote-remove", name: r, confirm: true });
                    }
                  }}
                >
                  {t("Remove")}
                </button>
              </div>
            ))}
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!remoteName.trim() || !remoteUrl.trim()) return;
                void post({ action: "remote-add", name: remoteName.trim(), url: remoteUrl.trim(), confirm: true }).then(
                  (res) => {
                    if (res) {
                      setRemoteName("");
                      setRemoteUrl("");
                    }
                  },
                );
              }}
            >
              <input value={remoteName} onChange={(e) => setRemoteName(e.target.value)} placeholder={t("Name")} />
              <input value={remoteUrl} onChange={(e) => setRemoteUrl(e.target.value)} placeholder="https://…" />
              <button className="ghost small" type="submit" disabled={!remoteName.trim() || !remoteUrl.trim()}>
                {t("Add remote")}
              </button>
            </form>
          </details>

          <details>
            <summary>{t("Worktrees")}</summary>
            {(status?.worktrees || []).map((w: any, i: number) => (
              <div key={w.worktree || i} className="git-simple-row">
                <span className="mono small" title={w.worktree}>
                  {w.worktree?.split("/").pop()}
                  {w.branch ? ` (${w.branch})` : ""}
                </span>
                <button
                  className="mini-btn danger-text"
                  onClick={() => {
                    if (window.confirm(`${t("Remove worktree")}?`)) {
                      void post({ action: "worktree-remove", path: w.worktree, confirm: true });
                    }
                  }}
                >
                  {t("Remove")}
                </button>
              </div>
            ))}
            <form
              className="inline-form"
              onSubmit={async (e) => {
                e.preventDefault();
                const branch = window.prompt(t("New worktree"), branchName || "");
                if (!branch) return;
                const res = await post({ action: "worktree-add", branch });
                if (res?.path) {
                  try {
                    const created = await apiPost("/api/sessions", { cwd: res.path });
                    if (created?.id) onSessionCreated?.(created.id);
                  } catch (err) {
                    setError(errorText(err));
                  }
                }
              }}
            >
              <button className="ghost small" type="submit">
                {t("New isolated worktree…")}
              </button>
            </form>
          </details>

          <details>
            <summary>{t("Stashes")}</summary>
            {(status?.stashes || []).map((s: string, i: number) => (
              <div key={i} className="muted small mono">
                {s}
              </div>
            ))}
            <div className="git-actions">
              <button className="ghost small" onClick={() => void post({ action: "stash", confirm: true })}>
                {t("Stash")}
              </button>
              <button className="ghost small" onClick={() => void post({ action: "stash-pop", confirm: true })}>
                {t("Pop stash")}
              </button>
            </div>
          </details>

          <details>
            <summary>{t("History")}</summary>
            <pre className="git-log">{status?.log || ""}</pre>
          </details>
        </div>
      </div>
    </div>
  );
}

function TerminalTab({ sessionId, startCommand }: { sessionId: string; startCommand?: string }) {
  const { t } = useI18n();
  const [terms, setTerms] = useState<any[]>([]);
  const [termId, setTermId] = useState("");
  const [output, setOutput] = useState("");
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [cursor, setCursor] = useState(0);
  const preRef = useRef<HTMLPreElement | null>(null);
  const startedCommand = useRef("");

  const start = async (command?: string) => {
    setError("");
    try {
      const tdata = await apiPost("/api/workbench/terminal", {
        session: sessionId,
        action: "start",
        ...(command ? { command } : {}),
      });
      setTerms((prev) => [...prev, tdata]);
      setTermId(tdata.id);
      setOutput(tdata.output || "");
      setCursor(tdata.cursor || 0);
      requestAnimationFrame(() => {
        if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
      });
    } catch (e) {
      setError(errorText(e));
    }
  };

  useEffect(() => {
    let cancelled = false;
    apiGet(`/api/workbench/terminals?session=${encodeURIComponent(sessionId)}`)
      .then((res) => {
        if (cancelled) return;
        const items = Array.isArray(res.items) ? res.items : [];
        setTerms(items);
        if (items.length) {
          const first = items[0];
          setTermId(first.id);
          setOutput(first.output || "");
          setCursor(first.cursor || 0);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [sessionId]);

  useEffect(() => {
    if (startCommand && startCommand !== startedCommand.current) {
      startedCommand.current = startCommand;
      void start(startCommand);
    }
  }, [startCommand]);

  useEffect(() => {
    if (!termId) return;
    let cancelled = false;
    let after = cursor;
    const timer = setInterval(async () => {
      try {
        const res = await apiGet(
          `/api/workbench/terminals?session=${encodeURIComponent(sessionId)}&id=${encodeURIComponent(termId)}&after=${after}`,
        );
        const item = (res.items || [])[0];
        if (!item || cancelled) return;
        if (item.reset) {
          setOutput(item.output || "");
        } else if (item.output) {
          setOutput((prev) => prev + item.output);
        }
        after = item.cursor || after;
        setCursor(after);
        requestAnimationFrame(() => {
          if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
        });
      } catch {
        // ignore transient poll errors
      }
    }, 600);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [termId, sessionId]);

  const sendInput = async (text: string) => {
    if (!termId || !text) return;
    try {
      await apiPost("/api/workbench/terminal", { session: sessionId, action: "input", id: termId, text });
      setInput("");
    } catch (e) {
      setError(errorText(e));
    }
  };

  const close = async (id: string) => {
    try {
      await apiPost("/api/workbench/terminal", { session: sessionId, action: "close", id });
    } catch {
      // already closed
    }
    setTerms((prev) => prev.filter((x) => x.id !== id));
    if (termId === id) {
      setTermId("");
      setOutput("");
    }
  };

  return (
    <div className="terminal-tab">
      {error ? <div className="error-banner">{error}</div> : null}
      <div className="terminal-bar">
        <button className="primary small" onClick={() => void start()}>
          ＋ {t("New terminal")}
        </button>
        {terms.length > 1
          ? terms.map((term) => (
              <button
                key={term.id}
                className={`chip ${termId === term.id ? "active" : ""}`}
                onClick={() => {
                  setTermId(term.id);
                  setOutput(term.output || "");
                  setCursor(term.cursor || 0);
                }}
              >
                {term.name || term.id.slice(0, 6)}
              </button>
            ))
          : null}
        {termId ? (
          <>
            <button className="ghost small" onClick={() => setOutput("")}>
              {t("Clear screen")}
            </button>
            <button className="ghost small danger-text" onClick={() => void close(termId)}>
              {t("Close terminal")}
            </button>
          </>
        ) : null}
      </div>
      {!termId ? (
        <div className="empty-hint small">
          <div className="muted small">{t("Start a shell in this conversation's folder. Output is not sent to the model.")}</div>
        </div>
      ) : (
        <>
          <pre className="terminal-output" ref={preRef}>
            {output || t("Terminal output")}
          </pre>
          <form
            className="terminal-input"
            onSubmit={(e) => {
              e.preventDefault();
              void sendInput(input + "\r");
            }}
          >
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder={t("Type a command and press Enter")} />
            <button className="primary" type="submit">
              {t("Send")}
            </button>
          </form>
        </>
      )}
    </div>
  );
}

function PreviewTab({ sessionId }: { sessionId: string }) {
  const { t } = useI18n();
  const [address, setAddress] = useState("");
  const [src, setSrc] = useState("");
  const [phone, setPhone] = useState(false);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("freehand.previewURLs") || "{}");
      if (saved[sessionId]) {
        setAddress(saved[sessionId]);
        connect(saved[sessionId]);
      }
    } catch {
      // ignore
    }
    try {
      setPhone(Boolean(JSON.parse(localStorage.getItem("freehand.previewPhone") || "false")));
    } catch {
      setPhone(false);
    }
  }, [sessionId]);

  const connect = (raw?: string) => {
    const typed = (raw ?? address).trim() || "localhost:3000";
    try {
      const u = new URL(/^[a-z]+:\/\//i.test(typed) ? typed : `http://${typed}`);
      if (
        !["http:", "https:"].includes(u.protocol) ||
        !["127.0.0.1", "localhost"].includes(u.hostname) ||
        !u.port ||
        u.username ||
        u.password ||
        u.port === location.port
      ) {
        throw new Error(t("Use a different local development port, not Su's own service. Example: http://localhost:3000"));
      }
      setAddress(typed);
      // Cookies are host-scoped, not port-scoped: keep this app's cookie off the development server.
      u.hostname = location.hostname === "localhost" ? "127.0.0.1" : "localhost";
      setSrc(u.href);
      setProblem(t("A blank page? The server may refuse to be framed: open it in your browser."));
      try {
        const saved = JSON.parse(localStorage.getItem("freehand.previewURLs") || "{}");
        saved[sessionId] = typed;
        localStorage.setItem("freehand.previewURLs", JSON.stringify(saved));
      } catch {
        // storage disabled
      }
    } catch (e) {
      setProblem(errorText(e));
    }
  };

  return (
    <div className="preview-tab">
      <form
        className="preview-bar"
        onSubmit={(e) => {
          e.preventDefault();
          connect();
        }}
      >
        <input
          className="preview-address"
          aria-label={t("Development server URL")}
          value={address}
          onChange={(e) => setAddress(e.target.value)}
          placeholder="localhost:3000"
        />
        <button className="mini-btn" type="button" onClick={() => connect()}>
          {t("Load again")}
        </button>
        <button
          className={`mini-btn ${!phone ? "active" : ""}`}
          type="button"
          onClick={() => {
            setPhone(false);
            localStorage.setItem("freehand.previewPhone", "false");
          }}
        >
          {t("As wide as the panel")}
        </button>
        <button
          className={`mini-btn ${phone ? "active" : ""}`}
          type="button"
          onClick={() => {
            setPhone(true);
            localStorage.setItem("freehand.previewPhone", "true");
          }}
        >
          {t("As wide as a phone")}
        </button>
        <button
          className="mini-btn"
          type="button"
          onClick={() => src && window.open(src, "_blank", "noopener,noreferrer")}
        >
          {t("Open in your browser")}
        </button>
      </form>
      <div className={`preview-stage ${phone ? "phone" : ""}`}>
        {src ? (
          <iframe
            className="dev-preview"
            title={t("Local development server")}
            src={src}
            sandbox="allow-scripts allow-forms allow-same-origin allow-modals allow-downloads"
            referrerPolicy="no-referrer"
          />
        ) : (
          <div className="empty-hint small">
            <b>{t("Preview a local site")}</b>
            <p className="muted small">
              {t("Start your dev server in a terminal, then type its address above. Only addresses on this computer open here.")}
            </p>
          </div>
        )}
      </div>
      {problem ? <p className="muted small">{problem}</p> : null}
    </div>
  );
}

function ScriptsTab({ sessionId, onRun }: { sessionId: string; onRun: (command: string) => void }) {
  const { t } = useI18n();
  const [items, setItems] = useState<any[]>([]);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);

  useEffect(() => {
    dirtyRef.current = false;
    apiGet(`/api/workbench/scripts?session=${encodeURIComponent(sessionId)}`)
      .then((res) => {
        if (!dirtyRef.current) setItems(Array.isArray(res.items) ? res.items : []);
      })
      .catch((e) => setError(errorText(e)));
  }, [sessionId]);

  const markDirty = () => {
    dirtyRef.current = true;
    setDirty(true);
  };
  const update = (index: number, patch: any) => {
    setItems((prev) => prev.map((item, i) => (i === index ? { ...item, ...patch } : item)));
    markDirty();
  };

  const save = async () => {
    setError("");
    try {
      const res = await apiPost("/api/workbench/scripts", { session: sessionId, items });
      setItems(Array.isArray(res.items) ? res.items : items);
      dirtyRef.current = false;
      setDirty(false);
      setNote(t("Saved"));
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <div className="scripts-tab">
      {error ? <div className="error-banner">{error}</div> : null}
      {note ? <div className="ok-inline">{note}</div> : null}
      <p className="muted small">
        {t("Project scripts are saved with this project and can be run from the terminal. They never call the model.")}
      </p>
      {items.map((item, index) => (
        <div className="script-row" key={index}>
          <input
            value={item.name || ""}
            onChange={(e) => update(index, { name: e.target.value })}
            placeholder={t("Script name")}
          />
          <input
            value={item.command || ""}
            onChange={(e) => update(index, { command: e.target.value })}
            placeholder="npm run dev"
          />
          <label className="check-row">
            <input
              type="checkbox"
              checked={Boolean(item.setup)}
              onChange={(e) => update(index, { setup: e.target.checked })}
            />
            <span>{t("Setup")}</span>
          </label>
          <button className="ghost small" disabled={!item.command} onClick={() => onRun(item.command)}>
            {t("Run")}
          </button>
          <button
            className="ghost small danger-text"
            onClick={() => {
              setItems((prev) => prev.filter((_, i) => i !== index));
              markDirty();
            }}
          >
            {t("Remove")}
          </button>
        </div>
      ))}
      <div className="git-actions">
        <button
          className="ghost"
          onClick={() => {
            setItems((prev) => [...prev, { name: "", command: "", setup: false }]);
            markDirty();
          }}
        >
          ＋ {t("Add script")}
        </button>
        <button className="primary" disabled={!dirty} onClick={() => void save()}>
          {t("Save")}
        </button>
      </div>
    </div>
  );
}

function RunnerLogsTab() {
  const { t } = useI18n();
  const [jobs, setJobs] = useState<any[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<any | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [error, setError] = useState("");

  const loadJobs = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const data = await apiGet("/api/runners");
      setJobs(Array.isArray(data?.jobs) ? data.jobs : []);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadJobDetail = useCallback(async (jobId: string) => {
    setSelectedId(jobId);
    setLoadingDetail(true);
    setError("");
    try {
      const d = await apiGet(`/api/runners/jobs/${encodeURIComponent(jobId)}`);
      setDetail(d);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  const cancelJob = async (jobId: string) => {
    try {
      await apiPost(`/api/runners/jobs/${encodeURIComponent(jobId)}/cancel`, {});
      await loadJobDetail(jobId);
      await loadJobs();
    } catch (e) {
      setError(errorText(e));
    }
  };

  useEffect(() => {
    void loadJobs();
  }, [loadJobs]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, padding: 12, height: "100%", overflow: "auto" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span className="muted small">{t("Click a job ID to view its build logs.")}</span>
        <button className="ghost small" onClick={() => void loadJobs()}>
          ↻ {t("Refresh")}
        </button>
      </div>
      {error ? <div className="error-banner">{error}</div> : null}
      <div className="runner-jobs-list">
        {loading && !jobs.length ? <div className="muted small">{t("Loading…")}</div> : null}
        {!loading && !jobs.length ? <div className="muted small">{t("No jobs yet")}</div> : null}
        {jobs.map((j) => (
          <button
            key={j.id}
            className={`runner-job-row ${selectedId === j.id ? "active" : ""}`}
            onClick={() => void loadJobDetail(j.id)}
          >
            <span
              className={`worker-status-dot ${
                j.status === "running" || j.status === "queued"
                  ? "status-running"
                  : j.status === "done"
                    ? "status-done"
                    : "status-error"
              }`}
            />
            <span className="mono small">{j.id}</span>
            <span className="runner-job-name">
              {j.runner_name} · {j.type}
            </span>
            <span className="muted small mono">{j.status}</span>
          </button>
        ))}
      </div>
      {selectedId ? (
        <div className="runner-log-box">
          <div className="runner-log-head">
            <span className="mono small">
              {selectedId}
              {detail ? ` · ${detail.runner_name} · ${detail.status}${detail.detail ? ` (${detail.detail})` : ""}` : ""}
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <button className="ghost small" onClick={() => void loadJobDetail(selectedId)}>
                ↻ {t("Refresh")}
              </button>
              {detail && (detail.status === "running" || detail.status === "queued") ? (
                <button className="ghost small danger-text" onClick={() => void cancelJob(selectedId)}>
                  {t("Cancel job")}
                </button>
              ) : null}
            </div>
          </div>
          <pre className="runner-log-pre">
            {loadingDetail && !detail
              ? t("Loading…")
              : detail && (detail.logs || []).length
                ? detail.logs.join("\n")
                : t("Waiting for logs…")}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
