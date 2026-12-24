import { memo, useId, useMemo, type RefObject } from "react";
import { useI18n } from "../i18n";
import { changeFilesOf, formatTurnDuration, parseArgs, splitSentFiles, IMAGE_ONLY_TEXT, type Item, type ThinkingSummary, type TurnStats, type TimelineTurn } from "../chat/timeline";
import { Markdown } from "./Markdown";
import { JsonRenderCard, LegacyOpenUICard, type CardActionEvent } from "../jsonrender/JsonRenderCard";
import { StatBadge } from "./ui/StatBadge";
import { TurnStatusHeader } from "./ui/TurnStatusHeader";
import { ChangesRollup } from "./ui/ChangesRollup";

function IconCopy() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.6" />
      <path d="M10.5 5.5V3.6A1.6 1.6 0 0 0 8.9 2H3.6A1.6 1.6 0 0 0 2 3.6v5.3a1.6 1.6 0 0 0 1.6 1.6h1.9" />
    </svg>
  );
}

function IconCheck() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.2 8.4 6.5 11.7 12.8 4.8" />
    </svg>
  );
}

export function IconQuote() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M6.5 6.2H3.4a1.2 1.2 0 0 0-1.2 1.2v2.4a1.2 1.2 0 0 0 1.2 1.2h1.9a1.2 1.2 0 0 0 1.2-1.2V6.2Zm0 0c0-1.9-1-3-2.6-3.4" />
      <path d="M13.8 6.2h-3.1a1.2 1.2 0 0 0-1.2 1.2v2.4a1.2 1.2 0 0 0 1.2 1.2h1.9a1.2 1.2 0 0 0 1.2-1.2V6.2Zm0 0c0-1.9-1-3-2.6-3.4" />
    </svg>
  );
}

function IconRecall() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.5 4.2 2.4 7.3l3.1 3.1" />
      <path d="M2.6 7.3h6.9a4 4 0 0 1 0 8H7.2" />
    </svg>
  );
}

function IconRewind() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2.6 6.2A5.8 5.8 0 1 1 3 10.6" />
      <path d="M2.4 3.2v3.2h3.2" />
      <path d="M8 5.2v3l2 1.2" />
    </svg>
  );
}

function IconBranch() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="4.5" cy="3.5" r="1.7" />
      <circle cx="4.5" cy="12.5" r="1.7" />
      <circle cx="11.5" cy="6.2" r="1.7" />
      <path d="M4.5 5.2v5.6" />
      <path d="M4.5 10.8c0-2.6 7-1.6 7-2.9" />
    </svg>
  );
}

function ThinkingBlock({
  thinking,
  showThinking,
  open,
  onToggle,
}: {
  thinking: ThinkingSummary;
  showThinking: string;
  open: boolean;
  onToggle: () => void;
}) {
  const { t, lang } = useI18n();
  const bodyId = useId();
  if (showThinking === "off") return null;
  return (
    <section className="reasoning">
      <button
        type="button"
        className="reasoning-toggle"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={onToggle}
      >
        <span className="reasoning-chevron" aria-hidden="true">
          {open ? "▾" : "▸"}
        </span>
        <span>
          {thinking.streaming
            ? t("Thinking…")
            : thinking.startedAt != null && thinking.endedAt != null && thinking.endedAt > thinking.startedAt
              ? t("Thought for {duration}", {
                  duration: formatTurnDuration(Math.max(1, Math.round(thinking.endedAt - thinking.startedAt)), lang),
                })
              : t("Thought")}
        </span>
      </button>
      <div
        id={bodyId}
        className={`collapse-panel reasoning-body ${open ? "open" : ""}`}
        aria-hidden={!open}
        inert={!open}
      >
        <div className="collapse-inner">
          {thinking.segments.map((segment, i) => (
            <pre className="reasoning-step" key={i}>
              {segment}
            </pre>
          ))}
          {thinking.streaming && !thinking.segments.length ? (
            <span className="muted small">{t("Thinking…")}</span>
          ) : null}
        </div>
      </div>
    </section>
  );
}

export interface TranscriptProps {
  items: Item[];
  turns: TimelineTurn[];
  summaries: TurnStats[];
  collapsedTurns: Record<string, boolean>;
  disclosures: Record<string, boolean>;
  busy: boolean;
  stopping: boolean;
  showThinking: string;
  olderCursor: string | null;
  loadingOlder: boolean;
  loading: boolean;
  atBottom: boolean;
  sessionId: string;
  ticket: string;
  copiedId: string | null;
  recallingN: number | null;
  branchingId: string | null;
  runningSince: number | null;
  retryNotice?: any;
  transportNotice?: any;
  reconnecting: boolean;
  logRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  onWheel: () => void;
  onTouchStart: () => void;
  onLoadOlder: () => void;
  onJumpToLatest: () => void;
  onToggleTurn: (key: string) => void;
  onToggleDisclosure: (key: string, currentOpen: boolean) => void;
  onRetry: () => void;
  onCopy: (id: string, text: string) => void;
  onQuote: (role: "user" | "assistant", text: string) => void;
  onRecallConfirm: (n: number, text: string) => void;
  onBranch: (itemId: string, turnN: number) => void;
  onOpenFile: (path: string) => void;
  onImagePreview: (src: string) => void;
  onOpenChanges: () => void;
  onOpenRewind: () => void;
  onSuggestion: (text: string) => void;
  onStop: () => void;
  onCardAction: (event: CardActionEvent) => void;
}

/** Memoized transcript subtree: composer typing and popovers never re-render history rows. */
export const Transcript = memo(function Transcript({
  items,
  turns,
  summaries,
  collapsedTurns,
  disclosures,
  busy,
  stopping,
  showThinking,
  olderCursor,
  loadingOlder,
  loading,
  atBottom,
  sessionId,
  ticket,
  copiedId,
  recallingN,
  branchingId,
  runningSince,
  retryNotice,
  transportNotice,
  reconnecting,
  logRef,
  contentRef,
  onScroll,
  onWheel,
  onTouchStart,
  onLoadOlder,
  onJumpToLatest,
  onToggleTurn,
  onToggleDisclosure,
  onRetry,
  onCopy,
  onQuote,
  onRecallConfirm,
  onBranch,
  onOpenFile,
  onImagePreview,
  onOpenChanges,
  onOpenRewind,
  onSuggestion,
  onStop,
  onCardAction,
}: TranscriptProps) {
  const { t, lang } = useI18n();
  const itemPositions = useMemo(() => new Map(items.map((it, i) => [it, i])), [items]);
  const lastTurn = turns[turns.length - 1];
  const thinkingStreaming = Boolean(lastTurn?.thinking?.streaming);
  const runningTool = lastTurn
    ? [...lastTurn.body].reverse().find((it): it is Extract<Item, { kind: "tool" }> => it.kind === "tool" && !it.done)
    : null;
  const streamingText = Boolean(lastTurn?.body.some((it) => it.kind === "assistant" && it.streaming));
  const activityText = stopping
    ? t("Stopping…")
    : thinkingStreaming
      ? t("Thinking…")
      : runningTool
        ? `${t("Tool")} · ${runningTool.name}`
        : t("Working");
  // Quiet while assistant text is streaming (the breathing cursor covers it); show activity on waiting phases.
  const showActivity = (busy || stopping) && !streamingText;

  const disclosureKey = (key: string) => `${sessionId}:${key}`;

  const renderUser = (it: Extract<Item, { kind: "user" }>) => {
    const parsed = splitSentFiles(it.text);
    const showText = parsed.text && !(it.imageCount && parsed.text === IMAGE_ONLY_TEXT);
    return (
      <div className="msg user" key={it.id}>
        {it.queued ? <span className="tag">{t("Sent while the model worked")}</span> : null}
        <div className="bubble user-bubble">
          {it.pictures && it.pictures.length ? (
            <div className="user-images">
              {it.pictures.map((name, i) => {
                const src = /^(blob|data):/.test(name) ? name : `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(name)}&ticket=${encodeURIComponent(ticket)}`;
                return (
                  <button key={i} className="thumb-btn" onClick={() => onImagePreview(src)}>
                    <img src={src} alt="attachment" loading="lazy" />
                  </button>
                );
              })}
            </div>
          ) : null}
          {parsed.files.length ? (
            <div className="sent-files">
              {parsed.files.map((f, i) => (
                <button
                  key={i}
                  className="sent-file"
                  title={f.path || f.name}
                  onClick={() => (f.path ? onOpenFile(f.path) : undefined)}
                >
                  📄 <span className="file-name">{f.name}</span>
                </button>
              ))}
            </div>
          ) : null}
          {showText ? (
            <div className="user-text">
              <Markdown text={parsed.text} onFile={onOpenFile} />
            </div>
          ) : null}
          {!parsed.files.length && !showText && it.imageCount && !(it.pictures && it.pictures.length) ? (
            <div className="muted small">
              {it.imageCount} {t("Images")}
            </div>
          ) : null}
        </div>
        <div className="msg-actions">
          <button
            className={`msg-icon-btn ${copiedId === it.id ? "copied" : ""}`}
            title={copiedId === it.id ? t("Copied") : t("Copy")}
            aria-label={t("Copy")}
            onClick={() => onCopy(it.id, parsed.text || it.text)}
          >
            {copiedId === it.id ? <IconCheck /> : <IconCopy />}
          </button>
          {parsed.text ? (
            <button
              className="msg-icon-btn"
              title={t("Quote")}
              aria-label={t("Quote")}
              onClick={() => onQuote("user", it.text)}
            >
              <IconQuote />
            </button>
          ) : null}
          {it.n !== undefined ? (
            <>
              <button
                className="msg-icon-btn"
                title={t("Recall message and edit")}
                aria-label={t("Recall")}
                disabled={recallingN !== null}
                onClick={() => onRecallConfirm(it.n!, it.text)}
              >
                <IconRecall />
              </button>
              <button
                className="msg-icon-btn"
                title={t("Go back to before this message")}
                aria-label={t("Go back to before this message")}
                onClick={onOpenRewind}
              >
                <IconRewind />
              </button>
            </>
          ) : null}
        </div>
      </div>
    );
  };

  const renderTool = (it: Extract<Item, { kind: "tool" }>) => {
    const args = it.args ?? parseArgs(it.argsText);
    if (it.name === "render_ui") {
      const spec = args && typeof args === "object" ? args.spec : undefined;
      const legacy = typeof args?.openui === "string" ? args.openui : "";
      const title = typeof args?.title === "string" ? args.title : undefined;
      if (spec !== undefined) {
        return (
          <div className="msg ui-msg" key={it.id} data-tool-call-id={it.callId}>
            <JsonRenderCard spec={spec} title={title} onAction={onCardAction} />
          </div>
        );
      }
      if (legacy.trim()) {
        return (
          <div className="msg ui-msg" key={it.id} data-tool-call-id={it.callId}>
            <LegacyOpenUICard source={legacy} title={title} />
          </div>
        );
      }
      if (!args && !it.done) {
        return (
          <div className="tool-pending" key={it.id}>
            {t("Rendering UI card…")}
          </div>
        );
      }
      return (
        <div className="card-fallback" key={it.id}>
          <div className="card-fallback-title">{t("Invalid card arguments; showing raw arguments")}</div>
          <pre>{it.argsText}</pre>
        </div>
      );
    }
    const cmd = args?.command || args?.path || args?.description || "";
    const summary =
      it.name === "bash"
        ? `bash · ${String(cmd).split("\n")[0].slice(0, 120)}`
        : `${it.name}${cmd ? " · " + String(cmd).slice(0, 100) : ""}`;
    const key = disclosureKey(`tool-${it.callId || it.id}`);
    const open = disclosures[key] ?? !it.done;
    const bodyId = `tool-body-${it.id}`;
    return (
      <div className={`tool-details ${it.ok === false ? "failed" : ""}`} key={it.id}>
        <button
          type="button"
          className="tool-details-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => onToggleDisclosure(key, open)}
        >
          <span className="tool-dot">{it.done ? (it.ok === false ? "✕" : "●") : "○"}</span> <span className="tool-summary">{summary}</span>
          {it.status ? <span className="muted small"> · {it.status}</span> : null}
          {it.ok === false ? <StatBadge tone="danger" label={t("Failed tool")} /> : null}
          {it.done && /interrupted|stopped|killed/i.test(String(it.status || ""))
            ? <StatBadge tone="warn" label={t("Interrupted")} /> : null}
        </button>
        <div id={bodyId} className={`collapse-panel tool-details-body ${open ? "open" : ""}`} aria-hidden={!open} inert={!open}>
          <div className="collapse-inner">
            {cmd && it.name === "bash" ? <pre className="tool-cmd">$ {String(args?.command || "")}</pre> : null}
            {cmd && it.name !== "bash" ? <pre className="tool-cmd">{typeof cmd === "string" ? cmd : JSON.stringify(args)}</pre> : null}
            {it.output ? (
              <pre className="tool-output">{it.output}</pre>
            ) : it.done ? (
              <div className="muted small">({t("No output")})</div>
            ) : (
              <div className="muted small">{t("running…")}</div>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderItem = (it: Item, idx: number) => {
    if (it.kind === "user") return renderUser(it);
    if (it.kind === "assistant") {
      let turnN: number | null = null;
      let seenUsers = 0;
      for (let i = 0; i <= idx; i++) {
        const x = items[i];
        if (x.kind === "user") {
          turnN = x.n !== undefined ? x.n : seenUsers;
          seenUsers += 1;
        }
      }
      return (
        <div className="msg assistant" key={it.id}>
          <Markdown
            text={it.text}
            onFile={onOpenFile}
            resolveImage={(path) =>
              /^\.?\/|^[\w.-]+\.[A-Za-z0-9]+$/.test(path) || path.includes("/")
                ? `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}&ticket=${encodeURIComponent(ticket)}`
                : null
            }
          />
          {it.streaming ? <span className="cursor" /> : null}
          {it.cut ? <div className="muted small">{t("Stopped")}</div> : null}
          {!it.streaming && it.text.trim() ? (
            <div className="msg-actions assistant-actions">
              <button
                className={`msg-icon-btn ${copiedId === it.id ? "copied" : ""}`}
                title={copiedId === it.id ? t("Copied") : t("Copy")}
                aria-label={t("Copy")}
                onClick={() => onCopy(it.id, it.text)}
              >
                {copiedId === it.id ? <IconCheck /> : <IconCopy />}
              </button>
              <button
                className="msg-icon-btn"
                title={t("Quote")}
                aria-label={t("Quote")}
                onClick={() => onQuote("assistant", it.text)}
              >
                <IconQuote />
              </button>
              {turnN !== null ? (
                <button
                  className="msg-icon-btn"
                  title={t("Branch conversation from here")}
                  aria-label={t("Branch conversation from here")}
                  disabled={busy || branchingId !== null}
                  onClick={() => void onBranch(it.id, turnN)}
                >
                  <IconBranch />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      );
    }
    if (it.kind === "error") {
      return (
        <div className="msg error-box" key={it.id}>
          <span>{it.text}</span>
          <button type="button" className="mini-btn retry-btn" onClick={onRetry}>
            {t("Retry")}
          </button>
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
    if (it.kind === "changes") {
      return (
        <ChangesRollup key={it.id} files={changeFilesOf([it])} onOpen={onOpenChanges} />
      );
    }
    if (it.kind === "shell") {
      return (
        <details className="tool-details shell" key={it.id} open>
          <summary>
            <span className="tool-dot">$</span> {it.command}
            {it.rc !== undefined ? <span className="muted small"> · exit {it.rc}</span> : null}
          </summary>
          <pre className="tool-output">{it.output || t("No output")}</pre>
        </details>
      );
    }
    if (it.kind === "tool") return renderTool(it);
    return null;
  };

  return (
    <div className="messages-stage">
      <div
        id="log"
        ref={logRef}
        className="messages"
        aria-live="polite"
        onScroll={onScroll}
        onWheel={onWheel}
        onTouchStart={onTouchStart}
      >
        <div className="messages-content" ref={contentRef}>
          {olderCursor ? (
            <button className="ghost small load-older" disabled={loadingOlder} onClick={onLoadOlder}>
              {loadingOlder ? t("Loading…") : t("Load earlier messages")}
            </button>
          ) : null}
          {loading && !items.length ? <div className="empty-hint">{t("Loading conversation…")}</div> : null}
          {!loading && !items.length ? (
            <div className="empty-hint welcome-main-inner">
              <h2>{t("What do you want to work on?")}</h2>
              <p>{t("Your model. Your files. Room to get things done.")}</p>
              <div className="suggestion-chips">
                {[
                  lang === "zh"
                    ? "用一张可操作的卡片展示一个待办清单，带按钮和表单"
                    : "Show an interactive todo list card with buttons and a form",
                  lang === "zh"
                    ? "帮我看看当前工作目录里有什么文件，用卡片展示"
                    : "Look at the files in this working folder and show them in a card",
                  lang === "zh"
                    ? "生成一个带图表的季度数据概览卡片"
                    : "Generate a quarterly data overview card with a chart",
                ].map((s) => (
                  <button key={s} className="chip" onClick={() => onSuggestion(s)}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {turns.map((turn, index) => {
            const isLast = index === turns.length - 1;
            const stats = summaries[index];
            const thinking = turn.thinking;
            const collapsed = Boolean(collapsedTurns[turn.key]);
            const showHeader = Boolean(thinking || turn.body.length || (busy && isLast));
            return (
              <div className="turn-block" key={turn.key}>
                {turn.user ? renderUser(turn.user) : null}
                {showHeader ? (
                  <TurnStatusHeader
                    stats={stats}
                    expanded={!collapsed}
                    onToggle={() => onToggleTurn(turn.key)}
                    runningSince={isLast ? runningSince : null}
                    stopping={stopping}
                  />
                ) : null}
                {!collapsed ? (
                  <>
                    {thinking ? (
                      <ThinkingBlock
                        thinking={thinking}
                        showThinking={showThinking}
                        open={disclosures[disclosureKey(thinking.id)] ?? showThinking === "full"}
                        onToggle={() => onToggleDisclosure(disclosureKey(thinking.id), disclosures[disclosureKey(thinking.id)] ?? showThinking === "full")}
                      />
                    ) : null}
                    {turn.body.map((it) => renderItem(it, itemPositions.get(it) ?? 0))}
                  </>
                ) : null}
              </div>
            );
          })}
          {showActivity ? (
            <div className="working-line" aria-live="polite">
              <span className="spinner" aria-hidden="true" /> {activityText}
            </div>
          ) : null}
          {retryNotice ? (
            <div className="notice-line warn">
              {t("Retrying…")} {retryNotice.reason || ""}
              <button className="mini-btn" onClick={onStop}>
                {t("Stop")}
              </button>
            </div>
          ) : null}
          {transportNotice ? <div className="notice-line">{String(transportNotice.message || t("Reconnecting"))}</div> : null}
          {reconnecting ? <div className="notice-line reconnecting" role="status">{t("Reconnecting")}</div> : null}
        </div>
      </div>
      <button
        type="button"
        className={`jump-latest ${atBottom ? "hidden" : ""}`}
        inert={atBottom}
        aria-hidden={atBottom}
        aria-label={t("Jump to latest")}
        title={t("Jump to latest")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onJumpToLatest}
      >
        ↓ <span>{t("Jump to latest")}</span>
      </button>
    </div>
  );
});


