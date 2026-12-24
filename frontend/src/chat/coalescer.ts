/** Orca-style 48ms frame coalescer for streaming text/reasoning deltas. */
export const COALESCE_WINDOW_MS = 48;

export type CoalescedKind = "text" | "reasoning";

export interface CoalescedDelta {
  kind: CoalescedKind;
  id: string;
  delta: string;
}

/**
 * Accumulates deltas by (kind, id) in arrival order and emits one batch per frame window.
 * Structural events call flush() first so tools, completion and errors are never throttled.
 */
export class DeltaCoalescer {
  private readonly pending = new Map<string, CoalescedDelta>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly windowMs: number;
  private readonly onFlush: (batch: CoalescedDelta[]) => void;

  constructor(onFlush: (batch: CoalescedDelta[]) => void, windowMs = COALESCE_WINDOW_MS) {
    this.onFlush = onFlush;
    this.windowMs = windowMs;
  }

  push(kind: CoalescedKind, id: string, delta: string): void {
    if (!id || !delta) return;
    const key = `${kind}:${id}`;
    const held = this.pending.get(key);
    if (held) held.delta += delta;
    else this.pending.set(key, { kind, id, delta });
    if (this.timer === null) {
      this.timer = setTimeout(() => this.flush(), this.windowMs);
    }
  }

  flush(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending.size) return;
    const batch = [...this.pending.values()];
    this.pending.clear();
    this.onFlush(batch);
  }

  /** Emits pending deltas when a different stream (e.g. reasoning → text) is about to start. */
  flushOtherThan(kind: CoalescedKind): void {
    for (const d of this.pending.values()) {
      if (d.kind !== kind) {
        this.flush();
        return;
      }
    }
  }

  /** Discard queued deltas without emitting (used on teardown). */
  cancel(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
  }
}
