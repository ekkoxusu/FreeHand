import type { ReactNode } from "react";

interface Props {
  title: ReactNode;
  detail?: ReactNode;
  children?: ReactNode;
  className?: string;
}

export function SettingCard({ title, detail, children, className }: Props) {
  return (
    <div className={`setting-card ${className || ""}`}>
      <div className="setting-card-text">
        <div className="setting-label">{title}</div>
        {detail ? <div className="setting-desc">{detail}</div> : null}
      </div>
      {children ? <div className="setting-card-controls">{children}</div> : null}
    </div>
  );
}
