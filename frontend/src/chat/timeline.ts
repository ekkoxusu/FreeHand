export type Item =
  | {
      kind: "user";
      id: string;
      text: string;
      pictures?: string[];
      imageCount?: number;
      queued?: boolean;
      n?: number;
      at?: number;
    }
  | { kind: "assistant"; id: string; text: string; streaming?: boolean; cut?: boolean; at?: number }
  | { kind: "reasoning"; id: string; text: string; streaming?: boolean; at?: number; endedAt?: number }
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
      at?: number;
    }
  | { kind: "error"; id: string; text: string; at?: number }
  | { kind: "notice"; id: string; text: string; at?: number }
  | { kind: "changes"; id: string; files: any[]; commit?: string; to?: string; at?: number }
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
  startedAt?: number;
  endedAt?: number;
}

export interface TurnFacts {
  elapsed_s?: number | null;
  model_calls?: number | null;
  tool_calls?: number | null;
  bash_calls?: number | null;
  failed_calls?: number | null;
  interrupted_calls?: number | null;
  status?: string | null;
  outcome?: string | null;
  at?: number | null;
  startedAt?: number | null;
}

export interface TimelineTurn {
  key: string;
  user: Extract<Item, { kind: "user" }> | null;
  thinking: ThinkingSummary | null;
  body: Item[];
  facts?: TurnFacts | null;
}

export type TurnStatus = "running" | "completed" | "failed" | "interrupted";

export interface TurnStats {
  status: TurnStatus;
  elapsedSeconds: number | null;
  toolCalls: number;
  failedCalls: number;
  interruptedCalls: number;
  bashCalls: number;
  modelCalls: number | null;
  changedFiles: number;
  added: number;
  removed: number;
  source: "journal" | "derived";
}

export interface ChangeFile {
  path: string;
  status: string;
  added: number;
  removed: number;
}

export function groupTurns(items: Item[], facts?: Map<string, TurnFacts> | Record<string, TurnFacts>): TimelineTurn[] {
  const turns: TimelineTurn[] = [];
  let turn: TimelineTurn | null = null;
  for (const it of items) {
    if (it.kind === "user") {
      turn = { key: `turn-${it.id}`, user: it, thinking: null, body: [] };
      if (it.at !== undefined) turn.facts = { startedAt: it.at };
      turns.push(turn);
      continue;
    }
    if (!turn) {
      turn = { key: `turn-${it.id}`, user: null, thinking: null, body: [] };
      turns.push(turn);
    }
    if (it.kind === "reasoning") {
      if (!turn.thinking) {
        turn.thinking = { id: `think-${turn.key}`, segments: [], streaming: false };
        if (it.at !== undefined) turn.thinking.startedAt = it.at;
      }
      if (it.text) turn.thinking.segments.push(it.text);
      turn.thinking.streaming = turn.thinking.streaming || Boolean(it.streaming);
      if (it.endedAt !== undefined) turn.thinking.endedAt = it.endedAt;
      else if (it.at !== undefined) turn.thinking.endedAt = it.at;
    } else {
      turn.body.push(it);
    }
  }
  for (const t of turns) {
    if (t.thinking && !t.thinking.segments.length && !t.thinking.streaming) t.thinking = null;
    if (t.thinking && t.thinking.startedAt != null &&
        (t.thinking.endedAt == null || t.thinking.endedAt <= t.thinking.startedAt)) {
      const nextAt = t.body.find((it) => (it as { at?: number }).at != null) as { at?: number } | undefined;
      const endedAt = nextAt?.at ?? (facts instanceof Map ? facts.get(t.key)?.at : (facts?.[t.key]?.at));
      if (endedAt != null && endedAt > t.thinking.startedAt) t.thinking.endedAt = endedAt;
    }
    if (facts) {
      const f = facts instanceof Map ? facts.get(t.key) : facts[t.key];
      if (f) t.facts = f;
    }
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
        at: finiteOrNull(h.at) ?? undefined,
      });
    } else if (h.type === "shared") {
      items.push({ kind: "notice", id: `${prefix}-shared-${i}`, text: String(h.text || "") });
    } else if (h.type === "assistant") {
      items.push({
        kind: "assistant", id: `${prefix}-assistant-${i}`, text: String(h.text ?? ""),
        cut: Boolean(h.cut), at: finiteOrNull(h.at) ?? undefined,
      });
    } else if (h.type === "thought") {
      items.push({
        kind: "reasoning", id: `${prefix}-thought-${i}`, text: String(h.text ?? ""),
        at: finiteOrNull(h.at) ?? undefined,
      });
    } else if (h.type === "finish") {
      if (h.summary) items.push({ kind: "notice", id: `${prefix}-finish-${i}`, text: String(h.summary) });
    } else if (h.type === "render_ui") {
      const args = h.args && typeof h.args === "object" ? h.args : {};
      items.push({
        kind: "tool",
        id: `${prefix}-ui-${i}`,
        callId: String(h.callId || `${prefix}-ui-${i}`),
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
        callId: String(h.callId || `${prefix}-tool-${i}`),
        name: String(h.name || "tool"),
        argsText: JSON.stringify(h.args || {}),
        args: h.args || {},
        output: String(h.output ?? ""),
        ok: h.ok !== false,
        status: String(h.status || ""),
        done: Boolean(h.done),
        at: finiteOrNull(h.at) ?? undefined,
      });
    } else if (h.type === "changes") {
      const files = Array.isArray(h.files) ? h.files : [];
      if (files.length) items.push({
        kind: "changes", id: `${prefix}-changes-${i}`, files, commit: h.commit, to: h.to,
        at: finiteOrNull(h.at) ?? undefined,
      });
    } else if (h.type === "turn_end" && h.status === "error") {
      items.push({
        kind: "error", id: `${prefix}-error-${i}`,
        text: String(h.summary || "The run failed."), at: finiteOrNull(h.at) ?? undefined,
      });
    } else if (h.type === "turn_end" && h.status === "stopped_refusal") {
      items.push({
        kind: "notice", id: `${prefix}-refusal-${i}`,
        text: "The model refused this request.", at: finiteOrNull(h.at) ?? undefined,
      });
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

/** Orca-style duration wording: "1 分 5 秒" in Chinese, "1m 5s" in English; never NaN/undefined. */
export function formatTurnDuration(seconds: number | null | undefined, lang: "en" | "zh" = "en"): string {
  const value = Number(seconds);
  const s = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  if (lang === "zh") {
    if (hours) return `${hours} 小时 ${minutes} 分 ${rest} 秒`;
    if (minutes) return `${minutes} 分 ${rest} 秒`;
    return `${rest} 秒`;
  }
  if (hours) return `${hours}h ${minutes}m ${rest}s`;
  if (minutes) return `${minutes}m ${rest}s`;
  return `${rest}s`;
}

function finiteOrNull(value: unknown): number | null {
  const n = Number(value);
  return value !== null && value !== undefined && value !== "" && Number.isFinite(n) ? n : null;
}

/** Orca 口径: failedCallCount = max(failed 状态数, isError 结果数); interrupted 单列。 */
export function summarizeToolRuns(items: Item[]): {
  callCount: number;
  failedCallCount: number;
  interruptedCallCount: number;
  bashCalls: number;
} {
  let callCount = 0;
  let failedStateCount = 0;
  let errorResultCount = 0;
  let interruptedCallCount = 0;
  let bashCalls = 0;
  for (const it of items) {
    if (it.kind !== "tool") continue;
    callCount += 1;
    if (it.name === "bash") bashCalls += 1;
    const status = String(it.status || "").toLowerCase();
    const interrupted = status === "interrupted" || status === "stopped" ||
      status.includes("interrupted") || status.includes("killed");
    if (interrupted) interruptedCallCount += 1;
    if (status === "failed" || status === "error") failedStateCount += 1;
    if (it.ok === false && !interrupted) errorResultCount += 1;
  }
  return {
    callCount,
    failedCallCount: Math.max(failedStateCount, errorResultCount),
    interruptedCallCount,
    bashCalls,
  };
}

/** Per-file +N/-M totals from `changes` items, the same data as /api/sessions/:id/changes and ChangesModal. */
export function changeFilesOf(items: Item[]): ChangeFile[] {
  const byPath = new Map<string, ChangeFile>();
  for (const it of items) {
    if (it.kind !== "changes" || !Array.isArray(it.files)) continue;
    for (const raw of it.files) {
      if (typeof raw === "string") {
        if (!byPath.has(raw)) byPath.set(raw, { path: raw, status: "modified", added: 0, removed: 0 });
        continue;
      }
      if (!raw || typeof raw !== "object") continue;
      const path = String(raw.path || raw.file || "");
      if (!path) continue;
      byPath.set(path, {
        path,
        status: String(raw.status || ""),
        added: Math.max(0, Number(raw.added) || 0),
        removed: Math.max(0, Number(raw.deleted ?? raw.removed) || 0),
      });
    }
  }
  return [...byPath.values()];
}

export function summarizeChanges(items: Item[]): { files: number; added: number; removed: number } {
  const list = changeFilesOf(items);
  return {
    files: list.length,
    added: list.reduce((sum, f) => sum + f.added, 0),
    removed: list.reduce((sum, f) => sum + f.removed, 0),
  };
}

/** Turn facts keyed by the groupTurns() key, read from history's turn_end records (journal source of truth). */
export function mapHistoryTurnFacts(history: any[], prefix = "h"): Map<string, TurnFacts> {
  const facts = new Map<string, TurnFacts>();
  let current: string | null = null;
  history.forEach((h, i) => {
    if (!h || typeof h !== "object") return;
    if (h.type === "user") {
      current = `turn-${prefix}-user-${i}`;
      facts.set(current, { startedAt: finiteOrNull(h.at) });
      return;
    }
    if (!current) return;
    const entry = facts.get(current) || {};
    const at = finiteOrNull(h.at);
    if (at !== null) entry.at = at;
    if (h.type === "turn_end") {
      for (const key of ["elapsed_s", "model_calls", "tool_calls", "bash_calls",
                         "failed_calls", "interrupted_calls", "status", "outcome"] as const) {
        const val = h[key];
        if (val !== undefined && val !== null) (entry as any)[key] = val;
      }
    }
    facts.set(current, entry);
  });
  return facts;
}

function turnStatusOf(facts: TurnFacts | null | undefined, body: Item[], busy: boolean,
                      isLast: boolean): TurnStatus {
  const raw = facts?.status ? String(facts.status) : "";
  if (raw) {
    if (raw === "replied" || raw === "done" || raw === "completed") return "completed";
    if (raw === "interrupted" || raw === "cancelled") return "interrupted";
    if (raw === "running") return "running";
    return "failed";
  }
  if (body.some((it) => it.kind === "error")) return "failed";
  if (body.some((it) => it.kind === "notice" && /stopped|interrupt|中断/i.test(it.text))) return "interrupted";
  return busy && isLast ? "running" : "completed";
}

/** Host-recorded turn facts take precedence; derived counts from items fill in for older sessions. */
export function summarizeTurn(
  turn: TimelineTurn,
  opts: { busy?: boolean; isLast?: boolean; since?: number | null; now?: number } = {},
): TurnStats {
  const facts = turn.facts || null;
  const tools = summarizeToolRuns(turn.body);
  const changes = summarizeChanges(turn.body);
  const status = turnStatusOf(facts, turn.body, Boolean(opts.busy), Boolean(opts.isLast));
  let elapsedSeconds = finiteOrNull(facts?.elapsed_s);
  if (elapsedSeconds === null && status === "running" && opts.since && opts.now) {
    elapsedSeconds = Math.max(0, Math.floor((opts.now - Number(opts.since)) / 1000));
  }
  if (elapsedSeconds === null && facts?.startedAt != null) {
    const lastItem = [...turn.body].reverse()
      .find((it) => (it as { at?: number }).at != null) as { at?: number } | undefined;
    const observedAt = facts.at ?? lastItem?.at;
    if (observedAt != null) {
      elapsedSeconds = Math.max(0, Math.round(Number(observedAt) - Number(facts.startedAt)));
    }
  }
  return {
    status,
    elapsedSeconds,
    toolCalls: finiteOrNull(facts?.tool_calls) ?? tools.callCount,
    failedCalls: finiteOrNull(facts?.failed_calls) ?? tools.failedCallCount,
    interruptedCalls: finiteOrNull(facts?.interrupted_calls) ?? tools.interruptedCallCount,
    bashCalls: finiteOrNull(facts?.bash_calls) ?? tools.bashCalls,
    modelCalls: finiteOrNull(facts?.model_calls),
    changedFiles: changes.files,
    added: changes.added,
    removed: changes.removed,
    source: facts && (facts.status || facts.elapsed_s != null || facts.tool_calls != null) ? "journal" : "derived",
  };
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
    return [...items, { kind: "reasoning", id, text: delta, streaming: true, at: Date.now() / 1000 }];
  }
  return items.map((x) => (x.id === id && x.kind === "reasoning" ? { ...x, text: x.text + delta } : x));
}

export function closeReasoningStream(items: Item[], id?: string | null): Item[] {
  const endedAt = Date.now() / 1000;
  return items.map((x) =>
    x.kind === "reasoning" && (!id || x.id === id) ? { ...x, streaming: false, endedAt } : x,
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

export function finishToolByCallId(
  items: Item[],
  callId: string,
  result?: string | { output?: string; ok?: boolean; status?: string; interrupted?: boolean },
): Item[] {
  const patch = typeof result === "string"
    ? { output: result }
    : result
      ? {
          ...(result.output !== undefined ? { output: result.output } : {}),
          ...(result.ok !== undefined ? { ok: result.ok } : {}),
          ...(result.status !== undefined ? { status: result.status } : {}),
        }
      : {};
  return items.map((x) =>
    x.kind === "tool" && x.callId === callId ? { ...x, ...patch, done: true } : x,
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
