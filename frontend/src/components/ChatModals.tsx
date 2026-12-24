import { useCallback, useEffect, useState } from "react";
import { ApiClientError, apiGet, apiPost, copyText, errorText } from "../api";
import { useI18n } from "../i18n";
import { Modal } from "./Modal";
import { ErrorBanner } from "./ui/ErrorBanner";

export interface RewindHistoryEntry {
  kind: string;
  id: string;
  text?: string;
  n?: number;
}

export function ModelPicker({
  sessionId,
  current,
  effort,
  efforts,
  onClose,
  onPick,
  onEffort,
}: {
  sessionId: string;
  current: string;
  effort: string;
  efforts: string[];
  onClose: () => void;
  onPick: (model: string) => void;
  onEffort: (value: string) => void;
}) {
  const { t } = useI18n();
  const [models, setModels] = useState<string[]>([]);
  const [manual, setManual] = useState(current);
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/models`)
      .then((data) => {
        setModels(Array.isArray(data.models) ? data.models : []);
        setError("");
      })
      .catch((e) => {
        if (e instanceof ApiClientError) setError(e.message);
        else setError(errorText(e));
      })
      .finally(() => setLoading(false));
  }, [sessionId]);

  const shown = models.filter((m) => m.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <Modal title={t("Model and reasoning effort")} onClose={onClose}>
      <div className="model-picker">
        {efforts.length ? (
          <div className="effort-row" role="group" aria-label={t("Reasoning effort")}>
            <span className="effort-row-label">{t("Reasoning effort")}</span>
            {!effort ? (
              <button type="button" className="chip active" aria-pressed="true">
                {t("Default")}
              </button>
            ) : null}
            {efforts.map((eff: string) => (
              <button
                key={eff}
                type="button"
                className={eff === effort ? "chip active" : "chip"}
                aria-pressed={eff === effort}
                onClick={() => onEffort(eff)}
              >
                {eff}
              </button>
            ))}
          </div>
        ) : null}
        <input
          autoFocus
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t("Search models…")}
          aria-label={t("Search models…")}
        />
        {error ? <ErrorBanner className="small">{error}</ErrorBanner> : null}
        {loading ? <div className="muted small">{t("Loading models…")}</div> : null}
        <div className="model-list">
          {shown.map((m) => (
            <button key={m} className={m === current ? "model-option active" : "model-option"} onClick={() => onPick(m)}>
              <span>{m}</span>
              {m === current ? <span className="mini-tag">{t("Current")}</span> : null}
            </button>
          ))}
          {!loading && !shown.length ? <div className="muted small">{t("No models listed; enter a model ID manually")}</div> : null}
        </div>
        <form
          className="manual-model"
          onSubmit={(e) => {
            e.preventDefault();
            if (manual.trim()) onPick(manual.trim());
          }}
        >
          <input value={manual} onChange={(e) => setManual(e.target.value)} placeholder={t("Override model ID")} />
          <button className="primary" type="submit" disabled={!manual.trim()}>
            {t("Use")}
          </button>
        </form>
      </div>
    </Modal>
  );
}

export function ContextModal({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const { t } = useI18n();
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/context`)
      .then(setData)
      .catch((e) => setError(errorText(e)));
  }, [sessionId]);
  const colors: Record<string, string> = {
    user: "#3a78ff",
    assistant: "#7a4dff",
    reasoning: "#d43dd0",
    call: "#ff4d8d",
    result: "#ff8a2a",
    note: "#9aa0a8",
  };
  const labels: Record<string, string> = {
    user: t("User"),
    assistant: t("Assistant"),
    reasoning: t("Thinking"),
    call: t("Calls"),
    result: t("Output"),
    note: t("Notes"),
  };
  return (
    <Modal title={t("The model's context")} onClose={onClose} wide>
      {error ? <ErrorBanner>{error}</ErrorBanner> : null}
      {!data ? (
        <div className="muted">{t("Loading…")}</div>
      ) : (
        <div className="context-view">
          <p className="muted small">
            {data.items.length} {t("items")}, {data.tokens || 0} {t("tokens")}
            {data.window ? ` / ${data.window}` : ""}. {t("The model edits this transcript itself; nothing here changes it.")}
          </p>
          <div className="ctx-strip">
            {data.items.map((item: any, i: number) => (
              <i
                key={i}
                style={{ flexGrow: Math.max(item.tokens, 1), background: colors[item.kind] || "#888" }}
                title={`${labels[item.kind] || item.kind} · ${item.tokens}`}
              />
            ))}
          </div>
          <div className="ctx-legend">
            {Object.entries(colors).map(([kind, color]) => {
              const sum = data.items.filter((it: any) => it.kind === kind).reduce((n: number, it: any) => n + it.tokens, 0);
              if (!sum) return null;
              return (
                <span key={kind}>
                  <i style={{ background: color }} /> {labels[kind]} {sum}
                </span>
              );
            })}
          </div>
          <div className="ctx-table-wrap">
            <table className="ctx-table">
              <thead>
                <tr>
                  <th>{t("Type")}</th>
                  <th>{t("tokens")}</th>
                  <th>{t("Details")}</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item: any, i: number) => (
                  <tr key={i}>
                    <td style={{ color: colors[item.kind] }}>{labels[item.kind] || item.kind}</td>
                    <td>{item.tokens}</td>
                    <td className="preview-cell">
                      {item.preview}
                      {item.images ? ` [${item.images} ${t("Images")}]` : ""}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="modal-actions">
            <button
              className="ghost"
              onClick={() => {
                void copyText(data.path || "").catch(() => {});
              }}
            >
              {t("Copy path")}
            </button>
            <span className="mono small muted">{data.path}</span>
          </div>
        </div>
      )}
    </Modal>
  );
}

export function ChangesModal({
  sessionId,
  onClose,
  onChanged,
}: {
  sessionId: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t } = useI18n();
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/changes`)
      .then(setData)
      .catch((e) => setError(errorText(e)));
  }, [sessionId]);
  useEffect(load, [load]);
  const revert = async (path: string) => {
    if (!window.confirm(`${t("Revert")} ${path}?`)) return;
    setBusy(true);
    try {
      await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/revert-files`, { paths: [path] });
      load();
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t("Changes")} onClose={onClose} wide>
      {error ? <ErrorBanner>{error}</ErrorBanner> : null}
      {!data ? (
        <div className="muted">{t("Loading changes…")}</div>
      ) : data.off ? (
        <div className="muted">{data.off}</div>
      ) : !data.files?.length ? (
        <div className="muted">{t("No changes yet")}</div>
      ) : (
        <div className="changes-view">
          <div className="changes-head">
            <span>
              {data.files.length} {t("files")} {data.label ? `· ${t("Changes since")} “${data.label}”` : ""}
            </span>
            <button
              className="ghost"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/undo`, {});
                  load();
                  onChanged();
                } catch (e) {
                  setError(errorText(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t("Undo these changes")}
            </button>
          </div>
          <div className="changed-files">
            {data.files.map((f: any) => (
              <div className="changed-row" key={f.path}>
                <span className="file-name">{f.path}</span>
                <span className="plus">+{f.added ?? 0}</span>
                <span className="minus">−{f.deleted ?? 0}</span>
                <button className="mini-btn" disabled={busy} onClick={() => void revert(f.path)}>
                  {t("Revert")}
                </button>
              </div>
            ))}
          </div>
          {data.patch ? <pre className="diff-text">{data.patch}</pre> : null}
        </div>
      )}
    </Modal>
  );
}

export function RewindModal({
  sessionId,
  history,
  onClose,
  onDone,
}: {
  sessionId: string;
  history: RewindHistoryEntry[];
  onClose: () => void;
  onDone: (text: string, pictures?: string[]) => void;
}) {
  const { t } = useI18n();
  const [target, setTarget] = useState<{ n: number; text: string } | null>(null);
  const [preview, setPreview] = useState<any>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const userItems = history.filter((it) => it.kind === "user" && typeof it.n === "number");
  const pick = async (n: number, text: string) => {
    setTarget({ n, text });
    setPreview(null);
    setError("");
    try {
      const res = await apiGet(`/api/sessions/${encodeURIComponent(sessionId)}/rewind-preview?n=${n}`);
      setPreview(res);
    } catch (e) {
      setError(errorText(e));
    }
  };
  const confirm = async (revertFiles: boolean) => {
    if (!target) return;
    setBusy(true);
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/rewind`, {
        n: target.n,
        what: revertFiles ? "both" : "conversation",
      });
      onDone(res.text || "", res.pictures || []);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const branch = async (n: number) => {
    setBusy(true);
    try {
      const res = await apiPost(`/api/sessions/${encodeURIComponent(sessionId)}/branch`, { n });
      if (res?.id) window.location.hash = `#${res.id}`;
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const files = preview?.files || [];
  const canRevert = Boolean(target && !preview?.off && files.length);
  return (
    <Modal title={t("Go back to an earlier message")} onClose={onClose}>
      {error ? <ErrorBanner>{error}</ErrorBanner> : null}
      {!target ? (
        <div className="rewind-list">
          {userItems.length === 0 ? <div className="muted">{t("Nothing to go back to yet")}</div> : null}
          {userItems.map((it) => (
            <div className="rewind-row" key={it.id}>
              <button className="rewind-choice" onClick={() => void pick(it.n!, it.text || "")}>
                <span className="rewind-n">#{it.n}</span>
                <span className="rewind-text">{(it.text || "").slice(0, 160)}</span>
              </button>
              <button className="mini-btn" disabled={busy} onClick={() => void branch(it.n!)}>
                {t("Branch into a new chat")}
              </button>
            </div>
          ))}
        </div>
      ) : (
        <div className="rewind-confirm-box">
          <p>{t("The conversation will go back to before this message.")}</p>
          <blockquote>{target.text.slice(0, 400)}</blockquote>
          {preview?.off ? <div className="notice-line">{preview.off}</div> : null}
          {files.length ? (
            <div className="muted small">
              {files.length} {t("files")}: {files.map((f: any) => f.path).slice(0, 6).join(", ")}
            </div>
          ) : null}
          <div className="modal-actions">
            <button className="ghost" onClick={() => setTarget(null)}>
              {t("Cancel")}
            </button>
            {canRevert ? (
              <button className="primary danger" disabled={busy} onClick={() => void confirm(true)}>
                {t("Rewind")} + {t("Revert file changes")}
              </button>
            ) : null}
            <button className="primary" disabled={busy} onClick={() => void confirm(false)}>
              {t("Rewind")}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
