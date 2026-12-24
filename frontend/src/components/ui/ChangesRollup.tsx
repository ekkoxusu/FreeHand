import { useState } from "react";
import { useI18n } from "../../i18n";
import type { ChangeFile } from "../../chat/timeline";

export interface ChangesRollupProps {
  files: ChangeFile[];
  onOpen: () => void;
  maxShown?: number;
}

/** Inline per-file +added / -deleted rollup, the same data as ChangesModal and /api/sessions/:id/changes. */
export function ChangesRollup({ files, onOpen, maxShown = 5 }: ChangesRollupProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  if (!files.length) return null;
  const added = files.reduce((sum, f) => sum + f.added, 0);
  const removed = files.reduce((sum, f) => sum + f.removed, 0);
  const shown = expanded ? files : files.slice(0, maxShown);
  const hidden = files.length - shown.length;
  return (
    <div className="changes-rollup">
      <div className="changes-rollup-head">
        <button type="button" className="changes-chip" onClick={onOpen}>
          {t("{n} files changed", { n: files.length })} · <span className="diff-added">+{added}</span>
          {" / "}
          <span className="diff-removed">−{removed}</span>
        </button>
        <button
          type="button"
          className="mini-btn"
          aria-expanded={expanded}
          aria-label={expanded ? t("Collapse changed files") : t("Expand changed files")}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "▴" : "▾"}
        </button>
      </div>
      <ul className="changes-file-list">
        {shown.map((f) => (
          <li className="changes-file-row" key={f.path}>
            <span className="changes-file-name" title={f.path}>{f.path}</span>
            <span className="changes-file-counts">
              <span className="diff-added" aria-hidden="true">+{f.added}</span>
              <span className="diff-removed" aria-hidden="true">−{f.removed}</span>
              <span className="sr-only">
                {t("+{added} added, −{removed} deleted", { added: f.added, removed: f.removed })}
              </span>
            </span>
          </li>
        ))}
      </ul>
      {hidden > 0 ? (
        <button type="button" className="link-btn small" onClick={() => setExpanded(true)}>
          {t("Show {n} more", { n: hidden })}
        </button>
      ) : null}
    </div>
  );
}
