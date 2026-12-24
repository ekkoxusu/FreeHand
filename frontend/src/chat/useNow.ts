import { useSyncExternalStore } from "react";

/**
 * One shared, visibility-gated second clock per cadence. Subscribers use useSyncExternalStore so
 * running turns share a single interval and a single commit; hidden tabs stop ticking entirely,
 * and focus resets the timer phase so the next tick lands promptly after returning.
 */
interface SharedClock {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => number;
  pause: () => void;
  resume: () => void;
  reset: () => void;
}

const NOOP_SUBSCRIBE = () => () => {};
const clocks = new Map<number, SharedClock>();
let visibilityBound = false;

function createClock(intervalMs: number): SharedClock {
  const listeners = new Set<() => void>();
  let snapshot = Date.now();
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;

  const tick = () => {
    if (typeof document !== "undefined" && document.hidden) return;
    snapshot = Date.now();
    for (const listener of listeners) listener();
  };
  const stop = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
    running = false;
  };
  const start = () => {
    if (running || listeners.size === 0 || (typeof document !== "undefined" && document.hidden)) return;
    running = true;
    tick();
    timer = setInterval(tick, intervalMs);
  };
  const resetPhase = () => {
    stop();
    start();
  };

  if (!visibilityBound && typeof document !== "undefined") {
    visibilityBound = true;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        for (const clock of clocks.values()) clock.pause();
      } else {
        for (const clock of clocks.values()) clock.resume();
      }
    });
    window.addEventListener("focus", () => {
      for (const clock of clocks.values()) clock.reset();
    });
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      start();
      return () => {
        listeners.delete(listener);
        if (!listeners.size) stop();
      };
    },
    getSnapshot: () => snapshot,
    pause: stop,
    resume: start,
    reset: resetPhase,
  };
}

function clockFor(intervalMs: number): SharedClock {
  let clock = clocks.get(intervalMs);
  if (!clock) {
    clock = createClock(intervalMs);
    clocks.set(intervalMs, clock);
  }
  return clock;
}

export function useNow(intervalMs: number, active: boolean): number {
  const clock = clockFor(intervalMs);
  return useSyncExternalStore(active ? clock.subscribe : NOOP_SUBSCRIBE, clock.getSnapshot, clock.getSnapshot);
}
