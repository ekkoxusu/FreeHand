import { useEffect, useState } from "react";

/**
 * One shared, visibility-gated second clock. Only the component that needs a live elapsed label should call it,
 * so ticking neither runs in a hidden tab nor re-renders the whole conversation.
 */
export function useNow(intervalMs: number, active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    let timer: number | null = null;
    const tick = () => {
      if (typeof document === "undefined" || !document.hidden) setNow(Date.now());
    };
    const start = () => {
      if (timer !== null) return;
      tick();
      timer = window.setInterval(tick, intervalMs);
    };
    const stop = () => {
      if (timer === null) return;
      window.clearInterval(timer);
      timer = null;
    };
    const onVisibility = () => (document.hidden ? stop() : start());
    start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, active]);
  return now;
}
