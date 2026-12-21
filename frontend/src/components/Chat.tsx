import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiGet, apiPost, apiBlob, assetUrl, authHeaders, errorText, ApiClientError } from "../api";
import { Markdown } from "./Markdown";
import { OpenUICard, normalizeOpenUIAction, type OpenUIActionEvent } from "../openui/OpenUICard";

type Item =
  | { kind: "user"; id: string; text: string; pictures?: string[]; queued?: boolean }
  | { kind: "assistant"; id: string; text: string; streaming?: boolean }
  | { kind: "reasoning"; id: string; text: string; streaming?: boolean }
  | {
      kind: "tool";
      id: string;
      callId: string;
      name: string;
      argsText: string;
      args?: any;
      output?: string;
      done?: boolean;
    }
  | { kind: "error"; id: string; text: string }
  | { kind: "notice"; id: string; text: string };

interface Props {
  sessionId: string;
  onSessionMetaChanged?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onTitleChanged?: (title: string) => void;
  onSessionDeleted?: () => void;
}

function parseArgs(text: string): any {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return undefined;
  }
}

function mapHistory(history: any[], sid: string, ticket: string): Item[] {
  const items: Item[] = [];
  history.forEach((h, i) => {
    if (!h || typeof h !== "object") return;
    if (h.type === "user") {
      items.push({
        kind: "user",
        id: `h-user-${i}`,
        text: String(h.text ?? ""),
        pictures: Array.isArray(h.pictures) ? h.pictures.map((p: string) => assetUrl(sid, p, ticket)) : [],
        queued: Boolean(h.queued),
      });
    } else if (h.type === "shared") {
      items.push({ kind: "notice", id: `h-shared-${i}`, text: `共享输出：${h.text || ""}` });
    } else if (h.type === "assistant") {
      items.push({ kind: "assistant", id: `h-assistant-${i}`, text: String(h.text ?? "") });
    } else if (h.type === "thought") {
      items.push({ kind: "reasoning", id: `h-thought-${i}`, text: String(h.text ?? "") });
    } else if (h.type === "render_ui") {
      const args = h.args && typeof h.args === "object" ? h.args : {};
      items.push({
        kind: "tool",
        id: `h-ui-${i}`,
        callId: `h-ui-${i}`,
        name: "render_ui",
        argsText: JSON.stringify(args),
        args,
        output: h.ok ? "UI card submitted for rendering in the user's chat. Continue with your text reply." : "",
        done: Boolean(h.done),
      });
    } else if (h.type === "tool") {
      items.push({
        kind: "tool",
        id: `h-tool-${i}`,
        callId: `h-tool-${i}`,
        name: String(h.name || "tool"),
        argsText: JSON.stringify(h.args || {}),
        args: h.args || {},
        output: String(h.output ?? ""),
        done: Boolean(h.done),
      });
    } else if (h.type === "changes") {
      const files = Array.isArray(h.files) ? h.files.map((f: any) => f.path || f.file || JSON.stringify(f)) : [];
      if (files.length) items.push({ kind: "notice", id: `h-changes-${i}`, text: `修改文件：${files.slice(0, 8).join("、")}${files.length > 8 ? " 等" : ""}` });
    } else if (h.type === "turn_end" && h.status === "error") {
      items.push({ kind: "error", id: `h-error-${i}`, text: String(h.summary || "运行失败") });
    } else if (h.type === "compaction" || h.type === "context_edit" || h.type === "interrupt") {
      const text = h.note || (h.type === "interrupt" ? "已停止" : "");
      if (text) items.push({ kind: "notice", id: `h-note-${i}`, text: String(text) });
    }
  });
  return items;
}

export function Chat({ sessionId, onSessionMetaChanged, onBusyChange, onTitleChanged, onSessionDeleted }: Props) {
  const [items, setItems] = useState<Item[]>([]);
  const [state, setState] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [images, setImages] = useState<{ name: string; mime: string; data: string }[]>([]);
  const [commands, setCommands] = useState<any[]>([]);
  const [showThinking, setShowThinking] = useState(true);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);

  useEffect(() => {
    runningRef.current = running;
    onBusyChange?.(running);
  }, [running, onBusyChange]);

  const scrollToBottom = () => {
    requestAnimationFrame(() => bottomRef.current?.scrollIntoView({ block: "end", behavior: "auto" }));
  };

  const loadSession = useCallback(
    async (id: string) => {
      setLoading(true);
      setError("");
      try {
        const data = await apiGet(`/api/sessions/${encodeURIComponent(id)}?history=recent`);
        setState(data.state);
        const ticket = data.asset_ticket || "";
        setItems(mapHistory(Array.isArray(data.history) ? data.history : [], id, ticket));
        if (data.state?.busy) setRunning(Boolean(data.state.busy));
        scrollToBottom();
      } catch (e) {
        setError(errorText(e));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    abortRef.current?.abort();
    setRunning(false);
    setDraft("");
    setImages([]);
    void loadSession(sessionId);
    apiGet(`/api/commands?session=${encodeURIComponent(sessionId)}`)
      .then((d) => setCommands(Array.isArray(d.commands) ? d.commands : []))
      .catch(() => setCommands([]));
    apiGet(`/api/settings?session=${encodeURIComponent(sessionId)}`)
      .then((d) => {
        const v = d.values?.show_thinking;
        setShowThinking(v !== "off");
      })
      .catch(() => {});
  }, [sessionId, loadSession]);

  useEffect(() => {
    scrollToBottom();
  }, [items.length]);

  const updateSessionState = async (patch: Record<string, any>) => {
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/config`, patch);
      if (res.state) setState(res.state);
      onSessionMetaChanged?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const send = useCallback(
    async (rawText: string, files?: { name: string; mime: string; data: string }[]) => {
      const text = rawText.trim();
      if ((!text && !(files && files.length)) || runningRef.current) return;
      setError("");
      const userItem: Item = {
        kind: "user",
        id: `u-${crypto.randomUUID()}`,
        text: text || "(见图片)",
        pictures: (files || []).map((f) => `data:${f.mime};base64,${f.data}`),
      };
      setItems((prev) => [...prev, userItem]);
      setDraft("");
      setImages([]);
      setRunning(true);
      runningRef.current = true;
      abortRef.current = new AbortController();

      const content: any[] | string =
        files && files.length
          ? [
              ...(text ? [{ type: "text", text }] : []),
              ...files.map((f) => ({
                type: "image",
                source: { type: "data", value: f.data, mimeType: f.mime },
              })),
            ]
          : text;

      let openTextId: string | null = null;
      let sawError: string | null = null;
      try {
        const res = await fetch("/ag-ui", {
          method: "POST",
          headers: authHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({
            threadId: sessionId,
            runId: crypto.randomUUID(),
            protocolVersion: "1.0",
            messages: [{ id: crypto.randomUUID(), role: "user", content }],
            tools: [],
            context: [],
            state: {},
          }),
          signal: abortRef.current.signal,
        });
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          throw new ApiClientError(res.status, body);
        }
        if (!res.body) throw new Error("浏览器不支持流式响应");
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const handleEvent = (ev: any) => {
          if (!ev || typeof ev !== "object") return;
          const t = ev.type;
          if (t === "TEXT_MESSAGE_START") {
            openTextId = ev.messageId;
            setItems((prev) => [...prev, { kind: "assistant", id: ev.messageId, text: "", streaming: true }]);
          } else if (t === "TEXT_MESSAGE_CONTENT") {
            const id = ev.messageId || openTextId;
            if (!id) return;
            setItems((prev) => {
              if (!prev.some((x) => x.id === id)) {
                return [...prev, { kind: "assistant", id, text: String(ev.delta || ""), streaming: true }];
              }
              return prev.map((x) =>
                x.id === id && x.kind === "assistant" ? { ...x, text: x.text + String(ev.delta || "") } : x,
              );
            });
            scrollToBottom();
          } else if (t === "TEXT_MESSAGE_END") {
            const id = ev.messageId || openTextId;
            setItems((prev) => prev.map((x) => (x.id === id && x.kind === "assistant" ? { ...x, streaming: false } : x)));
          } else if (t === "REASONING_START") {
            // span opens; the actual reasoning message start gives the id
          } else if (t === "REASONING_MESSAGE_START") {
            setItems((prev) => [...prev, { kind: "reasoning", id: ev.messageId, text: "", streaming: true }]);
          } else if (t === "REASONING_MESSAGE_CONTENT") {
            setItems((prev) =>
              prev.map((x) =>
                x.id === ev.messageId && x.kind === "reasoning"
                  ? { ...x, text: x.text + String(ev.delta || "") }
                  : x,
              ),
            );
          } else if (t === "REASONING_MESSAGE_END" || t === "REASONING_END") {
            setItems((prev) => prev.map((x) => (x.kind === "reasoning" ? { ...x, streaming: false } : x)));
          } else if (t === "TOOL_CALL_START") {
            setItems((prev) => [
              ...prev,
              {
                kind: "tool",
                id: ev.toolCallId,
                callId: ev.toolCallId,
                name: String(ev.toolCallName || "tool"),
                argsText: "",
                done: false,
              },
            ]);
          } else if (t === "TOOL_CALL_ARGS") {
            setItems((prev) =>
              prev.map((x) => {
                if (x.kind !== "tool" || x.callId !== ev.toolCallId) return x;
                const argsText = x.argsText + String(ev.delta || "");
                return { ...x, argsText, args: parseArgs(argsText) };
              }),
            );
          } else if (t === "TOOL_CALL_END") {
            setItems((prev) =>
              prev.map((x) => (x.kind === "tool" && x.callId === ev.toolCallId ? { ...x, done: true } : x)),
            );
          } else if (t === "TOOL_CALL_RESULT") {
            setItems((prev) =>
              prev.map((x) =>
                x.kind === "tool" && x.callId === ev.toolCallId
                  ? { ...x, output: typeof ev.content === "string" ? ev.content : JSON.stringify(ev.content) }
                  : x,
              ),
            );
          } else if (t === "RUN_ERROR") {
            sawError = String(ev.message || "运行失败");
            setItems((prev) => [...prev, { kind: "error", id: `err-${crypto.randomUUID()}`, text: sawError! }]);
          } else if (t === "RUN_FINISHED") {
            // the stream is about to close; history is reloaded below
          }
        };
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
          let sep: number;
          while ((sep = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            for (const line of block.split("\n")) {
              if (!line.startsWith("data:")) continue;
              const raw = line.slice(5).trim();
              if (!raw) continue;
              try {
                handleEvent(JSON.parse(raw));
              } catch {
                // ignore malformed chunk
              }
            }
          }
        }
      } catch (e) {
        if ((e as any)?.name !== "AbortError") {
          setError(errorText(e));
          setItems((prev) => [
            ...prev,
            { kind: "error", id: `err-${crypto.randomUUID()}`, text: errorText(e) },
          ]);
        }
      } finally {
        setRunning(false);
        runningRef.current = false;
        abortRef.current = null;
        try {
          const data = await apiGet(`/api/sessions/${encodeURIComponent(sessionId)}?history=recent`);
          setState(data.state);
          const ticket = data.asset_ticket || "";
          setItems(mapHistory(Array.isArray(data.history) ? data.history : [], sessionId, ticket));
          if (data.state?.title) onTitleChanged?.(data.state.title);
        } catch {
          // keep the streamed timeline if reload failed
        }
        onSessionMetaChanged?.();
        scrollToBottom();
      }
    },
    [sessionId, onSessionMetaChanged, onTitleChanged],
  );

  const stop = async () => {
    try {
      await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, {});
    } catch (e) {
      setError(errorText(e));
    }
  };

  const onOpenUIAction = (event: OpenUIActionEvent) => {
    const action = normalizeOpenUIAction(event);
    if (action.openUrl) window.open(action.openUrl, "_blank", "noopener,noreferrer");
    if (action.send) void send(action.send);
  };

  const onPickImages = async (list: FileList | null) => {
    if (!list) return;
    const next = [...images];
    for (const file of Array.from(list).slice(0, 4)) {
      if (!file.type.startsWith("image/") || file.size > 4 * 1024 * 1024) continue;
      const data = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result).split(",", 2)[1] || "");
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(file);
      });
      next.push({ name: file.name, mime: file.type, data });
    }
    setImages(next.slice(0, 4));
  };

  const exportSession = async (fmt: "html" | "md") => {
    try {
      const blob = await apiBlob(`/api/sessions/${encodeURIComponent(sessionId)}/export?format=${fmt}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `freehand-${sessionId}.${fmt}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const action = async (name: string, body: any = {}) => {
    try {
      await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/${name}`, body);
      if (name === "delete") {
        onSessionMetaChanged?.();
        onSessionDeleted?.();
        return;
      }
      await loadSession(sessionId);
      onSessionMetaChanged?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const slashMenu = useMemo(() => {
    if (!draft.startsWith("/")) return [];
    const q = draft.slice(1).split(/\s/)[0].toLowerCase();
    return commands.filter((c) => (c.name || "").toLowerCase().startsWith(q)).slice(0, 8);
  }, [draft, commands]);

  const renderItem = (it: Item, idx: number) => {
    if (it.kind === "user") {
      return (
        <div className="msg user" key={it.id}>
          <div className="bubble user-bubble">
            <div className="user-text">{it.text}</div>
            {it.pictures?.length ? (
              <div className="user-images">
                {it.pictures.map((src, i) => (
                  <img key={i} src={src} alt="attachment" />
                ))}
              </div>
            ) : null}
          </div>
        </div>
      );
    }
    if (it.kind === "assistant") {
      return (
        <div className="msg assistant" key={it.id}>
          <Markdown text={it.text} />
          {it.streaming ? <span className="cursor" /> : null}
        </div>
      );
    }
    if (it.kind === "reasoning") {
      return (
        <details className="reasoning" key={it.id} open={Boolean(it.streaming) || showThinking === false ? undefined : undefined}>
          <summary>思考过程{it.streaming ? "（进行中）" : ""}</summary>
          <pre>{it.text}</pre>
        </details>
      );
    }
    if (it.kind === "error") {
      return (
        <div className="msg error-box" key={it.id}>
          {it.text}
        </div>
      );
    }
    if (it.kind === "notice") {
      return (
        <div className="notice-line" key={it.id}>
          {it.text}
        </div>
      );
    }
    if (it.kind === "tool") {
      const args = it.args ?? parseArgs(it.argsText);
      if (it.name === "render_ui") {
        const lang = typeof args?.openui === "string" ? args.openui : "";
        const title = typeof args?.title === "string" ? args.title : undefined;
        if (lang) {
          return (
            <div className="msg ui-msg" key={it.id} data-tool-call-id={it.callId}>
              <OpenUICard lang={lang} title={title} onAction={onOpenUIAction} />
            </div>
          );
        }
        if (!it.done) {
          return (
            <div className="tool-pending" key={it.id}>
              正在生成界面卡片…
            </div>
          );
        }
        return (
          <div className="card-fallback" key={it.id}>
            <div className="card-fallback-title">卡片参数无效，显示原始参数</div>
            <pre>{it.argsText}</pre>
          </div>
        );
      }
      const cmd = args?.command || args?.path || args?.description || "";
      const summary = it.name === "bash" ? `bash · ${String(cmd).split("\n")[0].slice(0, 120)}` : `${it.name}${cmd ? " · " + String(cmd).slice(0, 100) : ""}`;
      return (
        <details className="tool-details" key={it.id}>
          <summary>
            <span className="tool-dot">{it.done ? "●" : "○"}</span> {summary}
          </summary>
          {cmd ? <pre className="tool-cmd">$ {String(args?.command || args?.path || "")}</pre> : null}
          {it.output ? <pre className="tool-output">{it.output}</pre> : <div className="muted">运行中…</div>}
        </details>
      );
    }
    return null;
  };

  return (
    <div className="chat-panel">
      <div className="session-toolbar">
        <div className="session-title">
          {state?.title || "新对话"}
          {state?.busy ? <span className="busy-dot" title="运行中" /> : null}
        </div>
        <div className="toolbar-actions">
          <label className="model-select">
            模型
            <input
              defaultValue={state?.model || ""}
              key={`model-${state?.model || ""}`}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v && v !== state?.model) void updateSessionState({ key: "model", value: v });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.target as HTMLInputElement).blur();
              }}
            />
          </label>
          <label className="effort-select">
            推理
            <select
              value={state?.reasoning_effort || ""}
              onChange={(e) => void updateSessionState({ key: "reasoning_effort", value: e.target.value })}
            >
              {(state?.efforts?.length ? state.efforts : ["low", "medium", "high"]).map((eff: string) => (
                <option key={eff} value={eff}>
                  {eff}
                </option>
              ))}
            </select>
          </label>
          <button className="ghost" onClick={() => void exportSession("html")} title="导出 HTML">
            导出
          </button>
          <button
            className="ghost"
            onClick={() => {
              const title = window.prompt("重命名对话", state?.title || "");
              if (title && title.trim()) void action("title", { title: title.trim() });
            }}
          >
            重命名
          </button>
          <button
            className="ghost"
            onClick={() => void action("flag", { name: "pinned", on: !state?.pinned })}
            title={state?.pinned ? "取消置顶" : "置顶对话"}
          >
            {state?.pinned ? "取消置顶" : "置顶"}
          </button>
          <button
            className="ghost"
            onClick={() => void action("flag", { name: "archived", on: !state?.archived })}
            title={state?.archived ? "取消归档" : "归档对话"}
          >
            {state?.archived ? "取消归档" : "归档"}
          </button>
          <button
            className="ghost"
            onClick={() => {
              if (window.confirm("撤销上一轮对话并回退到上一轮之前？")) void action("undo");
            }}
            title="撤销上一轮"
          >
            撤销
          </button>
          <button
            className="ghost danger"
            onClick={() => {
              if (window.confirm("删除这个对话？")) void action("delete");
            }}
          >
            删除
          </button>
        </div>
      </div>
      {error ? <div className="error-banner">{error}</div> : null}
      <div className="messages" aria-live="polite">
        {loading && !items.length ? <div className="empty-hint">加载对话中…</div> : null}
        {!loading && !items.length ? (
          <div className="empty-hint">
            <h2>今天想做点什么？</h2>
            <p>FreeHand 可以直接执行命令、读写文件，也可以在对话里用可操作的 UI 卡片展示结果。</p>
            <div className="suggestion-chips">
              {[
                "用一张可操作的卡片展示一个待办清单，带按钮和表单",
                "帮我看看当前工作目录里有什么文件，用卡片展示",
                "生成一个带图表的季度数据概览卡片",
              ].map((s) => (
                <button key={s} className="chip" onClick={() => void send(s)}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {items.map(renderItem)}
        <div ref={bottomRef} />
      </div>
      <div className="composer-wrap">
        {slashMenu.length ? (
          <div className="slash-menu">
            {slashMenu.map((c) => (
              <button
                key={c.name}
                onClick={() => setDraft(`/${c.name} `)}
                title={c.description}
              >
                <b>/{c.name}</b> <span>{c.description}</span>
              </button>
            ))}
          </div>
        ) : null}
        {images.length ? (
          <div className="pending-images">
            {images.map((img, i) => (
              <div className="pending-image" key={i}>
                <img src={`data:${img.mime};base64,${img.data}`} alt={img.name} />
                <button onClick={() => setImages(images.filter((_, j) => j !== i))}>×</button>
              </div>
            ))}
          </div>
        ) : null}
        <div className="composer">
          <label className="attach-btn" title="添加图片">
            +
            <input
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                void onPickImages(e.target.files);
                e.target.value = "";
              }}
            />
          </label>
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="输入消息，/ 查看命令…"
            rows={1}
            disabled={running}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(draft, images);
              }
            }}
          />
          {running ? (
            <button className="primary stop" onClick={() => void stop()}>
              停止
            </button>
          ) : (
            <button className="primary" disabled={!draft.trim() && !images.length} onClick={() => void send(draft, images)}>
              发送
            </button>
          )}
        </div>
        <div className="composer-hint">
          Enter 发送 · Shift+Enter 换行 · 当前模型 {state?.model || "—"} · 上下文 {state?.context_tokens ? `${state.context_tokens} tokens` : "—"}
        </div>
      </div>
    </div>
  );
}
