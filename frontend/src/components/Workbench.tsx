import { useCallback, useEffect, useRef, useState } from "react";
import { apiBlob, apiGet, apiPost, errorText } from "../api";

interface Props {
  sessionId: string;
  onClose: () => void;
}

type Tab = "files" | "git" | "terminal";

export function WorkbenchPanel({ sessionId, onClose }: Props) {
  const [tab, setTab] = useState<Tab>("files");
  return (
    <div className="workbench-panel">
      <div className="panel-head">
        <div className="wb-tabs">
          {(
            [
              ["files", "文件"],
              ["git", "Git"],
              ["terminal", "终端"],
            ] as [Tab, string][]
          ).map(([key, label]) => (
            <button key={key} className={tab === key ? "wb-tab active" : "wb-tab"} onClick={() => setTab(key)}>
              {label}
            </button>
          ))}
        </div>
        <button className="ghost" onClick={onClose}>
          返回对话
        </button>
      </div>
      {tab === "files" ? <FilesTab sessionId={sessionId} /> : null}
      {tab === "git" ? <GitTab sessionId={sessionId} /> : null}
      {tab === "terminal" ? <TerminalTab sessionId={sessionId} /> : null}
    </div>
  );
}

function FilesTab({ sessionId }: { sessionId: string }) {
  const [rel, setRel] = useState(".");
  const [data, setData] = useState<any>(null);
  const [preview, setPreview] = useState<any>(null);
  const [previewUrl, setPreviewUrl] = useState<string>("");
  const [error, setError] = useState("");

  const load = useCallback(
    async (target: string) => {
      setError("");
      try {
        const res = await apiGet(
          `/api/workbench/files?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(target)}`,
        );
        setData(res);
        setRel(target);
        setPreview(null);
        setPreviewUrl("");
      } catch (e) {
        setError(errorText(e));
      }
    },
    [sessionId],
  );

  useEffect(() => {
    void load(".");
  }, [load]);

  const openFile = async (item: any) => {
    setError("");
    try {
      const info = await apiGet(
        `/api/sessions/${encodeURIComponent(sessionId)}/file-preview?path=${encodeURIComponent(item.path)}`,
      );
      setPreview({ ...info, name: item.name, path: item.path });
      if (info.preview_url && info.kind === "html") {
        setPreviewUrl(info.preview_url);
      }
      if (info.kind === "image") {
        const blob = await apiBlob(
          `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(item.path)}`,
        );
        setPreviewUrl(URL.createObjectURL(blob));
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const parent = (() => {
    if (!rel || rel === ".") return ".";
    const parts = rel.replace(/\\/g, "/").split("/").filter(Boolean);
    parts.pop();
    return parts.length ? parts.join("/") : ".";
  })();

  const items: any[] = data?.items || [];
  return (
    <div className="files-tab">
      {error ? <div className="error-banner">{error}</div> : null}
      <div className="files-toolbar">
        <button className="ghost" onClick={() => void load(".")}>
          根目录
        </button>
        <button className="ghost" disabled={rel === "."} onClick={() => void load(parent)}>
          上级
        </button>
        <span className="mono small path-label">{data?.folder || "…"}</span>
      </div>
      <div className="files-split">
        <div className="file-list">
          {items.map((it) => (
            <button
              key={it.path}
              className={`file-row ${it.directory ? "dir" : ""} ${preview?.path === it.path ? "active" : ""}`}
              onClick={() => {
                if (it.directory) {
                  const child = rel === "." ? it.name : `${rel}/${it.name}`;
                  void load(child);
                } else {
                  void openFile(it);
                }
              }}
            >
              <span>{it.directory ? "📁" : "📄"}</span>
              <span className="file-name">{it.name}</span>
              {!it.directory ? <span className="muted small">{Math.max(1, Math.round(it.bytes / 1024))}K</span> : null}
            </button>
          ))}
          {!items.length && data ? <div className="muted small">空目录</div> : null}
        </div>
        <div className="file-preview">
          {!preview ? (
            <div className="empty-hint small">选择左侧文件查看预览</div>
          ) : (
            <>
              <div className="preview-head">
                <b>{preview.name}</b>
                <span className="muted small">{preview.kind}</span>
              </div>
              {preview.kind === "image" && previewUrl ? <img className="preview-image" src={previewUrl} alt={preview.name} /> : null}
              {preview.kind === "html" && previewUrl ? (
                <iframe className="preview-frame" title={preview.name} src={previewUrl} sandbox="" />
              ) : null}
              {preview.text ? <pre className="preview-text">{preview.text}</pre> : null}
              {!preview.text && preview.kind !== "image" && preview.kind !== "html" ? (
                <div className="muted small">该类型暂不支持内联预览。</div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function GitTab({ sessionId }: { sessionId: string }) {
  const [summary, setSummary] = useState<any>(null);
  const [patch, setPatch] = useState("");
  const [error, setError] = useState("");
  const [path, setPath] = useState("");

  useEffect(() => {
    apiGet(`/api/workbench/git-summary?session=${encodeURIComponent(sessionId)}`)
      .then(setSummary)
      .catch((e) => setError(errorText(e)));
  }, [sessionId]);

  const showDiff = async (file = "") => {
    setPath(file);
    try {
      const res = await apiGet(
        `/api/workbench/git-diff?session=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(file || ".")}`,
      );
      setPatch(res.patch || "(无 diff)");
    } catch (e) {
      setError(errorText(e));
    }
  };

  if (error) return <div className="error-banner">{error}</div>;
  if (!summary) return <div className="muted">读取 Git 状态中…</div>;
  if (!summary.repo) return <div className="empty-hint small">当前工作目录不是 Git 仓库</div>;
  return (
    <div className="git-tab">
      <div className="git-summary">
        <span className="tag">分支 {summary.branch || "(detached)"}</span>
        <span className="tag">{summary.changes || 0} 个更改</span>
        {summary.ahead || summary.behind ? (
          <span className="tag">
            ↑{summary.ahead || 0} ↓{summary.behind || 0}
          </span>
        ) : null}
        <button className="ghost" onClick={() => void showDiff(path)}>
          刷新 diff
        </button>
      </div>
      <div className="git-changed">
        {(summary.changed || []).map((f: string) => (
          <button key={f} className={`file-row ${path === f ? "active" : ""}`} onClick={() => void showDiff(f)}>
            <span>📝</span>
            <span className="file-name">{f}</span>
          </button>
        ))}
        {!(summary.changed || []).length ? <div className="muted small">工作区干净</div> : null}
      </div>
      {patch ? <pre className="preview-text diff-text">{patch}</pre> : null}
    </div>
  );
}

function TerminalTab({ sessionId }: { sessionId: string }) {
  const [term, setTerm] = useState<any>(null);
  const [output, setOutput] = useState("");
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const preRef = useRef<HTMLPreElement | null>(null);

  const start = async () => {
    setError("");
    try {
      const t = await apiPost("/api/workbench/terminal", { session: sessionId, action: "start" });
      setTerm(t);
      setOutput(t.output || "");
    } catch (e) {
      setError(errorText(e));
    }
  };

  useEffect(() => {
    if (!term?.id) return;
    let cancelled = false;
    let cursor = term.cursor || 0;
    const timer = setInterval(async () => {
      try {
        const res = await apiGet(
          `/api/workbench/terminals?session=${encodeURIComponent(sessionId)}&id=${encodeURIComponent(term.id)}&after=${cursor}`,
        );
        const item = (res.items || [])[0];
        if (!item || cancelled) return;
        if (item.reset) {
          setOutput(item.output || "");
        } else if (item.output) {
          setOutput((prev) => prev + item.output);
        }
        cursor = item.cursor || cursor;
        requestAnimationFrame(() => {
          if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
        });
      } catch {
        // ignore transient poll errors
      }
    }, 700);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [term?.id, sessionId]);

  const sendInput = async (text: string) => {
    if (!term?.id || !text) return;
    try {
      await apiPost("/api/workbench/terminal", { session: sessionId, action: "input", id: term.id, text });
      setInput("");
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <div className="terminal-tab">
      {error ? <div className="error-banner">{error}</div> : null}
      {!term ? (
        <div className="empty-hint small">
          <button className="primary" onClick={() => void start()}>
            打开终端
          </button>
          <div className="muted small">在会话工作目录中启动一个 shell（输出不会发送给模型）</div>
        </div>
      ) : (
        <>
          <pre className="terminal-output" ref={preRef}>
            {output || "终端已启动"}
          </pre>
          <form
            className="terminal-input"
            onSubmit={(e) => {
              e.preventDefault();
              void sendInput(input + "\r");
            }}
          >
            <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="输入命令后回车" />
            <button className="primary" type="submit">
              发送
            </button>
            <button
              className="ghost"
              type="button"
              onClick={() => {
                void apiPost("/api/workbench/terminal", { session: sessionId, action: "close", id: term.id }).catch(() => {});
                setTerm(null);
                setOutput("");
              }}
            >
              关闭
            </button>
          </form>
        </>
      )}
    </div>
  );
}
