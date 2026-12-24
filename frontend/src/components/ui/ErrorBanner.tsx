import type { ReactNode } from "react";

interface Props {
  children: ReactNode;
  onDismiss?: () => void;
  className?: string;
  role?: "alert" | "status";
  dismissLabel?: string;
}

export function ErrorBanner({ children, onDismiss, className, role = "alert", dismissLabel = "Dismiss" }: Props) {
  return (
    <div className={`error-banner ${className || ""}`} role={role}>
      {children}
      {onDismiss ? (
        <button type="button" className="mini-btn" onClick={onDismiss} aria-label={dismissLabel}>
          ✕
        </button>
      ) : null}
    </div>
  );
}
