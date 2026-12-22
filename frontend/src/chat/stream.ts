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

/**
 * Obtain a session-scoped ticket and subscribe to ``/api/sessions/:id/events`` via EventSource.
 * Returns a teardown callback that closes the stream and suppresses late events.
 */
export function subscribeSessionEvents(opts: {
  sessionId: string;
  onEvent: (ev: any) => void;
}): () => void {
  const { sessionId, onEvent } = opts;
  let es: EventSource | null = null;
  let cancelled = false;

  const connect = async () => {
    try {
      const scope = encodeURIComponent(`/api/sessions/${sessionId}/`);
      const data = await apiGet(`/api/ticket?scope=${scope}`);
      if (cancelled) return;
      es = new EventSource(
        `/api/sessions/${encodeURIComponent(sessionId)}/events?ticket=${encodeURIComponent(data.ticket)}`,
      );
      es.onmessage = (event) => {
        if (cancelled) return;
        try {
          const ev = JSON.parse(event.data);
          if (ev && typeof ev === "object") onEvent(ev);
        } catch {
          // ignore malformed SSE frame
        }
      };
      es.onerror = () => {
        // EventSource reconnects automatically.
      };
    } catch {
      // without a ticket the page still works through explicit reloads
    }
  };
  void connect();

  return () => {
    cancelled = true;
    es?.close();
  };
}
