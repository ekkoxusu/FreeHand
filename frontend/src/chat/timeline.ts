export type Item =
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

export interface FileRef {
  name: string;
  path?: string;
  text?: string;
}

export interface ThinkingSummary {
  id: string;
  segments: string[];
  streaming: boolean;
}

export interface TimelineTurn {
  key: string;
  user: Extract<Item, { kind: "user" }> | null;
  thinking: ThinkingSummary | null;
  body: Item[];
}

export function groupTurns(items: Item[]): TimelineTurn[] {
  const turns: TimelineTurn[] = [];
  let turn: TimelineTurn | null = null;
  for (const it of items) {
    if (it.kind === "user") {
      turn = { key: `turn-${it.id}`, user: it, thinking: null, body: [] };
      turns.push(turn);
      continue;
    }
    if (!turn) {
      turn = { key: `turn-${it.id}`, user: null, thinking: null, body: [] };
      turns.push(turn);
    }
    if (it.kind === "reasoning") {
      if (!turn.thinking) turn.thinking = { id: `think-${turn.key}`, segments: [], streaming: false };
      if (it.text) turn.thinking.segments.push(it.text);
      turn.thinking.streaming = turn.thinking.streaming || Boolean(it.streaming);
    } else {
      turn.body.push(it);
    }
  }
  for (const t of turns) {
    if (t.thinking && !t.thinking.segments.length && !t.thinking.streaming) t.thinking = null;
  }
  return turns;
}

export const IMAGE_ONLY_TEXT = "(see the image)";
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export function parseArgs(text: string): any {
  try {
    return JSON.parse(text || "{}");
  } catch {
    return undefined;
  }
}

function quotePath(path: string): string {
  return JSON.stringify(path);
}

export function withFiles(text: string, files: FileRef[]): string {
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

export function splitSentFiles(text: string): { text: string; files: FileRef[] } {
  const raw = String(text || "");
  if (!raw) return { text: "", files: [] };
  const chunks = raw.split(/(\r?\n[ \t]*\r?\n)/);
  const files: FileRef[] = [];
  for (let i = 0; i < chunks.length; i += 2) {
    const block = chunks[i];
    if (!block) continue;
    const trimmed = block.trim();
    // A block that is a single path (quoted or absolute).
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
    }
  }
  return { text: files.length ? chunks.join("").trim() : raw, files };
}

export function mapHistory(history: any[], _sessionId: string, _ticket: string, prefix = "h"): Item[] {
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

export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${s}s`;
}

// ---- Shared pure streaming reducers (used by both Session SSE and AG-UI SSE) ----

export function appendAssistantDelta(items: Item[], id: string, delta: string): Item[] {
  if (!items.some((x) => x.id === id && x.kind === "assistant")) {
    return [...items, { kind: "assistant", id, text: delta, streaming: true }];
  }
  return items.map((x) => (x.id === id && x.kind === "assistant" ? { ...x, text: x.text + delta } : x));
}

export function closeAssistantStream(items: Item[], id: string): Item[] {
  return items.map((x) => (x.id === id && x.kind === "assistant" ? { ...x, streaming: false } : x));
}

export function appendReasoningDelta(items: Item[], id: string, delta: string): Item[] {
  if (!items.some((x) => x.id === id && x.kind === "reasoning")) {
    return [...items, { kind: "reasoning", id, text: delta, streaming: true }];
  }
  return items.map((x) => (x.id === id && x.kind === "reasoning" ? { ...x, text: x.text + delta } : x));
}

export function closeReasoningStream(items: Item[], id?: string | null): Item[] {
  return items.map((x) =>
    x.kind === "reasoning" && (!id || x.id === id) ? { ...x, streaming: false } : x,
  );
}

export function startToolItem(
  items: Item[],
  opts: { callId: string; name: string; args?: any; argsText?: string },
): Item[] {
  return [
    ...items,
    {
      kind: "tool",
      id: opts.callId,
      callId: opts.callId,
      name: opts.name,
      argsText: opts.argsText ?? "",
      ...(opts.args !== undefined ? { args: opts.args } : {}),
      done: false,
    },
  ];
}

export function appendToolArgs(items: Item[], callId: string, delta: string): Item[] {
  return items.map((x) => {
    if (x.kind !== "tool" || x.callId !== callId) return x;
    const argsText = x.argsText + delta;
    return { ...x, argsText, args: parseArgs(argsText) };
  });
}

export function finishToolByCallId(items: Item[], callId: string, output?: string): Item[] {
  return items.map((x) =>
    x.kind === "tool" && x.callId === callId
      ? { ...x, ...(output !== undefined ? { output } : {}), done: true }
      : x,
  );
}

export function finishLatestToolByName(
  items: Item[],
  name: string,
  result: { output: string; ok: boolean; status: string },
): Item[] {
  for (let i = items.length - 1; i >= 0; i--) {
    const x = items[i];
    if (x.kind === "tool" && !x.done && x.name === name) {
      const next = [...items];
      next[i] = { ...x, done: true, ...result };
      return next;
    }
  }
  return items;
}
