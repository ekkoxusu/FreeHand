import { ApiClientError, apiGet, authHeaders } from "../api";

export interface AguiImageInput {
  name: string;
  mime: string;
  data: string;
}

/**
 * POST /ag-ui and stream parsed SSE JSON events to ``onEvent`` until the stream ends or is aborted.
 */
export async function streamAguiRun(opts: {
  sessionId: string;
  text: string;
  images: AguiImageInput[];
  signal: AbortSignal;
  onEvent: (ev: any) => void;
}): Promise<void> {
  const { sessionId, text, images, signal, onEvent } = opts;
  const content: any[] | string =
    images.length > 0
      ? [
          ...(text ? [{ type: "text", text }] : []),
          ...images.map((f) => ({
            type: "image",
            source: { type: "data", value: f.data, mimeType: f.mime },
          })),
        ]
      : text;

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
    signal,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiClientError(res.status, body);
  }
  if (!res.body) throw new Error("Streaming is not supported by this browser.");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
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
          onEvent(JSON.parse(raw));
        } catch {
          // ignore malformed chunk
        }
      }
    }
  }
}

export type SessionEventStatus = "connected" | "reconnecting" | "offline";

/**
 * Obtain a session-scoped ticket and subscribe to ``/api/sessions/:id/events`` via EventSource.
 * Records Last-Event-ID (event seq) and replays missed events on reconnect using ``after``;
 * native EventSource reconnects also carry the Last-Event-ID header automatically.
 * Returns a teardown callback that closes the stream and suppresses late events.
 */
export function subscribeSessionEvents(opts: {
  sessionId: string;
  onEvent: (ev: any) => void;
  onStatus?: (status: SessionEventStatus) => void;
}): () => void {
  const { sessionId, onEvent, onStatus } = opts;
  let es: EventSource | null = null;
  let cancelled = false;
  let lastEventId: string | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoff = 500;

  const connect = async (after: string | null) => {
    try {
      const scope = encodeURIComponent(`/api/sessions/${sessionId}/`);
      const data = await apiGet(`/api/ticket?scope=${scope}`);
      if (cancelled) return;
      const base = `/api/sessions/${encodeURIComponent(sessionId)}/events?ticket=${encodeURIComponent(data.ticket)}`;
      es = new EventSource(after ? `${base}&after=${encodeURIComponent(after)}` : base);
      es.onopen = () => {
        backoff = 500;
        onStatus?.("connected");
      };
      es.onmessage = (event) => {
        if (cancelled) return;
        const id = event.lastEventId || null;
        if (id) lastEventId = id;
        try {
          const ev = JSON.parse(event.data);
          if (ev && typeof ev === "object") {
            if (ev.seq !== undefined && ev.seq !== null) lastEventId = String(ev.seq);
            onEvent(ev);
          }
        } catch {
          // ignore malformed SSE frame
        }
      };
      es.onerror = () => {
        if (cancelled) return;
        onStatus?.("reconnecting");
        // EventSource reconnects automatically with Last-Event-ID; only take over when it gives up.
        if (es && es.readyState === EventSource.CLOSED && reconnectTimer === null) {
          const resumeAfter = lastEventId;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!cancelled) void connect(resumeAfter);
          }, backoff);
          backoff = Math.min(backoff * 2, 8000);
        }
      };
    } catch {
      // without a ticket the page still works through explicit reloads
      if (!cancelled) {
        onStatus?.("offline");
        if (reconnectTimer === null) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            if (!cancelled) void connect(lastEventId);
          }, backoff);
          backoff = Math.min(backoff * 2, 8000);
        }
      }
    }
  };
  const onOffline = () => {
    if (!cancelled) onStatus?.("offline");
  };
  const onOnline = () => {
    if (cancelled) return;
    const resumeAfter = lastEventId;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    // A stale EventSource can stay OPEN/CONNECTING after offline emulation; force a clean resume.
    es?.close();
    es = null;
    void connect(resumeAfter);
  };
  window.addEventListener("offline", onOffline);
  window.addEventListener("online", onOnline);
  void connect(null);

  return () => {
    cancelled = true;
    window.removeEventListener("offline", onOffline);
    window.removeEventListener("online", onOnline);
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    es?.close();
  };
}
