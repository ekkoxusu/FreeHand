import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  apiBlob,
  apiGet,
  apiPost,
  assetUrl,
  downloadSessionExport,
  errorText,
  readBlobAsBase64,
  readFileAsText,
} from "../api";
import { normalizeCardAction, type CardActionEvent } from "../jsonrender/JsonRenderCard";
import { Modal } from "./Modal";
import { ErrorBanner } from "./ui/ErrorBanner";
import { ChangesModal, ContextModal, ModelPicker, RewindModal } from "./ChatModals";
import { Transcript, IconQuote } from "./Transcript";
import { useI18n } from "../i18n";
import { UsagePopover, liveParts } from "./usage";
import { useVoiceCapture } from "../voice/useVoiceCapture";
import { useVoiceModel } from "../voice/VoiceProvider";
import { voiceSupported } from "../voice/engine";
import { composeDictation } from "../voice/transcript";
import { BotAvatar } from "./BotAvatar";
import { DeltaCoalescer } from "../chat/coalescer";
import {
  IMAGE_ONLY_TEXT,
  MAX_IMAGE_BYTES,
  appendAssistantDelta,
  appendReasoningDelta,
  appendToolArgs,
  applyDeltaBatch,
  buildTimelineIndex,
  closeAssistantStream,
  closeReasoningStream,
  finishLatestToolByName,
  finishToolByCallId,
  groupTurns,
  mapHistory,
  mapHistoryTurnFacts,
  reconcileHistory,
  splitSentFiles,
  startToolItem,
  summarizeTurn,
  withFiles,
  type FileRef,
  type Item,
  type TimelineIndex,
  type TurnFacts,
} from "../chat/timeline";
import { streamAguiRun, subscribeSessionEvents, type SessionEventStatus } from "../chat/stream";

interface Props {
  sessionId: string;
  bot?: any;
  sessionMeta?: any;
  onOpenPrimary?: () => void;
  onSelectSession?: (id: string) => void;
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
  onSelectSession,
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
  const itemsRef = useRef<Item[]>([]);
  const [turnFacts, setTurnFacts] = useState<Record<string, TurnFacts>>({});
  const [collapsedTurns, setCollapsedTurns] = useState<Record<string, boolean>>({});
  const [disclosures, setDisclosures] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(localStorage.getItem("freehand.disclosures") || "{}");
    } catch {
      return {};
    }
  });
  const [state, setState] = useState<any>(null);
  const [ticket, setTicket] = useState("");
  const [ticketExpires, setTicketExpires] = useState(0);
  const [olderCursor, setOlderCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [quoted, setQuoted] = useState<{ role: "user" | "assistant"; text: string } | null>(null);
  const quotedRef = useRef<{ role: "user" | "assistant"; text: string } | null>(null);
  useEffect(() => {
    quotedRef.current = quoted;
  }, [quoted]);
  const [recallingN, setRecallingN] = useState<number | null>(null);
  const [recallConfirm, setRecallConfirm] = useState<{ n: number; text: string } | null>(null);
  const [branchingId, setBranchingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [selPop, setSelPop] = useState<{ x: number; y: number; text: string; role: "user" | "assistant" } | null>(null);
  const logRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const followingRef = useRef(true);
  const programmaticRef = useRef(false);
  const [atBottom, setAtBottom] = useState(true);
  const [reconnecting, setReconnecting] = useState(false);
  const timelineIndexRef = useRef<{ items: Item[]; index: TimelineIndex } | null>(null);
  const coalescerRef = useRef<DeltaCoalescer | null>(null);
  const [deployTarget, setDeployTarget] = useState<any | null>(null);
  const [lastDeploy, setLastDeploy] = useState<any | null>(null);
  const [deployModalOpen, setDeployModalOpen] = useState(false);
  const [availRunners, setAvailRunners] = useState<any[]>([]);
  const [deployDraft, setDeployDraft] = useState({
    runner_id: "",
    local_path: "",
  });
  const [deployNote, setDeployNote] = useState("");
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
    itemsRef.current = items;
  }, [items]);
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
  const voiceModel = useVoiceModel();
  const voiceEnabled = settingsValues?.voice_input !== false;
  const [voiceSupportedState] = useState(() => voiceSupported());
  const heardBaseRef = useRef("");
  const cancelDictationRef = useRef<() => void>(() => {});
  const dictation = useVoiceCapture(
    t,
    (heard) => {
      const base = heardBaseRef.current;
      setDraft(composeDictation(base, heard));
      setHistoryNav((prev) => ({ ...prev, at: -1 }));
      cancelSuggestion();
    },
    (message) => setError(message),
  );
  useEffect(() => {
    cancelDictationRef.current = dictation.cancel;
  }, [dictation.cancel]);
  useEffect(() => {
    if (!voiceEnabled) dictation.cancel();
  }, [voiceEnabled, dictation.cancel]);

  useEffect(() => {
    if (settingsValues?.show_thinking) setShowThinking(settingsValues.show_thinking);
  }, [settingsValues]);

  const userGestureRef = useRef(false);
  const lastScrollTopRef = useRef(0);

  /** Direct scrollTop write (never scrollIntoView) so outer containers are never scrolled. */
  const scrollToEnd = useCallback((force = false) => {
    if (!force && !followingRef.current) return;
    const el = logRef.current;
    if (!el) return;
    if (force) {
      followingRef.current = true;
      setAtBottom(true);
    }
    userGestureRef.current = false;
    programmaticRef.current = true;
    el.scrollTop = el.scrollHeight;
    lastScrollTopRef.current = el.scrollTop;
    requestAnimationFrame(() => {
      const cur = logRef.current;
      if (cur && cur.scrollHeight - cur.clientHeight - cur.scrollTop <= 4) programmaticRef.current = false;
    });
  }, []);

  const onLogScroll = useCallback(() => {
    const el = logRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.clientHeight - el.scrollTop;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    if (programmaticRef.current) {
      if (distance <= 4) {
        setAtBottom(true);
        programmaticRef.current = false;
      }
      return;
    }
    if (distance <= 4) {
      if (!followingRef.current) followingRef.current = true;
      setAtBottom(true);
    } else if (distance > 48 && (userGestureRef.current || el.scrollTop < prevTop - 1)) {
      // Only a real upward scroll detaches; browser clamping on content shrink must not.
      if (followingRef.current) followingRef.current = false;
      setAtBottom(false);
    }
  }, []);

  const onLogGesture = useCallback(() => {
    userGestureRef.current = true;
    programmaticRef.current = false;
  }, []);

  useEffect(() => {
    const log = logRef.current;
    const content = contentRef.current;
    if (!log || !content || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      if (followingRef.current) scrollToEnd();
    });
    ro.observe(log);
    ro.observe(content);
    return () => ro.disconnect();
  }, [scrollToEnd]);

  /** One indexed copy per ~48ms frame instead of a full-table scan/copy per token. */
  const patchItems = useCallback((fn: (prev: Item[], index: TimelineIndex) => Item[]) => {
    setItems((prev) => {
      const cached = timelineIndexRef.current;
      const idx = cached && cached.items === prev ? cached.index : buildTimelineIndex(prev);
      const next = fn(prev, idx);
      timelineIndexRef.current = { items: next, index: buildTimelineIndex(next) };
      return next;
    });
  }, []);

  const getCoalescer = useCallback(() => {
    if (!coalescerRef.current) {
      coalescerRef.current = new DeltaCoalescer((batch) => {
        patchItems((prev, idx) => applyDeltaBatch(prev, batch, idx).items);
      });
    }
    return coalescerRef.current;
  }, [patchItems]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) coalescerRef.current?.flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      coalescerRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem("freehand.disclosures", JSON.stringify(disclosures));
    } catch {
      // storage disabled
    }
  }, [disclosures]);

  const toggleDisclosure = useCallback((key: string, currentOpen: boolean) => {
    setDisclosures((prev) => {
      const next = { ...prev, [key]: !currentOpen };
      const keys = Object.keys(next);
      if (keys.length > 512) delete next[keys[0]];
      return next;
    });
  }, []);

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

  const applyHistoryFacts = useCallback((history: any[]) => {
    const next = Object.fromEntries(mapHistoryTurnFacts(Array.isArray(history) ? history : []));
    setTurnFacts((prev) => ({ ...prev, ...next }));
  }, []);

  const recordTurnEndFacts = useCallback((ev: any) => {
    const lastUser = [...itemsRef.current].reverse().find((x) => x.kind === "user");
    if (!lastUser) return;
    const key = `turn-${lastUser.id}`;
    const patch: TurnFacts = { status: ev.status, at: Date.now() / 1000 };
    for (const k of ["elapsed_s", "model_calls", "tool_calls", "bash_calls",
                     "failed_calls", "interrupted_calls"] as const) {
      if (ev[k] !== undefined && ev[k] !== null) (patch as any)[k] = ev[k];
    }
    setTurnFacts((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), ...patch } }));
  }, []);

  const loadSession = useCallback(
    async (id: string, reconcile = true) => {
      setLoading(true);
      if (!reconcile) setError("");
      try {
        const data = await apiGet(`/api/sessions/${encodeURIComponent(id)}?history=recent`);
        if (sessionId !== id) return;
        setState(data.state);
        const nextTicket = data.asset_ticket || "";
        setTicket(nextTicket);
        ticketRef.current = nextTicket;
        setTicketExpires(Date.now() + Number(data.asset_ticket_expires_in || 0) * 1000);
        const mapped = mapHistory(Array.isArray(data.history) ? data.history : [], id, nextTicket);
        setItems((prev) => {
          const next = reconcile ? reconcileHistory(prev, mapped) : mapped;
          timelineIndexRef.current = { items: next, index: buildTimelineIndex(next) };
          return next;
        });
        applyHistoryFacts(data.history);
        setOlderCursor(data.older || null);
        if (data.state?.busy) setRunning(Boolean(data.state.busy));
        loaded.current = true;
        scrollToEnd();
      } catch (e) {
        if (sessionId !== id) return;
        setError(errorText(e));
      } finally {
        if (sessionId === id) setLoading(false);
      }
    },
    [sessionId, applyHistoryFacts, scrollToEnd],
  );

  useEffect(() => {
    abortRef.current?.abort();
    ownStreamRef.current = false;
    setRunning(false);
    setError("");
    setItems([]);
    timelineIndexRef.current = null;
    coalescerRef.current?.cancel();
    followingRef.current = true;
    setAtBottom(true);
    setTurnFacts({});
    setCollapsedTurns({});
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
    void loadSession(sessionId, false);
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
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, [menuOpen]);

  // Live session events (queue changes, titles, work in another tab/window, completion).
  useEffect(() => {
    let cancelled = false;
    let reloadTimer = 0;
    let sseTextId: string | null = null;
    let sseReasoningId: string | null = null;
    let sseToolCount = 0;
    let lastSeq = -Infinity;
    const coalescer = new DeltaCoalescer((batch) => {
      patchItems((prev, idx) => applyDeltaBatch(prev, batch, idx).items);
    });
    coalescerRef.current = coalescer;
    const scheduleReload = (delay = 180) => {
      clearTimeout(reloadTimer);
      reloadTimer = window.setTimeout(() => {
        if (!cancelled && !ownStreamRef.current) void loadSession(sessionId);
      }, delay);
    };
    const closeText = () => {
      coalescer.flush();
      if (sseTextId) {
        const id = sseTextId;
        patchItems((prev, idx) => closeAssistantStream(prev, id, idx));
      }
      sseTextId = null;
    };
    const closeReasoning = () => {
      coalescer.flush();
      if (sseReasoningId) {
        const id = sseReasoningId;
        patchItems((prev, idx) => closeReasoningStream(prev, id, idx));
      }
      sseReasoningId = null;
    };
    const onStatus = (status: SessionEventStatus) => {
      if (!cancelled) setReconnecting(status !== "connected");
    };
    const unsubscribe = subscribeSessionEvents({
      sessionId,
      onStatus,
      onEvent: (ev) => {
        if (ev.seq !== undefined && ev.seq !== null) {
          if (Number(ev.seq) <= lastSeq) return;
          lastSeq = Number(ev.seq);
        }
        if (ev.state) {
          setState((prev: any) => ({ ...prev, ...ev.state }));
        }
        const own = ownStreamRef.current;
        const type = ev.type;
        if (type === "text" && !own) {
          const delta = String(ev.delta || "");
          if (!delta) return;
          coalescer.flushOtherThan("text");
          closeReasoning();
          const id = (sseTextId ||= `sse-assistant-${crypto.randomUUID()}`);
          coalescer.push("text", id, delta);
          return;
        }
        if (type === "reasoning" && !own) {
          const delta = String(ev.delta || "");
          if (!delta) return;
          coalescer.flushOtherThan("reasoning");
          closeText();
          const id = (sseReasoningId ||= `sse-reasoning-${crypto.randomUUID()}`);
          coalescer.push("reasoning", id, delta);
          return;
        }
        coalescer.flush();
        if (type === "title") {
          setState((prev: any) => (prev ? { ...prev, title: ev.title } : prev));
          callbacksRef.current.onTitleChanged?.();
        } else if (type === "flags" || type === "queue_changed" || type === "unqueued") {
          callbacksRef.current.onSessionMetaChanged?.();
        } else if (type === "deleted") {
          callbacksRef.current.onSessionDeleted?.();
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
            if (type === "turn_end") {
              recordTurnEndFacts(ev);
              if (ev.status === "error" && ev.summary) {
                setItems((prev) => [...prev, { kind: "error", id: `err-${crypto.randomUUID()}`, text: String(ev.summary) }]);
              }
            }
            scheduleReload();
          }
          callbacksRef.current.onSessionMetaChanged?.();
        } else if ((type === "block_end" || type === "model_call") && !own) {
          closeText();
          closeReasoning();
        } else if (type === "tool_start" && !own) {
          closeText();
          closeReasoning();
          const callId = String(ev.callId || `sse-tool-${++sseToolCount}`);
          setItems((prev) =>
            startToolItem(prev, {
              callId,
              name: String(ev.name || "tool"),
              argsText: JSON.stringify(ev.args || {}),
              args: ev.args || {},
            }),
          );
        } else if (type === "tool_end" && !own) {
          const result = {
            output: String(ev.output ?? ""),
            ok: ev.ok !== false && !ev.interrupted,
            status: String(ev.status || ""),
          };
          patchItems((prev, idx) => ev.callId
            ? finishToolByCallId(prev, String(ev.callId), result, idx)
            : finishLatestToolByName(prev, String(ev.name || ""), result));
        } else if (type === "external" && !own) {
          scheduleReload(60);
        } else if (type === "changes" && !own) {
          scheduleReload(300);
        }
      },
    });
    return () => {
      cancelled = true;
      clearTimeout(reloadTimer);
      coalescer.cancel();
      if (coalescerRef.current === coalescer) coalescerRef.current = null;
      unsubscribe();
    };
  }, [sessionId, loadSession, recordTurnEndFacts, patchItems]);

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
    ownStreamRef.current = true;
    abortRef.current = new AbortController();
    const coalescer = getCoalescer();
    let openTextId: string | null = null;
    let openReasoningId: string | null = null;
    try {
      await streamAguiRun({
        sessionId,
        text,
        images: imgs,
        signal: abortRef.current.signal,
        onEvent: (ev) => {
          if (!ev || typeof ev !== "object") return;
          const type = ev.type;
          if (type === "TEXT_MESSAGE_CONTENT") {
            const id = ev.messageId || openTextId;
            if (id) coalescer.push("text", id, String(ev.delta || ""));
            return;
          }
          if (type === "REASONING_MESSAGE_CONTENT") {
            const id = ev.messageId || openReasoningId;
            if (id) coalescer.push("reasoning", id, String(ev.delta || ""));
            return;
          }
          // Structural events flush queued text/reasoning first so order and tail characters are exact.
          coalescer.flush();
          if (type === "TEXT_MESSAGE_START") {
            openTextId = ev.messageId;
            patchItems((prev, idx) => closeReasoningStream(appendAssistantDelta(prev, ev.messageId, "", idx), null, idx));
          } else if (type === "TEXT_MESSAGE_END") {
            const id = ev.messageId || openTextId;
            if (id) patchItems((prev, idx) => closeAssistantStream(prev, id, idx));
            openTextId = null;
          } else if (type === "REASONING_MESSAGE_START") {
            openReasoningId = ev.messageId;
            patchItems((prev, idx) => appendReasoningDelta(prev, ev.messageId, "", idx));
          } else if (type === "REASONING_MESSAGE_END" || type === "REASONING_END") {
            patchItems((prev, idx) => closeReasoningStream(prev, null, idx));
            if (type === "REASONING_END") openReasoningId = null;
          } else if (type === "TOOL_CALL_START") {
            patchItems((prev, idx) =>
              closeReasoningStream(startToolItem(prev, { callId: ev.toolCallId, name: String(ev.toolCallName || "tool") }), null, idx),
            );
          } else if (type === "TOOL_CALL_ARGS") {
            patchItems((prev, idx) => appendToolArgs(prev, ev.toolCallId, String(ev.delta || ""), idx));
          } else if (type === "TOOL_CALL_END") {
            patchItems((prev, idx) => finishToolByCallId(prev, ev.toolCallId, undefined, idx));
          } else if (type === "TOOL_CALL_RESULT") {
            const output = typeof ev.content === "string" ? ev.content : JSON.stringify(ev.content);
            patchItems((prev, idx) => finishToolByCallId(prev, ev.toolCallId, {
              output,
              ok: ev.ok !== false && !ev.interrupted,
              status: String(ev.status || ""),
            }, idx));
          } else if (type === "RUN_ERROR") {
            const msg = String(ev.message || "The run failed.");
            recordTurnEndFacts({ ...ev, status: "error" });
            setItems((prev) => [...prev, { kind: "error", id: `err-${crypto.randomUUID()}`, text: msg }]);
          }
        },
      });
    } catch (e) {
      if ((e as any)?.name !== "AbortError") {
        const msg = errorText(e);
        setError(msg);
        setItems((prev) => [...prev, { kind: "error", id: `err-${crypto.randomUUID()}`, text: msg }]);
      }
    } finally {
      coalescer.flush();
      ownStreamRef.current = false;
      abortRef.current = null;
      try {
        await loadSession(sessionId);
        if (stateRef.current?.title) onTitleChanged?.();
      } catch {
        // keep the streamed timeline if reload failed
      }
      onSessionMetaChanged?.();
    }
  };

  const submitMessage = useCallback(
    async (rawText: string, mode: "steer" | "queue", imgs = imagesRef.current, fileRefs = filesRef.current) => {
      const q = quotedRef.current;
      const text = rawText.trim();
      if (!text && !q && imgs.length === 0 && fileRefs.length === 0) return;
      setError("");
      setSuggestion("");
      cancelSuggestion();
      const quoteBlock = q
        ? q.text
            .trim()
            .slice(0, 1200)
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n")
        : "";
      const composedText = quoteBlock ? (text ? `${quoteBlock}\n\n${text}` : quoteBlock) : text;
      setHistoryNav((prev) => ({ list: text ? [...new Set([text, ...prev.list])].slice(0, 50) : prev.list, at: -1 }));
      const fullText = withFiles(composedText, fileRefs);
      const localImgs = imgs.map((i) => ({ name: i.name, mime: i.mime, data: i.data, url: i.url }));
      const userText = fullText || IMAGE_ONLY_TEXT;
      setItems((prev) => {
        // A failed turn can leave error/tool items after the user row; compare against the last user row.
        const last = [...prev].reverse().find((x) => x.kind === "user");
        if (last && last.text === userText &&
            last.id.startsWith("u-") && (last.imageCount || 0) === localImgs.length &&
            (last.pictures?.length || 0) === localImgs.length) {
          return prev; // failed retry: keep the existing unconfirmed user item instead of duplicating it
        }
        const next = [
          ...prev,
          {
            kind: "user" as const,
            id: `u-${crypto.randomUUID()}`,
            text: userText,
            pictures: localImgs.map((i) => i.url),
            imageCount: localImgs.length,
          },
        ];
        timelineIndexRef.current = { items: next, index: buildTimelineIndex(next) };
        return next;
      });
      scrollToEnd(true);
      cancelDictationRef.current();           // what was dictated goes with the message, not back into the input
      setDraft("");
      setQuoted(null);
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
    [cancelSuggestion, reloadAfterAction, sessionId, scrollToEnd],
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
      await downloadSessionExport(sessionId, fmt);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const stop = useCallback(async () => {
    // Optimistic terminal state: no lingering running turn while the interrupt is in flight.
    setState((prev: any) => (prev ? { ...prev, stopping: true, busy: false } : prev));
    const lastUser = [...itemsRef.current].reverse().find((x) => x.kind === "user");
    if (lastUser) {
      const key = `turn-${lastUser.id}`;
      setTurnFacts((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), status: "interrupted", at: Date.now() / 1000 } }));
    }
    setRunning(false);
    runningRef.current = false;
    try {
      await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, {});
    } catch (e) {
      setError(errorText(e));
    }
  }, [sessionId]);

  const onCardAction = useCallback((event: CardActionEvent) => {
    if (event.type === "bot_created") {
      onBotsChanged?.();
      return;
    }
    const action = normalizeCardAction(event);
    if (action.openUrl) window.open(action.openUrl, "_blank", "noopener,noreferrer");
    if (action.send) void submitMessage(action.send, "steer", [], []);
  }, [onBotsChanged, submitMessage]);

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
        const data = await readBlobAsBase64(file);
        nextImages.push({ name: file.name, mime: file.type, data, size: file.size, url: URL.createObjectURL(file) });
      } else if (asPath) {
        nextFiles.push({ name: file.name, path: (file as any).path || file.name });
      } else {
        if (file.size > 512 * 1024) {
          nextFiles.push({ name: file.name, text: lang === "zh" ? "(文件过大，未附加内容)" : "(file too large; contents not attached)" });
          continue;
        }
        const text = await readFileAsText(file);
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

  const acceptSuggestion = useCallback(() => {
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
  }, [suggestion]);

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

  const loadOlder = useCallback(async () => {
    if (!olderCursor || loadingOlder) return;
    setLoadingOlder(true);
    followingRef.current = false;
    setAtBottom(false);
    const el = logRef.current;
    const prevHeight = el?.scrollHeight || 0;
    const prevTop = el?.scrollTop || 0;
    try {
      const data = await apiGet(
        `/api/sessions/${encodeURIComponent(sessionId)}?history=recent&before=${encodeURIComponent(olderCursor)}`,
      );
      const olderItems = mapHistory(Array.isArray(data.history) ? data.history : [], sessionId, ticket, `older-${olderCursor}`);
      setItems((prev) => {
        const next = [...olderItems, ...prev];
        timelineIndexRef.current = { items: next, index: buildTimelineIndex(next) };
        return next;
      });
      setOlderCursor(data.older || null);
      requestAnimationFrame(() => {
        if (!el) return;
        programmaticRef.current = true;
        // Keep the reader's viewport anchored to the same content after prepending history.
        el.scrollTop = prevTop + (el.scrollHeight - prevHeight);
        lastScrollTopRef.current = el.scrollTop;
      });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoadingOlder(false);
    }
  }, [olderCursor, loadingOlder, sessionId, ticket]);

  const openFileFromChat = useCallback((path: string) => {
    // Files linked in replies open in the workbench file preview via a custom event.
    window.dispatchEvent(new CustomEvent("freehand-open-file", { detail: { path, sessionId } }));
  }, [sessionId]);

  useEffect(() => {
    let alive = true;
    setDeployNote("");
    apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/deploy-target`)
      .then((res) => {
        if (!alive) return;
        setDeployTarget(res?.deploy_target || null);
        setLastDeploy(res?.last_deploy || null);
      })
      .catch(() => {
        if (!alive) return;
        setDeployTarget(null);
        setLastDeploy(null);
      });
    return () => {
      alive = false;
    };
  }, [sessionId]);

  const openDeployModal = async () => {
    setDeployNote("");
    setDeployDraft({
      runner_id: deployTarget?.runner_id || "",
      local_path: deployTarget?.local_path || "",
    });
    setDeployModalOpen(true);
    try {
      const [rRes, tRes] = await Promise.all([
        apiGet("/api/runners").catch(() => ({ runners: [] })),
        apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/deploy-target`).catch(() => null),
      ]);
      setAvailRunners(Array.isArray(rRes?.runners) ? rRes.runners : []);
      if (tRes) {
        setDeployTarget(tRes.deploy_target || null);
        setLastDeploy(tRes.last_deploy || null);
      }
    } catch {
      setAvailRunners([]);
    }
  };

  const saveDeployTarget = async () => {
    setError("");
    setDeployNote("");
    try {
      const saved = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/deploy-target`, deployDraft);
      setDeployTarget(saved?.deploy_target || null);
      setLastDeploy(saved?.last_deploy || null);
      setDeployModalOpen(false);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const clearDeployTarget = async () => {
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/deploy-target`, { clear: true });
      setDeployTarget(res?.deploy_target || null);
      setDeployModalOpen(false);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const copyWithFeedback = useCallback((id: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1500);
  }, []);

  useEffect(() => {
    const updateSelection = () => {
      const container = logRef.current;
      const sel = window.getSelection();
      if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelPop(null);
        return;
      }
      const text = sel.toString().trim();
      if (!text) {
        setSelPop(null);
        return;
      }
      const range = sel.getRangeAt(0);
      const ancestor = range.commonAncestorContainer;
      if (!container.contains(ancestor)) {
        setSelPop(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setSelPop(null);
        return;
      }
      const el = ancestor.nodeType === Node.ELEMENT_NODE ? (ancestor as Element) : ancestor.parentElement;
      const role: "user" | "assistant" = el?.closest(".msg.user") ? "user" : "assistant";
      const x = Math.min(window.innerWidth - 36, Math.max(36, rect.left + rect.width / 2));
      const y = Math.max(48, rect.top - 8);
      setSelPop({ x, y, text, role });
    };
    const onPointerUp = () => window.setTimeout(updateSelection, 10);
    const onKeyUp = () => window.setTimeout(updateSelection, 10);
    const onScroll = () => setSelPop(null);
    document.addEventListener("mouseup", onPointerUp);
    document.addEventListener("keyup", onKeyUp);
    const logEl = logRef.current;
    logEl?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      document.removeEventListener("mouseup", onPointerUp);
      document.removeEventListener("keyup", onKeyUp);
      logEl?.removeEventListener("scroll", onScroll);
    };
  }, [sessionId]);

  const branchFromTurn = useCallback(async (itemId: string, turnN: number) => {
    if (branchingId !== null) return;
    setBranchingId(itemId);
    setError("");
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/branch`, { n: turnN });
      if (res?.id) {
        onSessionMetaChanged?.();
        onSelectSession?.(res.id);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBranchingId(null);
    }
  }, [branchingId, sessionId, onSessionMetaChanged, onSelectSession]);

  const quoteMessage = useCallback((role: "user" | "assistant", rawText: string) => {
    const clean = (role === "user" ? splitSentFiles(rawText).text : rawText).trim();
    if (!clean) return;
    setQuoted({ role, text: clean });
    setTimeout(() => textareaRef.current?.focus(), 0);
  }, []);

  const recallMessage = useCallback(async (n: number, originalText: string) => {
    if (recallingN !== null) return;
    setRecallingN(n);
    setError("");
    try {
      if (stateRef.current?.busy || runningRef.current) {
        await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, {}).catch(() => {});
        await new Promise((r) => setTimeout(r, 350));
      }
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/rewind`, {
        n,
        what: "conversation",
      });
      if (res?.state) setState(res.state);
      if (Array.isArray(res?.history)) {
        const mapped = mapHistory(res.history, sessionId, ticket);
        setItems((prev) => {
          const next = reconcileHistory(prev, mapped);
          timelineIndexRef.current = { items: next, index: buildTimelineIndex(next) };
          return next;
        });
      }
      const restored = splitSentFiles(originalText).text.trim();
      if (restored) {
        setDraft(restored);
        setTimeout(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(restored.length, restored.length);
          }
        }, 0);
      }
      onSessionMetaChanged?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setRecallingN(null);
    }
  }, [recallingN, sessionId, onSessionMetaChanged]);

  const busy = running || Boolean(state?.busy);
  const stopping = Boolean(state?.stopping);
  const runningSince = state?.since ? Number(state.since) * 1000 : null;
  const turns = useMemo(() => groupTurns(items, turnFacts), [items, turnFacts]);
  const summaries = useMemo(
    () =>
      turns.map((turn, index) =>
        summarizeTurn(turn, {
          busy,
          isLast: index === turns.length - 1,
          since: runningSince,
        }),
      ),
    [turns, busy, runningSince],
  );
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
  const micActive = dictation.listening || dictation.preparing;
  const micLabel = !voiceSupportedState
    ? t("Voice input is not supported in this browser")
    : micActive
      ? t("Stop dictation")
      : t("Dictate");

  const onToggleTurn = useCallback((key: string) => {
    setCollapsedTurns((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);
  const onJumpToLatest = useCallback(() => scrollToEnd(true), [scrollToEnd]);
  const onRetry = useCallback(() => {
    const last = [...itemsRef.current].reverse().find((x) => x.kind === "user");
    if (last) void submitMessage(last.text, "steer", [], []);
  }, [submitMessage]);
  const onRecallConfirm = useCallback((n: number, text: string) => setRecallConfirm({ n, text }), []);
  const onOpenChanges = useCallback(() => setChangesOpen(true), []);
  const onOpenRewind = useCallback(() => setRewindOpen(true), []);
  const onImagePreview = useCallback((src: string) => setImagePreview(src), []);
  const onSuggestion = useCallback((text: string) => void submitMessage(text, "steer", [], []), [submitMessage]);
  const onLoadOlder = useCallback(() => void loadOlder(), [loadOlder]);
  const onStop = useCallback(() => void stop(), [stop]);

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
          <button
            className={`topbar-btn ${deployTarget ? "active" : ""}`}
            onClick={() => void openDeployModal()}
            title={
              deployTarget
                ? `${t("Session deploy target")}: ${deployTarget.runner_name || deployTarget.runner_id}`
                : t("Bind deploy target machine")
            }
          >
            {deployTarget ? (
              <>
                <span className={`worker-status-dot ${deployTarget.online ? "status-done" : ""}`} />
                {deployTarget.runner_name || deployTarget.runner_id}
              </>
            ) : (
              <>🖥 {t("Deploy target")}</>
            )}
          </button>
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
        <ErrorBanner className="chat-error" onDismiss={() => setError("")}>
          {error}
        </ErrorBanner>
      ) : null}
      <Transcript
        items={items}
        turns={turns}
        summaries={summaries}
        collapsedTurns={collapsedTurns}
        disclosures={disclosures}
        busy={busy}
        stopping={stopping}
        showThinking={showThinking}
        olderCursor={olderCursor}
        loadingOlder={loadingOlder}
        loading={loading}
        atBottom={atBottom}
        sessionId={sessionId}
        ticket={ticket}
        copiedId={copiedId}
        recallingN={recallingN}
        branchingId={branchingId}
        runningSince={runningSince}
        retryNotice={state?.retry}
        transportNotice={state?.transport_notice}
        reconnecting={reconnecting}
        logRef={logRef}
        contentRef={contentRef}
        onScroll={onLogScroll}
        onWheel={onLogGesture}
        onTouchStart={onLogGesture}
        onLoadOlder={onLoadOlder}
        onJumpToLatest={onJumpToLatest}
        onToggleTurn={onToggleTurn}
        onToggleDisclosure={toggleDisclosure}
        onRetry={onRetry}
        onCopy={copyWithFeedback}
        onQuote={quoteMessage}
        onRecallConfirm={onRecallConfirm}
        onBranch={branchFromTurn}
        onOpenFile={openFileFromChat}
        onImagePreview={onImagePreview}
        onOpenChanges={onOpenChanges}
        onOpenRewind={onOpenRewind}
        onSuggestion={onSuggestion}
        onStop={onStop}
        onCardAction={onCardAction}
      />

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
        {quoted ? (
          <div className="quoted-banner" role="note">
            <div className="quoted-banner-body">
              <span className="quoted-banner-label">
                {t("Quoting")} {quoted.role === "assistant" ? t("Assistant") : t("You")}
              </span>
              <span className="quoted-banner-text">
                {quoted.text.replace(/\s+/g, " ").slice(0, 140)}
                {quoted.text.length > 140 ? "…" : ""}
              </span>
            </div>
            <button
              type="button"
              className="mini-btn"
              title={t("Cancel")}
              aria-label={t("Cancel")}
              onClick={() => setQuoted(null)}
            >
              ×
            </button>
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
            {voiceEnabled ? (
              <button
                type="button"
                className={`tool-btn mic-btn${micActive ? " listening" : ""}`}
                disabled={!voiceSupportedState}
                onClick={() => {
                  if (micActive) {
                    dictation.stop();
                    return;
                  }
                  void voiceModel.ensureReady().then((ok) => {
                    if (!ok) return;
                    heardBaseRef.current = draftRef.current;
                    void dictation.start();
                  });
                }}
                aria-pressed={dictation.listening}
                aria-busy={dictation.preparing}
                aria-label={micLabel}
                title={micLabel}
              >
                <MicIcon />
              </button>
            ) : null}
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
                  const data = await readBlobAsBase64(blob);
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
      {selPop ? (
        <button
          type="button"
          className="selection-quote-pop"
          style={{ left: `${selPop.x}px`, top: `${selPop.y}px` }}
          title={t("Quote selection")}
          aria-label={t("Quote selection")}
          onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
            quoteMessage(selPop.role, selPop.text);
            window.getSelection()?.removeAllRanges();
            setSelPop(null);
          }}
        >
          <IconQuote />
        </button>
      ) : null}
      {deployModalOpen ? (
        <Modal title={t("Session deploy target")} onClose={() => setDeployModalOpen(false)}>
          <form
            className="bot-create-form"
            onSubmit={(e) => {
              e.preventDefault();
              void saveDeployTarget();
            }}
          >
            <label>
              {t("Target machine")}
              <select
                value={deployDraft.runner_id}
                onChange={(e) => setDeployDraft({ ...deployDraft, runner_id: e.target.value })}
              >
                <option value="">{t("— Not bound —")}</option>
                {availRunners.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} ({r.online ? t("Online") : t("Offline")}
                    {r.capabilities?.os ? ` · ${r.capabilities.os}/${r.capabilities.arch}` : ""})
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("Client workspace directory (optional)")}
              <input
                value={deployDraft.local_path}
                onChange={(e) => setDeployDraft({ ...deployDraft, local_path: e.target.value })}
                placeholder="~/work"
              />
            </label>
            <div className="muted small">
              {t("AI can manage all files, Git repos, and multiple Docker services inside this machine's directory.")}
            </div>
            {lastDeploy ? (
              <div className="muted small mono">
                {t("Last deploy")}: {lastDeploy.runner_name} · {lastDeploy.job_id} ({lastDeploy.time})
              </div>
            ) : null}
            {deployNote ? <div className="card-action-status ok">{deployNote}</div> : null}
            <div className="modal-actions">
              {deployTarget ? (
                <button className="ghost danger-text" type="button" onClick={() => void clearDeployTarget()}>
                  {t("Clear binding")}
                </button>
              ) : null}
              <button className="ghost" type="button" onClick={() => setDeployModalOpen(false)}>
                {t("Cancel")}
              </button>
              <button className="primary" type="submit">
                {t("Save target")}
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
      {recallConfirm ? (
        <Modal title={t("Recall message")} onClose={() => setRecallConfirm(null)}>
          <p className="muted" style={{ marginTop: 0 }}>
            {t("This will remove this message and any replies after it, and place the original text back in the input box.")}
          </p>
          <div className="recall-preview">
            {splitSentFiles(recallConfirm.text).text.trim().slice(0, 220) || recallConfirm.text.slice(0, 220)}
          </div>
          <div className="modal-actions">
            <button className="ghost" type="button" onClick={() => setRecallConfirm(null)}>
              {t("Cancel")}
            </button>
            <button
              className="primary"
              type="button"
              disabled={recallingN !== null}
              onClick={() => {
                const target = recallConfirm;
                setRecallConfirm(null);
                void recallMessage(target.n, target.text);
              }}
            >
              {t("Confirm recall")}
            </button>
          </div>
        </Modal>
      ) : null}
      {imagePreview ? (
        <Modal title={t("Image")} onClose={() => setImagePreview(null)} wide>
          <img className="image-preview" src={imagePreview} alt="attachment" />
        </Modal>
      ) : null}
    </div>
  );
}
