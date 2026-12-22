import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { apiBlob, apiGet, apiPost, assetUrl, authHeaders, errorText, ApiClientError, saveBlob } from "../api";
import { Markdown } from "./Markdown";
import { JsonRenderCard, LegacyOpenUICard, normalizeCardAction, type CardActionEvent } from "../jsonrender/JsonRenderCard";
import { Modal } from "./Modal";
import { useI18n } from "../i18n";
import { UsagePopover, liveParts } from "./usage";
import { useDictation } from "./dictation";
import { BotAvatar } from "./BotAvatar";

type Item =
  | {
      kind: "user";
      id: string;
      text: string;
      pictures?: string[];
      imageCount?: number;
      queued?: boolean;
      n?: number;
    }
  | { kind: "assistant"; id: string; text: string; streaming?: boolean; cut?: boolean }
  | { kind: "reasoning"; id: string; text: string; streaming?: boolean }
  | {
      kind: "tool";
      id: string;
      callId: string;
      name: string;
      argsText: string;
      args?: any;
      output?: string;
      ok?: boolean;
      status?: string;
      done?: boolean;
    }
  | { kind: "error"; id: string; text: string }
  | { kind: "notice"; id: string; text: string }
  | { kind: "changes"; id: string; files: any[]; commit?: string; to?: string }
  | { kind: "shell"; id: string; command: string; output: string; rc?: number };

interface Props {
  sessionId: string;
  bot?: any;
  sessionMeta?: any;
  onOpenPrimary?: () => void;
  sidebarCollapsed?: boolean;
  onExpandSidebar?: () => void;
  workbenchActive?: boolean;
  onToggleWorkbench?: () => void;
  isWide?: boolean;
  onSessionMetaChanged?: () => void;
  onBotsChanged?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onTitleChanged?: () => void;
  onSessionDeleted?: () => void;
  onOpenSettings?: () => void;
  settingsValues?: any;
}

interface FileRef {
  name: string;
  path?: string;
  text?: string;
}

const IMAGE_ONLY_TEXT = "(see the image)";
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

/** A four-point sparkle in a gradient, the mark of the model picker; the gradient id must be unique in the page. */
function ModelSpark() {
  return (
    <svg className="model-spark" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <defs>
        <linearGradient id="model-spark-gradient" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#8b9cff" />
          <stop offset="0.55" stopColor="#5ad1c4" />
          <stop offset="1" stopColor="#f2a65a" />
        </linearGradient>
      </defs>
      <path
        fill="url(#model-spark-gradient)"
        d="M8 1.2c.5 3.6 3.2 6.3 6.8 6.8-3.6.5-6.3 3.2-6.8 6.8C7.5 11.2 4.8 8.5 1.2 8 4.8 7.5 7.5 4.8 8 1.2Z"
      />
    </svg>
  );
}

/** A gauge whose needle shows where the reasoning effort sits among the model's options (none set: it rests). */
function EffortGauge({ frac }: { frac: number | null }) {
  const angle = frac === null ? -60 : -60 + 120 * Math.min(Math.max(frac, 0), 1);
  return (
    <svg className="effort-gauge" viewBox="0 0 14 14" width="13" height="13" aria-hidden="true">
      <path d="M2.6 10.2a5 5 0 0 1 8.8 0" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <line x1="7" y1="9.6" x2="7" y2="5.4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"
        transform={`rotate(${angle} 7 9.6)`} />
    </svg>
  );
}

function ShieldIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path
        d="M8 1.6 13 3.5v4.1c0 3.3-2.1 5.8-5 6.9-2.9-1.1-5-3.6-5-6.9V3.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinejoin="round"
      />
      <path d="m5.7 8 1.6 1.6 3-3.1" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"
        strokeLinejoin="round" />
    </svg>
  );
}

function MicIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <rect x="5.6" y="1.8" width="4.8" height="7.4" rx="2.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M3.4 7.6a4.6 4.6 0 0 0 9.2 0M8 12.2v2.3" fill="none" stroke="currentColor" strokeWidth="1.4"
        strokeLinecap="round" />
    </svg>
  );
}

/** The send mark: a sound-wave pulse, as the reference input shows it. */
function WaveIcon() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
      <path
        d="M3.2 8.2v3.6M6.6 5.6v8.8M10 3.2v13.6M13.4 5.6v8.8M16.8 8.2v3.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function StopIcon() {
  return (
    <svg viewBox="0 0 20 20" width="20" height="20" aria-hidden="true">
      <rect x="5" y="5" width="10" height="10" rx="1.8" fill="currentColor" />
    </svg>
  );
}

function parseArgs(text: string): any {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return undefined;
  }
}

function quotePath(path: string): string {
  return JSON.stringify(path);
}

function withFiles(text: string, files: FileRef[]): string {
  const blocks = files.map((f) => {
    if (f.path) return quotePath(f.path);
    const longest = Math.max(2, ...[...(f.text || "").matchAll(/`+/g)].map((m) => m[0].length));
    const fence = "`".repeat(longest + 1);
    const ext = (f.name.match(/\.(\w+)$/) || [])[1] || "";
    return `${f.name}:\n${fence}${ext.toLowerCase()}\n${(f.text || "").replace(/\n$/, "")}\n${fence}`;
  });
  return [text, ...blocks].filter(Boolean).join("\n\n");
}

function looksLikePath(token: string): boolean {
  return (
    /^(\/|~\/|[A-Za-z]:[\\/])/.test(token) ||
    /^\.{1,2}[\\/]/.test(token) ||
    /^file:/i.test(token)
  );
}

function unquotePath(token: string): string {
  const trimmed = token.trim();
  if (trimmed.startsWith('"')) {
    try {
      const v = JSON.parse(trimmed);
      if (typeof v === "string") return v;
    } catch {
      // not JSON
    }
  }
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed.slice(1, -1);
  return trimmed;
}

function splitSentFiles(text: string): { text: string; files: FileRef[] } {
  const raw = String(text || "");
  if (!raw) return { text: "", files: [] };
  const chunks = raw.split(/(\r?\n[ \t]*\r?\n)/);
  const files: FileRef[] = [];
  let inFence = false;
  for (let i = 0; i < chunks.length; i += 2) {
    let block = chunks[i];
    if (!block || inFence) continue;
    const lines = block.split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (m) {
        if (!inFence) inFence = true;
        else if (m[1][0] === "```"[0] || m[2].trim() === "") {
          // fence tracking simplified below
        }
      }
    }
    inFence = false;
    // A block that is a single path (quoted or absolute).
    const trimmed = block.trim();
    if (trimmed && !/\n/.test(trimmed)) {
      const candidate = unquotePath(trimmed);
      if (looksLikePath(candidate) && candidate.length < 1000) {
        const name = candidate.split(/[\\/]/).filter(Boolean).pop() || candidate;
        files.push({ name, path: candidate });
        chunks[i] = "";
        if (i > 0) chunks[i - 1] = "";
        else if (i + 1 < chunks.length) chunks[i + 1] = "";
        continue;
      }
    }
    // A block of one or more path tokens (drag references pasted together).
    if (trimmed && !trimmed.includes("```")) {
      const tokens = trimmed.split(/\s+/).filter(Boolean);
      if (tokens.length && tokens.every((tok) => looksLikePath(unquotePath(tok)))) {
        const refs = tokens.map((tok) => {
          const p = unquotePath(tok);
          return { name: p.split(/[\\/]/).filter(Boolean).pop() || p, path: p };
        });
        files.push(...refs);
        chunks[i] = "";
        if (i > 0) chunks[i - 1] = "";
        else if (i + 1 < chunks.length) chunks[i + 1] = "";
        continue;
      }
    }
    // A fenced file content block written by the composer.
    const fm = trimmed.match(/^([^\n]{1,300}):\n(`{2,}|~{2,})[\w-]*\n([\s\S]*?)\n\2$/);
    if (fm) {
      files.push({ name: fm[1], text: fm[3] });
      // Keep content readable as markdown code; do not strip.
    }
  }
  return { text: files.length ? chunks.join("").trim() : raw, files };
}

function mapHistory(history: any[], sessionId: string, ticket: string, prefix = "h"): Item[] {
  const items: Item[] = [];
  history.forEach((h, i) => {
    if (!h || typeof h !== "object") return;
    if (h.type === "user") {
      items.push({
        kind: "user",
        id: `${prefix}-user-${i}`,
        text: String(h.text ?? ""),
        pictures: Array.isArray(h.pictures) ? h.pictures.map((p: string) => String(p)) : [],
        imageCount: Number(h.images || 0),
        queued: Boolean(h.queued),
        n: typeof h.n === "number" ? h.n : undefined,
      });
    } else if (h.type === "shared") {
      items.push({ kind: "notice", id: `${prefix}-shared-${i}`, text: String(h.text || "") });
    } else if (h.type === "assistant") {
      items.push({ kind: "assistant", id: `${prefix}-assistant-${i}`, text: String(h.text ?? ""), cut: Boolean(h.cut) });
    } else if (h.type === "thought") {
      items.push({ kind: "reasoning", id: `${prefix}-thought-${i}`, text: String(h.text ?? "") });
    } else if (h.type === "finish") {
      if (h.summary) items.push({ kind: "notice", id: `${prefix}-finish-${i}`, text: String(h.summary) });
    } else if (h.type === "render_ui") {
      const args = h.args && typeof h.args === "object" ? h.args : {};
      items.push({
        kind: "tool",
        id: `${prefix}-ui-${i}`,
        callId: `${prefix}-ui-${i}`,
        name: "render_ui",
        argsText: JSON.stringify(args),
        args,
        output: h.ok ? "UI card submitted for rendering in the user's chat." : "render_ui failed",
        ok: Boolean(h.ok),
        done: Boolean(h.done),
      });
    } else if (h.type === "tool") {
      items.push({
        kind: "tool",
        id: `${prefix}-tool-${i}`,
        callId: `${prefix}-tool-${i}`,
        name: String(h.name || "tool"),
        argsText: JSON.stringify(h.args || {}),
        args: h.args || {},
        output: String(h.output ?? ""),
        ok: h.ok !== false,
        status: String(h.status || ""),
        done: Boolean(h.done),
      });
    } else if (h.type === "changes") {
      const files = Array.isArray(h.files) ? h.files : [];
      if (files.length) items.push({ kind: "changes", id: `${prefix}-changes-${i}`, files, commit: h.commit, to: h.to });
    } else if (h.type === "turn_end" && h.status === "error") {
      items.push({ kind: "error", id: `${prefix}-error-${i}`, text: String(h.summary || "The run failed.") });
    } else if (h.type === "turn_end" && h.status === "stopped_refusal") {
      items.push({ kind: "notice", id: `${prefix}-refusal-${i}`, text: "The model refused this request." });
    } else if (h.type === "compaction" || h.type === "context_edit") {
      const text = h.note || h.text || "";
      if (text) items.push({ kind: "notice", id: `${prefix}-note-${i}`, text: String(text) });
    } else if (h.type === "interrupt") {
      items.push({ kind: "notice", id: `${prefix}-interrupt-${i}`, text: "Stopped" });
    }
  });
  return items;
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${s}s`;
}

const LOCAL_COMMANDS: [string, string][] = [
  ["/new", "start a new session in this folder"],
  ["/model", "switch the model"],
  ["/effort", "reasoning effort"],
  ["/diff", "what the files changed since your last message"],
  ["/undo", "put the files back as they were before your last message"],
  ["/rewind", "go back to before one of your messages"],
  ["/context", "look inside the model's context"],
  ["/rename", "give this session a title"],
  ["/export", "save this session as a web page"],
  ["/copy", "copy the model's last reply"],
  ["/pin", "pin this session to the top of its project, or unpin it"],
  ["/archive", "archive this session (search still finds it)"],
  ["/mcp", "MCP servers"],
  ["/skills", "the skills a session here is told about"],
  ["/login", "sign in, or add an API key"],
  ["/settings", "theme, notifications and the rest"],
  ["/help", "keys and commands"],
];

export function Chat({
  sessionId,
  bot,
  sessionMeta,
  onOpenPrimary,
  sidebarCollapsed = false,
  onExpandSidebar,
  workbenchActive = false,
  onToggleWorkbench,
  isWide = true,
  onSessionMetaChanged,
  onBotsChanged,
  onBusyChange,
  onTitleChanged,
  onSessionDeleted,
  onOpenSettings,
  settingsValues,
}: Props) {
  const { t, lang } = useI18n();
  const [items, setItems] = useState<Item[]>([]);
  const [state, setState] = useState<any>(null);
  const [ticket, setTicket] = useState("");
  const [ticketExpires, setTicketExpires] = useState(0);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [images, setImages] = useState<{ name: string; mime: string; data: string; size: number; url: string }[]>([]);
  const [files, setFiles] = useState<FileRef[]>([]);
  const [commands, setCommands] = useState<any[]>([]);
  const [showThinking, setShowThinking] = useState<string>(() => settingsValues?.show_thinking || "full");
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [changesOpen, setChangesOpen] = useState(false);
  const [rewindOpen, setRewindOpen] = useState(false);
  const [imagePreview, setImagePreview] = useState<string | null>(null);
  const [statsOpen, setStatsOpen] = useState(false);
  const closeStats = useCallback(() => setStatsOpen(false), []);
  const [suggestion, setSuggestion] = useState("");
  const [popup, setPopup] = useState<
    { key: string; detail?: string; message?: boolean; run?: () => void }[]
  >([]);
  const [popupAt, setPopupAt] = useState(0);
  const [filePopup, setFilePopup] = useState<string[]>([]);
  const [historyNav, setHistoryNav] = useState<{ list: string[]; at: number }>({ list: [], at: -1 });
  const [modelMeta, setModelMeta] = useState<any>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const ownStreamRef = useRef(false);
  const ticketRef = useRef("");
  const stateRef = useRef<any>(null);
  const draftRef = useRef("");
  const imagesRef = useRef(images);
  const filesRef = useRef(files);
  const suggestionJobRef = useRef<{ turn: string; requested: boolean; cancelled: boolean; text: string } | null>(null);
  const suggestionTimerRef = useRef<number | null>(null);
  const fileQueryRef = useRef(0);
  const loadedDraftSessionRef = useRef<string | null>(null);
  const pendingInputRef = useRef("");
  const loaded = useRef(false);
  const callbacksRef = useRef({ onSessionMetaChanged, onTitleChanged, onSessionDeleted });
  useEffect(() => {
    callbacksRef.current = { onSessionMetaChanged, onTitleChanged, onSessionDeleted };
  });

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);
  useEffect(() => {
    imagesRef.current = images;
  }, [images]);
  useEffect(() => {
    filesRef.current = files;
  }, [files]);
  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  useEffect(() => {
    ticketRef.current = ticket;
  }, [ticket]);

  useEffect(() => {
    runningRef.current = running;
    onBusyChange?.(running);
  }, [running, onBusyChange]);

  // The box is as tall as its text, whoever set it: typing, the history keys, a rewind, a message sent.
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [draft]);

  // Dictation rebuilds the tail of the draft as the recognizer hears more, on top of the text it began with.
  const heardBaseRef = useRef("");
  const cancelDictationRef = useRef<() => void>(() => {});
  const dictation = useDictation(
    lang,
    t,
    (heard) => {
      const base = heardBaseRef.current;
      setDraft(base + (base && heard && !/\s$/.test(base) ? " " : "") + heard);
      setHistoryNav((prev) => ({ ...prev, at: -1 }));
      cancelSuggestion();
    },
    (message) => setError(message),
  );
  useEffect(() => {
    cancelDictationRef.current = dictation.cancel;
  }, [dictation.cancel]);

  useEffect(() => {
    if (settingsValues?.show_thinking) setShowThinking(settingsValues.show_thinking);
  }, [settingsValues]);

  const scrollToBottom = () => {
    requestAnimationFrame(() => bottomRef.current?.scrollIntoView({ block: "end", behavior: "auto" }));
  };

  useEffect(() => {
    async function refreshTicket(held: string, id: string) {
      try {
        const scope = encodeURIComponent(`/api/sessions/${id}/`);
        const data = await apiGet(`/api/ticket?scope=${scope}&held=${encodeURIComponent(held)}`);
        if (sessionId !== id) return;
        setTicket(data.ticket);
        setTicketExpires(Date.now() + Number(data.expires_in || 0) * 1000);
      } catch {
        // next load retries
      }
    }
    if (!ticketExpires) return;
    const delay = Math.max(1000, (ticketExpires - Date.now()) * 0.5);
    const timer = setTimeout(() => {
      if (ticket) void refreshTicket(ticket, sessionId);
    }, delay);
    return () => clearTimeout(timer);
  }, [ticket, ticketExpires, sessionId]);

  const loadSession = useCallback(
    async (id: string) => {
      setLoading(true);
      setError("");
      try {
        const data = await apiGet(`/api/sessions/${encodeURIComponent(id)}?history=recent`);
        if (sessionId !== id) return;
        setState(data.state);
        const nextTicket = data.asset_ticket || "";
        setTicket(nextTicket);
        ticketRef.current = nextTicket;
        setTicketExpires(Date.now() + Number(data.asset_ticket_expires_in || 0) * 1000);
        setItems(mapHistory(Array.isArray(data.history) ? data.history : [], id, nextTicket));
        setOlderCursor(data.older || null);
        if (data.state?.busy) setRunning(Boolean(data.state.busy));
        loaded.current = true;
        scrollToBottom();
      } catch (e) {
        if (sessionId !== id) return;
        setError(errorText(e));
      } finally {
        if (sessionId === id) setLoading(false);
      }
    },
    [sessionId],
  );

  useEffect(() => {
    abortRef.current?.abort();
    ownStreamRef.current = false;
    setRunning(false);
    setError("");
    setItems([]);
    setState(null);
    setOlderCursor(null);
    setMenuOpen(false);
    setPopup([]);
    setFilePopup([]);
    setSuggestion("");
    setModelMeta(null);
    loaded.current = false;
    // draft restore for this session
    try {
      const drafts = JSON.parse(localStorage.getItem("freehand.drafts") || "{}");
      setDraft(typeof drafts[sessionId] === "string" ? drafts[sessionId] : "");
    } catch {
      setDraft("");
    }
    loadedDraftSessionRef.current = sessionId;
    setImages([]);
    setFiles([]);
    void loadSession(sessionId);
    apiGet(`/api/commands?session=${encodeURIComponent(sessionId)}`)
      .then((d) => setCommands(Array.isArray(d.commands) ? d.commands : []))
      .catch(() => setCommands([]));
    apiGet(`/api/settings?session=${encodeURIComponent(sessionId)}`)
      .then((d) => {
        if (d.values?.show_thinking) setShowThinking(d.values.show_thinking);
      })
      .catch(() => {});
  }, [sessionId, loadSession]);

  useEffect(() => {
    if (loadedDraftSessionRef.current !== sessionId) return;
    try {
      const drafts = JSON.parse(localStorage.getItem("freehand.drafts") || "{}");
      if (draft) drafts[sessionId] = draft;
      else delete drafts[sessionId];
      localStorage.setItem("freehand.drafts", JSON.stringify(drafts));
    } catch {
      // storage disabled
    }
  }, [draft, sessionId]);

  useEffect(() => {
    scrollToBottom();
  }, [items.length]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [menuOpen]);

  // Live session events (queue changes, titles, work in another tab/window, completion).
  useEffect(() => {
    let es: EventSource | null = null;
    let cancelled = false;
    let reloadTimer = 0;
    let sseTextId: string | null = null;
    let sseReasoningId: string | null = null;
    let sseToolCount = 0;
    const scheduleReload = (delay = 180) => {
      clearTimeout(reloadTimer);
      reloadTimer = window.setTimeout(() => {
        if (!cancelled && !ownStreamRef.current) void loadSession(sessionId);
      }, delay);
    };
    const closeText = () => {
      if (sseTextId) {
        const id = sseTextId;
        setItems((prev) => prev.map((x) => (x.id === id && x.kind === "assistant" ? { ...x, streaming: false } : x)));
      }
      sseTextId = null;
    };
    const closeReasoning = () => {
      if (sseReasoningId) {
        const id = sseReasoningId;
        setItems((prev) => prev.map((x) => (x.id === id && x.kind === "reasoning" ? { ...x, streaming: false } : x)));
      }
      sseReasoningId = null;
    };
    const connect = async () => {
      try {
        const scope = encodeURIComponent(`/api/sessions/${sessionId}/`);
        const data = await apiGet(`/api/ticket?scope=${scope}`);
        if (cancelled) return;
        es = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events?ticket=${encodeURIComponent(data.ticket)}`);
        es.onmessage = (event) => {
          let ev: any;
          try {
            ev = JSON.parse(event.data);
          } catch {
            return;
          }
          if (!ev || typeof ev !== "object") return;
          if (ev.state) {
            setState((prev: any) => ({ ...prev, ...ev.state }));
          }
          const own = ownStreamRef.current;
          const type = ev.type;
          if (type === "title") {
            setState((prev: any) => (prev ? { ...prev, title: ev.title } : prev));
            callbacksRef.current.onTitleChanged?.();
          } else if (type === "flags") {
            callbacksRef.current.onSessionMetaChanged?.();
          } else if (type === "deleted") {
            callbacksRef.current.onSessionDeleted?.();
          } else if (type === "queue_changed" || type === "unqueued") {
            callbacksRef.current.onSessionMetaChanged?.();
          } else if (type === "returned" && Array.isArray(ev.texts) && ev.texts.length) {
            setItems((prev) => [
              ...prev,
              { kind: "notice", id: `ret-${crypto.randomUUID()}`, text: `Queued messages were not sent: ${ev.texts.join(", ")}` },
            ]);
          } else if (type === "suggestion") {
            const job = suggestionJobRef.current;
            if (ev.status === "ready" && ev.text && job && job.turn === ev.turn && !job.cancelled) {
              job.text = ev.text;
              setSuggestion(ev.text);
            }
          } else if (type === "user") {
            if (!own) scheduleReload();
            callbacksRef.current.onSessionMetaChanged?.();
          } else if (type === "idle" || type === "turn_end") {
            if (!own) {
              closeText();
              closeReasoning();
              if (type === "turn_end" && ev.status === "error" && ev.summary) {
                setItems((prev) => [
                  ...prev,
                  { kind: "error", id: `err-${crypto.randomUUID()}`, text: String(ev.summary) },
                ]);
              }
              scheduleReload();
            }
            callbacksRef.current.onSessionMetaChanged?.();
          } else if (type === "text" && !own) {
            const delta = String(ev.delta || "");
            if (!delta) return;
            closeReasoning();
            if (!sseTextId) {
              sseTextId = `sse-assistant-${crypto.randomUUID()}`;
              const id = sseTextId;
              setItems((prev) => [...prev, { kind: "assistant", id, text: delta, streaming: true }]);
            } else {
              const id = sseTextId;
              setItems((prev) =>
                prev.map((x) => (x.id === id && x.kind === "assistant" ? { ...x, text: x.text + delta } : x)),
              );
            }
          } else if (type === "reasoning" && !own) {
            const delta = String(ev.delta || "");
            if (!delta) return;
            closeText();
            if (!sseReasoningId) {
              sseReasoningId = `sse-reasoning-${crypto.randomUUID()}`;
              const id = sseReasoningId;
              setItems((prev) => [...prev, { kind: "reasoning", id, text: delta, streaming: true }]);
            } else {
              const id = sseReasoningId;
              setItems((prev) =>
                prev.map((x) => (x.id === id && x.kind === "reasoning" ? { ...x, text: x.text + delta } : x)),
              );
            }
          } else if ((type === "block_end" || type === "model_call") && !own) {
            closeText();
            closeReasoning();
          } else if (type === "tool_start" && !own) {
            closeText();
            closeReasoning();
            const callId = `sse-tool-${++sseToolCount}`;
            setItems((prev) => [
              ...prev,
              {
                kind: "tool",
                id: callId,
                callId,
                name: String(ev.name || "tool"),
                argsText: JSON.stringify(ev.args || {}),
                args: ev.args || {},
                done: false,
              },
            ]);
          } else if (type === "tool_end" && !own) {
            setItems((prev) => {
              for (let i = prev.length - 1; i >= 0; i--) {
                const x = prev[i];
                if (x.kind === "tool" && !x.done && x.name === ev.name) {
                  const next = [...prev];
                  next[i] = {
                    ...x,
                    done: true,
                    output: String(ev.output ?? ""),
                    ok: ev.ok !== false,
                    status: String(ev.status || ""),
                  };
                  return next;
                }
              }
              return prev;
            });
          } else if (type === "external" && !own) {
            scheduleReload(60);
          } else if (type === "changes" && !own) {
            scheduleReload(300);
          }
        };
        es.onerror = () => {
          // EventSource reconnects on its own.
        };
      } catch {
        // without a ticket the page still works through explicit reloads
      }
    };
    void connect();
    return () => {
      cancelled = true;
      clearTimeout(reloadTimer);
      es?.close();
    };
  }, [sessionId, loadSession]);

  const updateSessionState = async (patch: Record<string, any>) => {
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/config`, patch);
      if (res.state) setState(res.state);
      onSessionMetaChanged?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const cancelSuggestion = useCallback(() => {
    const job = suggestionJobRef.current;
    if (suggestionTimerRef.current) {
      clearTimeout(suggestionTimerRef.current);
      suggestionTimerRef.current = null;
    }
    if (job && !job.cancelled) {
      job.cancelled = true;
      if (job.requested) {
        void apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/suggestion`, {
          turn: job.turn,
          cancel: true,
        }).catch(() => {});
      }
    }
    suggestionJobRef.current = null;
    setSuggestion("");
  }, [sessionId]);

  // Next-question suggestions: only offered into an empty composer, never sent by themselves.
  useEffect(() => {
    const st = state;
    const eligible =
      Boolean(sessionId) &&
      Boolean(st?.next_question) &&
      Boolean(st?.suggestion_turn) &&
      st?.busy !== true &&
      !draft &&
      images.length === 0 &&
      files.length === 0 &&
      popup.length === 0 &&
      filePopup.length === 0;
    if (!eligible) {
      if (suggestion) cancelSuggestion();
      return;
    }
    const turn = String(st.suggestion_turn);
    const currentJob = suggestionJobRef.current;
    if (currentJob && currentJob.turn === turn && !currentJob.cancelled) {
      if (currentJob.text && !suggestion) setSuggestion(currentJob.text);
      return;
    }
    cancelSuggestion();
    const job = { turn, requested: false, cancelled: false, text: "" };
    suggestionJobRef.current = job;
    suggestionTimerRef.current = window.setTimeout(async () => {
      if (job.cancelled) return;
      job.requested = true;
      try {
        const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/suggestion`, { turn });
        if (!job.cancelled && res?.status === "ready" && res.text) {
          job.text = res.text;
          setSuggestion(res.text);
        }
      } catch {
        // optional; never retried because a failed request may already incur a charge
      }
    }, 250);
    return () => {
      if (suggestionTimerRef.current) {
        clearTimeout(suggestionTimerRef.current);
        suggestionTimerRef.current = null;
      }
    };
  }, [sessionId, state?.next_question, state?.suggestion_turn, state?.busy, draft, images.length, files.length, popup.length, filePopup.length, suggestion, cancelSuggestion]);

  useEffect(() => {
    return () => cancelSuggestion();
  }, [cancelSuggestion]);

  const reloadAfterAction = useCallback(async () => {
    await loadSession(sessionId);
    onSessionMetaChanged?.();
  }, [loadSession, sessionId, onSessionMetaChanged]);

  const runAction = async (name: string, body: any = {}, options: { reload?: boolean } = {}) => {
    setError("");
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/${name}`, body);
      if (name === "delete") {
        onSessionMetaChanged?.();
        onSessionDeleted?.();
        return res;
      }
      if (options.reload !== false) await reloadAfterAction();
      else onSessionMetaChanged?.();
      return res;
    } catch (e) {
      setError(errorText(e));
      return undefined;
    }
  };

  const switchModel = async (model: string) => {
    const value = model.trim();
    if (!value) return;
    await updateSessionState({ key: "model", value });
    setModelPickerOpen(false);
  };

  const setEffort = async (value: string) => {
    await updateSessionState({ key: "reasoning_effort", value });
  };

  const sendViaAgui = async (text: string, imgs: { name: string; mime: string; data: string }[]) => {
    const content: any[] | string =
      imgs.length > 0
        ? [
            ...(text ? [{ type: "text", text }] : []),
            ...imgs.map((f) => ({
              type: "image",
              source: { type: "data", value: f.data, mimeType: f.mime },
            })),
          ]
        : text;
    ownStreamRef.current = true;
    abortRef.current = new AbortController();
    let openTextId: string | null = null;
    let openTextStarted = false;
    let openReasoningId: string | null = null;
    let outputById = new Map<string, any>();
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
      if (!res.body) throw new Error("Streaming is not supported by this browser.");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const handleEvent = (ev: any) => {
        if (!ev || typeof ev !== "object") return;
        const type = ev.type;
        if (type === "TEXT_MESSAGE_START") {
          openTextId = ev.messageId;
          openTextStarted = true;
          setItems((prev) => [...prev, { kind: "assistant", id: ev.messageId, text: "", streaming: true }]);
        } else if (type === "TEXT_MESSAGE_CONTENT") {
          const id = ev.messageId || openTextId;
          if (!id) return;
          const delta = String(ev.delta || "");
          setItems((prev) => {
            if (!prev.some((x) => x.id === id && x.kind === "assistant")) {
              return [...prev, { kind: "assistant", id, text: delta, streaming: true }];
            }
            return prev.map((x) =>
              x.id === id && x.kind === "assistant" ? { ...x, text: x.text + delta } : x,
            );
          });
          if (!openTextStarted) openTextStarted = true;
          scrollToBottom();
        } else if (type === "TEXT_MESSAGE_END") {
          const id = ev.messageId || openTextId;
          setItems((prev) =>
            prev.map((x) => (x.id === id && x.kind === "assistant" ? { ...x, streaming: false } : x)),
          );
          openTextId = null;
          openTextStarted = false;
        } else if (type === "REASONING_START") {
          // span opens; the message start gives the id
        } else if (type === "REASONING_MESSAGE_START") {
          openReasoningId = ev.messageId;
          setItems((prev) => [...prev, { kind: "reasoning", id: ev.messageId, text: "", streaming: true }]);
        } else if (type === "REASONING_MESSAGE_CONTENT") {
          const id = ev.messageId || openReasoningId;
          if (!id) return;
          const delta = String(ev.delta || "");
          setItems((prev) => {
            if (!prev.some((x) => x.id === id && x.kind === "reasoning")) {
              return [...prev, { kind: "reasoning", id, text: delta, streaming: true }];
            }
            return prev.map((x) =>
              x.id === id && x.kind === "reasoning" ? { ...x, text: x.text + delta } : x,
            );
          });
        } else if (type === "REASONING_MESSAGE_END" || type === "REASONING_END") {
          setItems((prev) =>
            prev.map((x) => (x.kind === "reasoning" ? { ...x, streaming: false } : x)),
          );
          if (type === "REASONING_END") openReasoningId = null;
        } else if (type === "TOOL_CALL_START") {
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
        } else if (type === "TOOL_CALL_ARGS") {
          setItems((prev) =>
            prev.map((x) => {
              if (x.kind !== "tool" || x.callId !== ev.toolCallId) return x;
              const argsText = x.argsText + String(ev.delta || "");
              return { ...x, argsText, args: parseArgs(argsText) };
            }),
          );
        } else if (type === "TOOL_CALL_END") {
          setItems((prev) =>
            prev.map((x) => (x.kind === "tool" && x.callId === ev.toolCallId ? { ...x, done: true } : x)),
          );
        } else if (type === "TOOL_CALL_RESULT") {
          const output = typeof ev.content === "string" ? ev.content : JSON.stringify(ev.content);
          outputById.set(ev.toolCallId, output);
          setItems((prev) =>
            prev.map((x) =>
              x.kind === "tool" && x.callId === ev.toolCallId ? { ...x, output, done: true } : x,
            ),
          );
        } else if (type === "RUN_ERROR") {
          const msg = String(ev.message || "The run failed.");
          setItems((prev) => [...prev, { kind: "error", id: `err-${crypto.randomUUID()}`, text: msg }]);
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
        const msg = errorText(e);
        setError(msg);
        setItems((prev) => [...prev, { kind: "error", id: `err-${crypto.randomUUID()}`, text: msg }]);
      }
    } finally {
      ownStreamRef.current = false;
      abortRef.current = null;
      try {
        const data = await apiGet(`/api/sessions/${encodeURIComponent(sessionId)}?history=recent`);
        setState(data.state);
        const nextTicket = data.asset_ticket || ticketRef.current;
        setTicket(nextTicket);
        ticketRef.current = nextTicket;
        setTicketExpires(Date.now() + Number(data.asset_ticket_expires_in || 0) * 1000);
        setItems(mapHistory(Array.isArray(data.history) ? data.history : [], sessionId, nextTicket));
        setOlderCursor(data.older || null);
        if (data.state?.title) onTitleChanged?.();
      } catch {
        // keep the streamed timeline if reload failed
      }
      onSessionMetaChanged?.();
      scrollToBottom();
    }
  };

  const submitMessage = useCallback(
    async (rawText: string, mode: "steer" | "queue", imgs = imagesRef.current, fileRefs = filesRef.current) => {
      const text = rawText.trim();
      if (!text && imgs.length === 0 && fileRefs.length === 0) return;
      setError("");
      setSuggestion("");
      cancelSuggestion();
      setHistoryNav((prev) => ({ list: text ? [...new Set([text, ...prev.list])].slice(0, 50) : prev.list, at: -1 }));
      const fullText = withFiles(text, fileRefs);
      const localImgs = imgs.map((i) => ({ name: i.name, mime: i.mime, data: i.data, url: i.url }));
      setItems((prev) => [
        ...prev,
        {
          kind: "user",
          id: `u-${crypto.randomUUID()}`,
          text: fullText || IMAGE_ONLY_TEXT,
          pictures: localImgs.map((i) => i.url),
          imageCount: localImgs.length,
        },
      ]);
      cancelDictationRef.current();           // what was dictated goes with the message, not back into the input
      setDraft("");
      setImages([]);
      setFiles([]);
      setRunning(true);
      runningRef.current = true;
      try {
        const st = stateRef.current;
        if (st?.busy || mode === "queue") {
          const body = {
            mode,
            text: fullText,
            images: localImgs.map(({ name, data }) => ({ name, data })),
          };
          await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/message`, body);
          if (mode === "steer" || mode === "queue") {
            const data = await apiGet(`/api/sessions/${encodeURIComponent(sessionId)}`);
            if (data?.state) setState(data.state);
          }
          if (!ownStreamRef.current) {
            // No AG-UI stream owns live text here; let the next idle event refresh history.
            const poll = window.setInterval(async () => {
              try {
                const data = await apiGet(`/api/sessions/${encodeURIComponent(sessionId)}`);
                if (!data.state?.busy) {
                  clearInterval(poll);
                  await reloadAfterAction();
                  setRunning(false);
                  runningRef.current = false;
                } else {
                  setState(data.state);
                }
              } catch {
                clearInterval(poll);
              }
            }, 800);
          }
        } else {
          await sendViaAgui(fullText, localImgs);
          setRunning(false);
          runningRef.current = false;
        }
      } catch (e) {
        const msg = errorText(e);
        setError(msg);
        setItems((prev) => [...prev, { kind: "error", id: `err-${crypto.randomUUID()}`, text: msg }]);
        setRunning(false);
        runningRef.current = false;
      }
    },
    [cancelSuggestion, reloadAfterAction, sessionId],
  );

  const runShell = async (text: string) => {
    const share = !text.startsWith("!!");
    const command = text.slice(share ? 1 : 2).trim();
    if (!command) {
      setError(
        lang === "zh"
          ? "在 ! 后写命令即可在你自己的 shell 运行（!! 不把输出共享给模型）。"
          : "Write a command after ! to run it in your shell (!! keeps its output from the model).",
      );
      return;
    }
    setDraft("");
    setError("");
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/shell`, { command, share });
      setItems((prev) => [
        ...prev,
        {
          kind: "shell",
          id: `shell-${crypto.randomUUID()}`,
          command: res.command || command,
          output: res.output || "",
          rc: res.rc,
        },
      ]);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const exportSession = async (fmt: "html" | "md") => {
    try {
      const blob = await apiBlob(`/api/sessions/${encodeURIComponent(sessionId)}/export?format=${fmt}`);
      saveBlob(blob, `su-${sessionId}.${fmt}`);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const stop = async () => {
    try {
      await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, {});
      setState((prev: any) => (prev ? { ...prev, stopping: true } : prev));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const onCardAction = (event: CardActionEvent) => {
    if (event.type === "bot_created") {
      onBotsChanged?.();
      return;
    }
    const action = normalizeCardAction(event);
    if (action.openUrl) window.open(action.openUrl, "_blank", "noopener,noreferrer");
    if (action.send) void submitMessage(action.send, "steer", [], []);
  };

  const readFiles = async (list: FileList | File[] | null, asPath = false) => {
    if (!list || list.length === 0) return;
    const nextImages = [...imagesRef.current];
    const nextFiles = [...filesRef.current];
    for (const file of Array.from(list)) {
      if (file.type.startsWith("image/")) {
        if (nextImages.length >= 4) continue;
        if (file.size > MAX_IMAGE_BYTES) {
          setError(lang === "zh" ? `${file.name} 大于 4 MB。` : `${file.name} is larger than 4 MB.`);
          continue;
        }
        const data = await new Promise<string>((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result).split(",", 2)[1] || "");
          fr.onerror = () => reject(fr.error);
          fr.readAsDataURL(file);
        });
        nextImages.push({ name: file.name, mime: file.type, data, size: file.size, url: URL.createObjectURL(file) });
      } else if (asPath) {
        nextFiles.push({ name: file.name, path: (file as any).path || file.name });
      } else {
        if (file.size > 512 * 1024) {
          nextFiles.push({ name: file.name, text: lang === "zh" ? "(文件过大，未附加内容)" : "(file too large; contents not attached)" });
          continue;
        }
        const text = await new Promise<string>((resolve, reject) => {
          const fr = new FileReader();
          fr.onload = () => resolve(String(fr.result || ""));
          fr.onerror = () => reject(fr.error);
          fr.readAsText(file);
        });
        if (text.includes("\u0000")) {
          nextFiles.push({ name: file.name, text: lang === "zh" ? "(二进制文件)" : "(binary file)" });
        } else {
          nextFiles.push({ name: file.name, text });
        }
      }
    }
    setImages(nextImages.slice(0, 4));
    setFiles(nextFiles);
  };

  const runLocalCommand = async (text: string): Promise<boolean> => {
    const name = text.split(/\s/)[0];
    const arg = text.slice(name.length).trim();
    switch (name) {
      case "/new": {
        setDraft("");
        // clear selection by asking the app? use dispatch event
        window.dispatchEvent(new CustomEvent("freehand-new-chat"));
        return true;
      }
      case "/model":
        setModelPickerOpen(true);
        setDraft("");
        return true;
      case "/effort": {
        const efforts: string[] = state?.efforts || [];
        if (!efforts.length) return true;
        const next = efforts[(efforts.indexOf(state?.reasoning_effort) + 1) % efforts.length];
        await setEffort(next);
        setDraft("");
        return true;
      }
      case "/diff":
        setChangesOpen(true);
        setDraft("");
        return true;
      case "/undo": {
        setDraft("");
        const res = await runAction("undo");
        if (res) setError("");
        return true;
      }
      case "/rewind":
        setRewindOpen(true);
        setDraft("");
        return true;
      case "/context":
        setContextOpen(true);
        setDraft("");
        return true;
      case "/rename": {
        if (arg) {
          await runAction("title", { title: arg }, { reload: false });
          setDraft("");
        } else {
          setRenaming(state?.title || "");
          setDraft("");
        }
        return true;
      }
      case "/export":
        await exportSession(arg === "md" ? "md" : "html");
        setDraft("");
        return true;
      case "/copy": {
        const last = [...items].reverse().find((it) => it.kind === "assistant" && it.text);
        if (last && last.kind === "assistant") {
          try {
            await navigator.clipboard.writeText(last.text);
          } catch {
            setError("Could not reach the clipboard");
          }
        }
        setDraft("");
        return true;
      }
      case "/pin":
        await runAction("flag", { name: "pinned", on: !state?.pinned });
        setDraft("");
        return true;
      case "/archive":
        await runAction("flag", { name: "archived", on: !state?.archived });
        setDraft("");
        return true;
      case "/mcp":
      case "/skills":
      case "/login":
      case "/settings":
        onOpenSettings?.();
        setDraft("");
        return true;
      case "/help":
        setPopup(
          LOCAL_COMMANDS.map(([key, detail]) => ({ key, detail, message: true })),
        );
        setPopupAt(0);
        return true;
      default:
        return false;
    }
  };

  const send = async (mode: "steer" | "queue") => {
    const text = draft.trim();
    const currentImages = imagesRef.current;
    const currentFiles = filesRef.current;
    if (!text && currentImages.length === 0 && currentFiles.length === 0) return;
    setPopup([]);
    setFilePopup([]);
    if (!currentImages.length && !currentFiles.length) {
      if (text.startsWith("!")) {
        await runShell(text);
        return;
      }
      if (text.startsWith("/")) {
        const handled = await runLocalCommand(text);
        if (handled) return;
      }
    }
    await submitMessage(text, mode, currentImages, currentFiles);
  };

  const stopOrClear = () => {
    if (popup.length || filePopup.length) {
      setPopup([]);
      setFilePopup([]);
      return;
    }
    if (suggestion) {
      cancelSuggestion();
      return;
    }
    if (running || state?.busy) void stop();
  };

  const updatePopup = (value: string, cursor: number) => {
    if (/^\/[\w-]*$/.test(value.slice(0, cursor))) {
      const word = value.slice(0, cursor).toLowerCase();
      const local = LOCAL_COMMANDS.filter(([key]) => key.startsWith(word)).map(([key, detail]) => ({
        key,
        detail,
        message: false,
        run: () => {
          setPopup([]);
          setDraft("");
          void runLocalCommand(key);
        },
      }));
      const server = commands
        .filter((c) => `/${c.name}`.startsWith(word))
        .map((c) => ({
          key: `/${c.name}`,
          detail: String(c.description || ""),
          message: true,
        }));
      const all = [...local, ...server];
      setPopup(all.slice(0, 12));
      setPopupAt(0);
      setFilePopup([]);
      return;
    }
    const before = value.slice(0, cursor);
    const mention = before.match(/(^|\s)@([^\s@]*)$/);
    if (mention && state?.cwd) {
      const q = mention[2];
      const seq = ++fileQueryRef.current;
      setPopup([]);
      apiGet(`/api/files?cwd=${encodeURIComponent(state.cwd)}&q=${encodeURIComponent(q)}`)
        .then((data) => {
          if (seq !== fileQueryRef.current) return;
          setFilePopup(Array.isArray(data.files) ? data.files.slice(0, 12) : []);
        })
        .catch(() => {
          if (seq === fileQueryRef.current) setFilePopup([]);
        });
      return;
    }
    fileQueryRef.current += 1;
    setPopup([]);
    setFilePopup([]);
  };

  const pickPopup = (item: { key: string; message?: boolean; run?: () => void }) => {
    setPopup([]);
    if (item.run) {
      item.run();
      return;
    }
    const input = textareaRef.current;
    const cursor = input?.selectionStart ?? draft.length;
    const rest = draft.slice(cursor).replace(/^\s+/, "");
    setDraft(`${item.key} ${rest}`);
    requestAnimationFrame(() => {
      const pos = item.key.length + 1;
      input?.focus();
      input?.setSelectionRange(pos, pos);
    });
  };

  const pickFileMention = (path: string) => {
    const input = textareaRef.current;
    const cursor = input?.selectionStart ?? draft.length;
    const before = draft.slice(0, cursor);
    const match = before.match(/(^|\s)@([^\s@]*)$/);
    if (!match) return;
    const start = before.length - match[2].length - 1;
    const next = draft.slice(0, start) + path + " " + draft.slice(cursor);
    setDraft(next);
    setFilePopup([]);
    requestAnimationFrame(() => {
      const pos = start + path.length + 1;
      input?.focus();
      input?.setSelectionRange(pos, pos);
    });
  };

  const acceptSuggestion = () => {
    if (!suggestion) return false;
    const text = suggestion;
    setSuggestion("");
    setDraft(text);
    const job = suggestionJobRef.current;
    if (job) {
      // acceptance is not dismissal; the suggestion can come back if the draft is cleared
      job.cancelled = false;
    }
    requestAnimationFrame(() => textareaRef.current?.focus());
    return true;
  };

  const onTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || (e as any).keyCode === 229) return;
    const menuOpenNow = popup.length > 0 || filePopup.length > 0;
    if (!menuOpenNow && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && (e.key === "Tab" || e.key === "ArrowRight")) {
      if (acceptSuggestion()) {
        e.preventDefault();
        return;
      }
    }
    if (!menuOpenNow && e.key === "Escape" && suggestion) {
      e.preventDefault();
      e.stopPropagation();
      cancelSuggestion();
      return;
    }
    if (popup.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const n = popup.length;
        setPopupAt((at) => (at + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        pickPopup(popup[Math.min(popupAt, popup.length - 1)]);
        return;
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        setPopup([]);
        return;
      }
    }
    if (filePopup.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setPopupAt((at) => (at + (e.key === "ArrowDown" ? 1 : filePopup.length - 1)) % filePopup.length);
        return;
      }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
        e.preventDefault();
        pickFileMention(filePopup[Math.min(popupAt, filePopup.length - 1)]);
        return;
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        e.preventDefault();
        setFilePopup([]);
        return;
      }
    }
    if (
      (e.key === "ArrowUp" || e.key === "ArrowDown") &&
      !e.shiftKey &&
      !e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      e.currentTarget.selectionStart === e.currentTarget.selectionEnd &&
      historyNav.list.length
    ) {
      const at = historyNav.at;
      const nextAt =
        e.key === "ArrowUp"
          ? at < 0
            ? 0
            : Math.min(historyNav.list.length - 1, at + 1)
          : at <= 0
            ? -1
            : at - 1;
      if (!(at < 0 && e.key === "ArrowDown")) {
        e.preventDefault();
        setHistoryNav({ ...historyNav, at: nextAt });
        setDraft(nextAt < 0 ? "" : historyNav.list[nextAt]);
        return;
      }
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stopOrClear();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void send(e.metaKey || e.ctrlKey ? "queue" : "steer");
    }
  };

  const loadOlder = async () => {
    if (!olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const data = await apiGet(
        `/api/sessions/${encodeURIComponent(sessionId)}?history=recent&before=${encodeURIComponent(olderCursor)}`,
      );
      const olderItems = mapHistory(Array.isArray(data.history) ? data.history : [], sessionId, ticket, `older-${olderCursor}`);
      setItems((prev) => [...olderItems, ...prev]);
      setOlderCursor(data.older || null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoadingOlder(false);
    }
  };

  const openFileFromChat = (path: string) => {
    // Files linked in replies open in the workbench file preview via a custom event.
    window.dispatchEvent(new CustomEvent("freehand-open-file", { detail: { path, sessionId } }));
  };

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
                const src = /^(blob|data):/.test(name) ? name : assetUrl(sessionId, name, ticket);
                return (
                  <button key={i} className="thumb-btn" onClick={() => setImagePreview(src)}>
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
                  onClick={() => (f.path ? openFileFromChat(f.path) : undefined)}
                >
                  📄 <span className="file-name">{f.name}</span>
                </button>
              ))}
            </div>
          ) : null}
          {showText ? (
            <div className="user-text">
              <Markdown text={parsed.text} onFile={openFileFromChat} />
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
            className="mini-btn"
            title={t("Copy")}
            onClick={() => {
              void navigator.clipboard?.writeText(it.text);
            }}
          >
            ⧉
          </button>
          {it.n !== undefined ? (
            <button className="mini-btn" title={t("Go back to before this message")} onClick={() => setRewindOpen(true)}>
              ↺
            </button>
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
    return (
      <details className={`tool-details ${it.ok === false ? "failed" : ""}`} key={it.id} open={false}>
        <summary>
          <span className="tool-dot">{it.done ? (it.ok === false ? "✕" : "●") : "○"}</span> {summary}
          {it.status ? <span className="muted small"> · {it.status}</span> : null}
        </summary>
        {cmd && it.name === "bash" ? <pre className="tool-cmd">$ {String(args?.command || "")}</pre> : null}
        {cmd && it.name !== "bash" ? <pre className="tool-cmd">{typeof cmd === "string" ? cmd : JSON.stringify(args)}</pre> : null}
        {it.output ? (
          <pre className="tool-output">{it.output}</pre>
        ) : it.done ? (
          <div className="muted small">({t("No output")})</div>
        ) : (
          <div className="muted small">{t("running…")}</div>
        )}
      </details>
    );
  };

  const renderItem = (it: Item) => {
    if (it.kind === "user") return renderUser(it);
    if (it.kind === "assistant") {
      return (
        <div className="msg assistant" key={it.id}>
          <Markdown
            text={it.text}
            onFile={openFileFromChat}
            resolveImage={(path) =>
              /^\.?\/|^[\w.-]+\.[A-Za-z0-9]+$/.test(path) || path.includes("/")
                ? `/api/sessions/${encodeURIComponent(sessionId)}/file?path=${encodeURIComponent(path)}&ticket=${encodeURIComponent(ticket)}`
                : null
            }
          />
          {it.streaming ? <span className="cursor" /> : null}
          {it.cut ? <div className="muted small">{t("Stopped")}</div> : null}
        </div>
      );
    }
    if (it.kind === "reasoning") {
      if (showThinking === "off") return null;
      return (
        <details className="reasoning" key={it.id} open={showThinking === "full" && !it.streaming}>
          <summary>
            {t("Thinking")}
            {it.streaming ? ` · ${t("running…")}` : ""}
          </summary>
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
    if (it.kind === "changes") {
      const names = it.files.map((f: any) => (typeof f === "string" ? f : f.path || f.file || JSON.stringify(f)));
      return (
        <button className="changes-chip" key={it.id} onClick={() => setChangesOpen(true)}>
          {t("{n} files changed", { n: names.length })} · {names.slice(0, 5).join(", ")}
          {names.length > 5 ? " …" : ""}
        </button>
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

  const busy = running || Boolean(state?.busy);
  const efforts: string[] = Array.isArray(state?.efforts) && state.efforts.length ? state.efforts : ["low", "medium", "high"];
  const queue: any[] = Array.isArray(state?.queued_messages) ? state.queued_messages : [];
  const serviceLabel = state?.service || state?.account || "";
  const live = liveParts(state);
  // Where the effort sits among the model's options, for the pill's gauge; nothing to point at when none is set.
  const effortAt = state?.reasoning_effort ? efforts.indexOf(state.reasoning_effort) : -1;
  const effortFrac = effortAt < 0 ? null : efforts.length > 1 ? effortAt / (efforts.length - 1) : 1;
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const keysHint = busy
    ? mac
      ? t("Enter steers · ⌘Enter queues · Esc stops")
      : t("Enter steers · Ctrl+Enter queues · Esc stops")
    : mac
      ? t("Enter sends · ⌘Enter queues · Shift+Enter new line")
      : t("Enter sends · Ctrl+Enter queues · Shift+Enter new line");
  const autoNote = t("Su runs every tool automatically; there is no per-call approval.");
  const micLabel = !dictation.supported
    ? t("Voice input is not supported in this browser")
    : dictation.listening
      ? t("Stop dictation")
      : t("Dictate");

  return (
    <div className="chat-panel">
      <div className="session-toolbar">
        <div className="session-title-area">
          {sidebarCollapsed && onExpandSidebar ? (
            <button
              className="topbar-btn"
              title={t("Expand sidebar")}
              aria-label={t("Expand sidebar")}
              onClick={onExpandSidebar}
            >
              ⟩
            </button>
          ) : null}
          {onOpenPrimary ? (
            <button className="topbar-btn" onClick={onOpenPrimary} title={t("Back to primary session")}>
              ← {t("Main")}
            </button>
          ) : null}
          {bot ? <BotAvatar bot={bot} size={20} /> : null}
          {sessionMeta?.role === "primary" ? <span className="primary-pill">{t("Main")}</span> : null}
          {sessionMeta?.role === "worker" ? <span className="worker-pill">{t("Worker")}</span> : null}
          {renaming !== null ? (
            <form
              className="rename-inline"
              onSubmit={(e) => {
                e.preventDefault();
                const title = renaming.trim();
                setRenaming(null);
                if (title) void runAction("title", { title }, { reload: false });
              }}
            >
              <input
                value={renaming}
                onChange={(e) => setRenaming(e.target.value)}
                onBlur={() => {
                  const title = renaming.trim();
                  setRenaming(null);
                  if (title && title !== (state?.title || "")) void runAction("title", { title }, { reload: false });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setRenaming(null);
                  }
                }}
                autoFocus
              />
            </form>
          ) : (
            <button
              className="session-title-btn"
              title={t("Rename (Enter or F2)")}
              onClick={() => setRenaming(state?.title || "")}
            >
              {state?.title || t("New conversation")}
            </button>
          )}
          {bot ? <span className="topbar-subtitle">{bot.name || bot.id}</span> : null}
          {state?.busy ? <span className="busy-dot" title={t("Running")} /> : null}
          {state?.elsewhere ? <span className="mini-tag">{t("Working in another window")}</span> : null}
          {state?.pinned ? <span className="mini-tag">★</span> : null}
          {state?.archived ? <span className="mini-tag">{t("Archived")}</span> : null}
        </div>
        <div className="toolbar-actions">
          {onToggleWorkbench ? (
            <button
              className={workbenchActive ? "topbar-btn active" : "topbar-btn"}
              onClick={onToggleWorkbench}
              title={isWide ? t("Split workbench") : t("Workbench")}
            >
              ◫ {t("Workbench")}
            </button>
          ) : null}
          <div className="row-menu-wrap">
            <button
              className="ghost"
              aria-label={t("Actions")}
              title={t("Actions")}
              onClick={(e) => {
                e.stopPropagation();
                setMenuOpen((v) => !v);
              }}
            >
              ⋯
            </button>
            {menuOpen ? (
              <div className="row-menu right" onClick={(e) => e.stopPropagation()}>
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    setRenaming(state?.title || "");
                  }}
                >
                  {t("Rename")}
                </button>
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    void runAction("flag", { name: "pinned", on: !state?.pinned });
                  }}
                >
                  {state?.pinned ? t("Unpin") : t("Pin")}
                </button>
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    void runAction("flag", { name: "archived", on: !state?.archived });
                  }}
                >
                  {state?.archived ? t("Unarchive") : t("Archive")}
                </button>
                <hr />
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    void exportSession("html");
                  }}
                >
                  {t("Export HTML")}
                </button>
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    void exportSession("md");
                  }}
                >
                  {t("Export Markdown")}
                </button>
                <hr />
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    setChangesOpen(true);
                  }}
                >
                  {t("Changes")}
                </button>
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    setContextOpen(true);
                  }}
                >
                  {t("The model's context")}
                </button>
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    setRewindOpen(true);
                  }}
                >
                  {t("Go back to an earlier message")}
                </button>
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    void runAction("undo");
                  }}
                >
                  {t("Undo those changes")}
                </button>
                <hr />
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    void navigator.clipboard?.writeText(state?.cwd || "");
                  }}
                >
                  {t("Copy working directory")}
                </button>
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenSettings?.();
                  }}
                >
                  {t("Settings")}
                </button>
                <button
                  className="danger-text"
                  onClick={() => {
                    setMenuOpen(false);
                    if (window.confirm(t("Delete this conversation?"))) void runAction("delete");
                  }}
                >
                  {t("Delete")}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {error ? (
        <div className="error-banner chat-error">
          {error}
          <button className="mini-btn" onClick={() => setError("")}>
            ✕
          </button>
        </div>
      ) : null}
      <div id="log" className="messages" aria-live="polite">
        {olderCursor ? (
          <button className="ghost small load-older" disabled={loadingOlder} onClick={() => void loadOlder()}>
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
                <button key={s} className="chip" onClick={() => void submitMessage(s, "steer", [], [])}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {items.map(renderItem)}
        {busy && !items.some((it) => (it.kind === "assistant" || it.kind === "tool") && "streaming" in it && it.streaming) ? (
          <div className="working-line">
            <span className="spinner" /> {state?.stopping ? t("Stopping…") : t("Working")}
            {state?.since ? ` · ${formatDuration(Date.now() / 1000 - Number(state.since))}` : ""}
          </div>
        ) : null}
        {state?.retry ? (
          <div className="notice-line warn">
            {t("Retrying…")} {state.retry.reason || ""}
            <button className="mini-btn" onClick={() => void stop()}>
              {t("Stop")}
            </button>
          </div>
        ) : null}
        {state?.transport_notice ? <div className="notice-line">{String(state.transport_notice.message || t("Reconnecting"))}</div> : null}
        <div ref={bottomRef} />
      </div>

      <div className="composer-wrap">
        {queue.length ? (
          <div className="outbox">
            {queue.map((entry: any, i: number) => (
              <div className="queued-row" key={entry.id || i}>
                <details>
                  <summary>
                    <span className="mini-tag">
                      {entry.mode === "queue" ? t("Queued for after this turn") : t("Waiting to be sent")}
                    </span>{" "}
                    {String(entry.text || "").split("\n")[0] || t("Attached files")}
                  </summary>
                  <pre className="queued-body">{entry.text}</pre>
                </details>
                <button
                  className="mini-btn"
                  title={t("Remove from queue")}
                  onClick={() => {
                    void apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/unqueue`, {
                      text: entry.text,
                      queue_id: entry.id || "",
                    }).then((res) => {
                      if (res?.state) setState(res.state);
                    });
                  }}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        ) : null}
        {popup.length ? (
          <div className="slash-menu" role="listbox" aria-label={t("Commands")}>
            {popup.map((c, i) => (
              <button
                key={c.key}
                className={i === popupAt ? "active" : ""}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickPopup(c);
                }}
                title={c.detail}
              >
                <b>{c.key}</b> <span>{c.detail}</span>
              </button>
            ))}
          </div>
        ) : null}
        {filePopup.length ? (
          <div className="slash-menu" role="listbox" aria-label={t("Files")}>
            {filePopup.map((f, i) => (
              <button
                key={f}
                className={i === popupAt ? "active" : ""}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickFileMention(f);
                }}
              >
                <b>@{f}</b>
              </button>
            ))}
          </div>
        ) : null}
        {images.length || files.length ? (
          <div className="pending-attachments">
            {images.map((img, i) => (
              <div className="pending-image" key={`${img.name}-${i}`}>
                <img src={img.url} alt={img.name} />
                <button
                  aria-label={`${t("Remove")} ${img.name}`}
                  onClick={() => setImages(images.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </div>
            ))}
            {files.map((f, i) => (
              <span className="pending-file" key={`${f.name}-${i}`} title={f.path || f.name}>
                📄 {f.name}
                <button
                  aria-label={`${t("Remove")} ${f.name}`}
                  onClick={() => setFiles(files.filter((_, j) => j !== i))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <div
          id="composer"
          className="composer"
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            if (e.dataTransfer?.files?.length) void readFiles(e.dataTransfer.files);
          }}
        >
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => {
              const value = e.currentTarget.value;
              setDraft(value);
              setHistoryNav((prev) => ({ ...prev, at: -1 }));
              cancelSuggestion();
              updatePopup(value, e.currentTarget.selectionStart ?? value.length);
            }}
            onKeyDown={onTextareaKeyDown}
            onPaste={(e) => {
              if (e.clipboardData?.files?.length) {
                e.preventDefault();
                void readFiles(e.clipboardData.files);
              }
            }}
            id="input"
            placeholder={t("Ask the agent anything · @ to reference context · / for quick actions")}
            aria-label={t("Message to the model")}
            aria-describedby="composer-keys"
            rows={2}
            disabled={false}
          />
          {suggestion ? (
            <div className="next-question" role="note">
              <span title={suggestion}>{suggestion}</span>
              <kbd>Tab</kbd>
            </div>
          ) : null}
          <div className="composer-bar">
            <label className="attach-btn" title={t("Attach images or files")}>
              <span aria-hidden="true">＋</span>
              <input
                type="file"
                multiple
                hidden
                aria-label={t("Attach images or files")}
                onChange={(e) => {
                  void readFiles(e.target.files);
                  e.currentTarget.value = "";
                }}
              />
            </label>
            <button
              type="button"
              className="model-pill"
              onClick={() => setModelPickerOpen(true)}
              title={`${t("Change model and reasoning effort")}${serviceLabel ? ` · ${serviceLabel}` : ""}`}
              aria-haspopup="dialog"
              aria-expanded={modelPickerOpen}
            >
              <ModelSpark />
              <span className="model-pill-name">{state?.model || "—"}</span>
              {state?.reasoning_effort ? <span className="model-pill-effort">{state.reasoning_effort}</span> : null}
              <span className="model-pill-gauge">
                <EffortGauge frac={effortFrac} />
              </span>
              <span className="pill-chevron" aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`metrics${live.length ? "" : " empty"}${statsOpen ? " open" : ""}`}
              onClick={() => setStatsOpen((v) => !v)}
              title={t("Usage details")}
              aria-haspopup="dialog"
              aria-expanded={statsOpen}
            >
              <span className="metrics-dot" aria-hidden="true" />
              <span className="metrics-text">{live.length ? live.join(" · ") : t("No usage yet")}</span>
            </button>
            <span className="auto-badge" tabIndex={0} title={autoNote}>
              <ShieldIcon />
              <span className="auto-badge-text">{t("Full auto (Turbo)")}</span>
            </span>
            <button
              type="button"
              className={`tool-btn mic-btn${dictation.listening ? " listening" : ""}`}
              disabled={!dictation.supported}
              onClick={() => {
                heardBaseRef.current = draft;
                dictation.toggle();
              }}
              aria-pressed={dictation.listening}
              aria-label={micLabel}
              title={micLabel}
            >
              <MicIcon />
            </button>
            {busy ? (
              <button
                type="button"
                className="primary stop"
                onClick={() => void stop()}
                aria-label={state?.stopping ? t("Stopping…") : t("Stop")}
                title={state?.stopping ? t("Stopping…") : t("Stop")}
              >
                <StopIcon />
              </button>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={!draft.trim() && !images.length && !files.length}
                onClick={() => void send("steer")}
                aria-label={t("Send")}
                title={`${t("Send")} · ${t("Enter sends · Shift+Enter new line")}`}
              >
                <WaveIcon />
              </button>
            )}
          </div>
        </div>
        <div className="composer-hint sr-only" id="composer-keys">
          {keysHint} · {t("@ mentions a file, / lists commands, ! runs a command in your own shell")}
          {serviceLabel ? ` · ${serviceLabel}` : ""}
        </div>
        {statsOpen ? <UsagePopover state={state} onClose={closeStats} /> : null}
      </div>

      {modelPickerOpen ? (
        <ModelPicker
          sessionId={sessionId}
          current={state?.model || ""}
          effort={state?.reasoning_effort || ""}
          efforts={efforts}
          onClose={() => setModelPickerOpen(false)}
          onPick={(model) => void switchModel(model)}
          onEffort={(value) => void setEffort(value)}
        />
      ) : null}
      {contextOpen ? <ContextModal sessionId={sessionId} onClose={() => setContextOpen(false)} /> : null}
      {changesOpen ? (
        <ChangesModal sessionId={sessionId} onClose={() => setChangesOpen(false)} onChanged={() => void reloadAfterAction()} />
      ) : null}
      {rewindOpen ? (
        <RewindModal
          sessionId={sessionId}
          history={items}
          onClose={() => setRewindOpen(false)}
          onDone={async (text, pictures) => {
            setRewindOpen(false);
            if (text) setDraft(text);
            if (pictures && pictures.length) {
              const loadedImages: typeof images = [];
              for (const name of pictures) {
                try {
                  const blob = await apiBlob(
                    `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(name)}`,
                  );
                  const data = await new Promise<string>((resolve) => {
                    const fr = new FileReader();
                    fr.onload = () => resolve(String(fr.result).split(",", 2)[1] || "");
                    fr.readAsDataURL(blob);
                  });
                  loadedImages.push({
                    name,
                    mime: blob.type || "image/png",
                    data,
                    size: blob.size,
                    url: URL.createObjectURL(blob),
                  });
                } catch {
                  // ignore one unreadable image
                }
              }
              setImages(loadedImages.slice(0, 4));
            }
            await reloadAfterAction();
          }}
        />
      ) : null}
      {imagePreview ? (
        <Modal title={t("Image")} onClose={() => setImagePreview(null)} wide>
          <img className="image-preview" src={imagePreview} alt="attachment" />
        </Modal>
      ) : null}
    </div>
  );
}

function ModelPicker({
  sessionId,
  current,
  effort,
  efforts,
  onClose,
  onPick,
  onEffort,
}: {
  sessionId: string;
  current: string;
  effort: string;
  efforts: string[];
  onClose: () => void;
  onPick: (model: string) => void;
  onEffort: (value: string) => void;
}) {
  const { t } = useI18n();
  const [models, setModels] = useState<string[]>([]);
  const [manual, setManual] = useState(current);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/models`)
      .then((data) => {
        setModels(Array.isArray(data.models) ? data.models : []);
        setError("");
      })
      .catch((e) => {
        if (e instanceof ApiClientError) setError(e.message);
        else setError(errorText(e));
      })
      .finally(() => setLoading(false));
  }, [sessionId]);

  const shown = models.filter((m) => m.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <Modal title={t("Model and reasoning effort")} onClose={onClose}>
      <div className="model-picker">
        {efforts.length ? (
          <div className="effort-row" role="group" aria-label={t("Reasoning effort")}>
            <span className="effort-row-label">{t("Reasoning effort")}</span>
            {!effort ? (
              <button type="button" className="chip active" aria-pressed="true">
                {t("Default")}
              </button>
            ) : null}
            {efforts.map((eff: string) => (
              <button
                key={eff}
                type="button"
                className={eff === effort ? "chip active" : "chip"}
                aria-pressed={eff === effort}
                onClick={() => onEffort(eff)}
              >
                {eff}
              </button>
            ))}
          </div>
        ) : null}
        <input
          autoFocus
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t("Search models…")}
          aria-label={t("Search models…")}
        />
        {error ? <div className="error-banner small">{error}</div> : null}
        {loading ? <div className="muted small">{t("Loading models…")}</div> : null}
        <div className="model-list">
          {shown.map((m) => (
            <button key={m} className={m === current ? "model-option active" : "model-option"} onClick={() => onPick(m)}>
              <span>{m}</span>
              {m === current ? <span className="mini-tag">{t("Current")}</span> : null}
            </button>
          ))}
          {!loading && !shown.length ? <div className="muted small">{t("No models listed; enter a model ID manually")}</div> : null}
        </div>
        <form
          className="manual-model"
          onSubmit={(e) => {
            e.preventDefault();
            if (manual.trim()) onPick(manual.trim());
          }}
        >
          <input value={manual} onChange={(e) => setManual(e.target.value)} placeholder={t("Override model ID")} />
          <button className="primary" type="submit" disabled={!manual.trim()}>
            {t("Use")}
          </button>
        </form>
      </div>
    </Modal>
  );
}

function ContextModal({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const { t } = useI18n();
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/context`)
      .then(setData)
      .catch((e) => setError(errorText(e)));
  }, [sessionId]);
  const colors: Record<string, string> = {
    user: "#3a78ff",
    assistant: "#7a4dff",
    reasoning: "#d43dd0",
    call: "#ff4d8d",
    result: "#ff8a2a",
    note: "#9aa0a8",
  };
  const labels: Record<string, string> = {
    user: t("User"),
    assistant: t("Assistant"),
    reasoning: t("Thinking"),
    call: t("Calls"),
    result: t("Output"),
    note: t("Notes"),
  };
  return (
    <Modal title={t("The model's context")} onClose={onClose} wide>
      {error ? <div className="error-banner">{error}</div> : null}
      {!data ? (
        <div className="muted">{t("Loading…")}</div>
      ) : (
        <div className="context-view">
          <p className="muted small">
            {data.items.length} {t("items")}, {data.tokens || 0} {t("tokens")}
            {data.window ? ` / ${data.window}` : ""}. {t("The model edits this transcript itself; nothing here changes it.")}
          </p>
          <div className="ctx-strip">
            {data.items.map((item: any, i: number) => (
              <i
                key={i}
                style={{ flexGrow: Math.max(item.tokens, 1), background: colors[item.kind] || "#888" }}
                title={`${labels[item.kind] || item.kind} · ${item.tokens}`}
              />
            ))}
          </div>
          <div className="ctx-legend">
            {Object.entries(colors).map(([kind, color]) => {
              const sum = data.items.filter((it: any) => it.kind === kind).reduce((n: number, it: any) => n + it.tokens, 0);
              if (!sum) return null;
              return (
                <span key={kind}>
                  <i style={{ background: color }} /> {labels[kind]} {sum}
                </span>
              );
            })}
          </div>
          <div className="ctx-table-wrap">
            <table className="ctx-table">
              <thead>
                <tr>
                  <th>{t("Type")}</th>
                  <th>{t("tokens")}</th>
                  <th>{t("Details")}</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item: any, i: number) => (
                  <tr key={i}>
                    <td style={{ color: colors[item.kind] }}>{labels[item.kind] || item.kind}</td>
                    <td>{item.tokens}</td>
                    <td className="preview-cell">
                      {item.preview}
                      {item.images ? ` [${item.images} ${t("Images")}]` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="modal-actions">
            <button
              className="ghost"
              onClick={() => {
                void navigator.clipboard?.writeText(data.path || "");
              }}
            >
              {t("Copy path")}
            </button>
            <span className="mono small muted">{data.path}</span>
          </div>
        </div>
      )}
    </Modal>
  );
}

function ChangesModal({
  sessionId,
  onClose,
  onChanged,
}: {
  sessionId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/changes`)
      .then(setData)
      .catch((e) => setError(errorText(e)));
  }, [sessionId]);
  useEffect(load, [load]);
  const revert = async (path: string) => {
    if (!window.confirm(`${t("Revert")} ${path}?`)) return;
    setBusy(true);
    try {
      await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/revert-files`, { paths: [path] });
      load();
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t("Changes")} onClose={onClose} wide>
      {error ? <div className="error-banner">{error}</div> : null}
      {!data ? (
        <div className="muted">{t("Loading changes…")}</div>
      ) : data.off ? (
        <div className="muted">{data.off}</div>
      ) : !data.files?.length ? (
        <div className="muted">{t("No changes yet")}</div>
      ) : (
        <div className="changes-view">
          <div className="changes-head">
            <span>
              {data.files.length} {t("files")} {data.label ? `· ${t("Changes since")} “${data.label}”` : ""}
            </span>
            <button
              className="ghost"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/undo`, {});
                  load();
                  onChanged();
                } catch (e) {
                  setError(errorText(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t("Undo these changes")}
            </button>
          </div>
          <div className="changed-files">
            {data.files.map((f: any) => (
              <div className="changed-row" key={f.path}>
                <span className="file-name">{f.path}</span>
                <span className="plus">+{f.added ?? 0}</span>
                <span className="minus">−{f.deleted ?? 0}</span>
                <button className="mini-btn" disabled={busy} onClick={() => void revert(f.path)}>
                  {t("Revert")}
                </button>
              </div>
            ))}
          </div>
          {data.patch ? <pre className="diff-text">{data.patch}</pre> : null}
        </div>
      )}
    </Modal>
  );
}

function RewindModal({
  sessionId,
  history,
  onClose,
  onDone,
}: {
  sessionId: string;
  history: Item[];
  onClose: () => void;
  onDone: (text: string, pictures?: string[]) => void;
}) {
  const { t, lang } = useI18n();
  const [target, setTarget] = useState<{ n: number; text: string } | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const userItems = history.filter((it): it is Extract<Item, { kind: "user" }> => it.kind === "user" && typeof it.n === "number");
  const pick = async (n: number, text: string) => {
    setTarget({ n, text });
    setPreview(null);
    setError("");
    try {
      const res = await apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/rewind-preview?n=${n}`);
      setPreview(res);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const confirm = async (revertFiles: boolean) => {
    if (!target) return;
    setBusy(true);
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/rewind`, {
        n: target.n,
        what: revertFiles ? "both" : "conversation",
      });
      onDone(res.text || "", res.pictures || []);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const branch = async (n: number) => {
    setBusy(true);
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/branch`, { n });
      if (res?.id) window.location.hash = `#${res.id}`;
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const files = preview?.files || [];
  const canRevert = Boolean(target && !preview?.off && files.length);
  return (
    <Modal title={t("Go back to an earlier message")} onClose={onClose}>
      {error ? <div className="error-banner">{error}</div> : null}
      {!target ? (
        <div className="rewind-list">
          {userItems.length === 0 ? <div className="muted">{t("Nothing to go back to yet")}</div> : null}
          {userItems.map((it) => (
            <div className="rewind-row" key={it.id}>
              <button className="rewind-choice" onClick={() => void pick(it.n!, it.text)}>
                <span className="rewind-n">#{it.n}</span>
                <span className="rewind-text">{it.text.slice(0, 160)}</span>
              </button>
              <button className="mini-btn" disabled={busy} onClick={() => void branch(it.n!)}>
                {t("Branch into a new chat")}
              </button>
            </div>
          ))}
        </div>
      ) : (
        <div className="rewind-confirm-box">
          <p>{t("The conversation will go back to before this message.")}</p>
          <blockquote>{target.text.slice(0, 400)}</blockquote>
          {preview?.off ? <div className="notice-line">{preview.off}</div> : null}
          {files.length ? (
            <div className="muted small">
              {files.length} {t("files")}: {files.map((f: any) => f.path).slice(0, 6).join(", ")}
            </div>
          ) : null}
          <div className="modal-actions">
            <button className="ghost" onClick={() => setTarget(null)}>
              {t("Cancel")}
            </button>
            {canRevert ? (
              <button className="primary danger" disabled={busy} onClick={() => void confirm(true)}>
                {t("Rewind")} + {t("Revert file changes")}
              </button>
            ) : null}
            <button className="primary" disabled={busy} onClick={() => void confirm(false)}>
              {t("Rewind")}
            </button>
          </div>
        </div>
      )}
      {lang === "zh" ? null : null}
    </Modal>
  );
}
