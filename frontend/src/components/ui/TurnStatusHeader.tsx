import { useI18n } from "../../i18n";
import { formatTurnDuration, type TurnStats } from "../../chat/timeline";
import { useNow } from "../../chat/useNow";
import { StatBadge } from "./StatBadge";

export interface TurnStatusHeaderProps {
  stats: TurnStats;
  expanded: boolean;
  onToggle: () => void;
  /** Epoch milliseconds when the running turn began; drives the local 1s clock. */
  runningSince?: number | null;
  stopping?: boolean;
}

/** Orca-style clickable turn header: status + duration + call/failure counts, collapsing the turn's details. */
export function TurnStatusHeader({ stats, expanded, onToggle, runningSince, stopping }: TurnStatusHeaderProps) {
  const { t, lang } = useI18n();
  const now = useNow(1000, stats.status === "running" && Boolean(runningSince));
  const liveSeconds = stats.status === "running" && runningSince
    ? Math.max(0, Math.floor((now - Number(runningSince)) / 1000))
    : stats.elapsedSeconds;
  const duration = formatTurnDuration(liveSeconds, lang);
  const headline = stats.status === "running"
    ? stopping ? t("Stopping…") : t("Working for {duration}", { duration })
    : stats.status === "completed"
      ? t("Worked for {duration}", { duration })
      : stats.status === "interrupted"
        ? t("Interrupted after {duration}", { duration })
        : t("Failed after {duration}", { duration });

  return (
    <div className="turn-status-row">
      <button
        type="button"
        className={`turn-status-header ${stats.status}`}
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="turn-status-chevron" aria-hidden="true">{expanded ? "▾" : "▸"}</span>
        {stats.status === "running" ? <span className="spinner" aria-hidden="true" /> : null}
        <span className="turn-status-time">{headline}</span>
        <span className="turn-status-badges">
          {stats.toolCalls > 0 ? (
            <StatBadge label={t("{n} tool calls", { n: stats.toolCalls })} />
          ) : null}
          {stats.failedCalls > 0 ? (
            <StatBadge tone="danger" label={t("{n} failed", { n: stats.failedCalls })} />
          ) : null}
          {stats.interruptedCalls > 0 ? (
            <StatBadge tone="warn" label={t("{n} interrupted", { n: stats.interruptedCalls })} />
          ) : null}
          {stats.changedFiles > 0 ? (
            <StatBadge label={t("{n} files changed", { n: stats.changedFiles })} />
          ) : null}
        </span>
      </button>
    </div>
  );
}
