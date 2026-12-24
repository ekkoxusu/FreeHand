export interface StatBadgeProps {
  label: string;
  tone?: "neutral" | "danger" | "warn" | "ok";
  title?: string;
  className?: string;
}

/** Compact tabular stat chip shared by turn headers and tool summaries. */
export function StatBadge({ label, tone = "neutral", title, className = "" }: StatBadgeProps) {
  return (
    <span className={`stat-badge ${tone} ${className}`.trim()} title={title}>
      {label}
    </span>
  );
}
