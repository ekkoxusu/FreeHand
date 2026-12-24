import { useCallback, useEffect, useMemo, useState } from "react";
import { apiGet, apiPatch, apiPost, errorText } from "../../api";
import { useI18n } from "../../i18n";
import { Modal } from "../Modal";
import { ErrorBanner } from "./ErrorBanner";
import { StatBadge } from "./StatBadge";

const STATUSES = ["planned", "in_progress", "waiting", "needs_you", "done", "canceled"] as const;
type ItemStatus = (typeof STATUSES)[number];
type Tone = "neutral" | "danger" | "warn" | "ok";

const TONE: Record<ItemStatus, Tone> = {
  planned: "neutral",
  in_progress: "neutral",
  waiting: "neutral",
  needs_you: "warn",
  done: "ok",
  canceled: "neutral",
};

interface Filter {
  status: string;
  assignee: string;
  includeDone: boolean;
}

function formatTime(value: unknown): string {
  const seconds = Number(value || 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  return new Date(seconds * 1000).toLocaleString();
}

function statusTone(status: string): Tone {
  return TONE[status as ItemStatus] || "neutral";
}

/** Shared Items (任务板) board: status groups, cross-bot assignment and a detail modal with comments. */
export function ItemsBoard() {
  const { t } = useI18n();
  const [items, setItems] = useState<any[]>([]);
  const [bots, setBots] = useState<any[]>([]);
  const [filters, setFilters] = useState<Filter>({ status: "", assignee: "", includeDone: false });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<any>(null);
  const [commentText, setCommentText] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError("");
      try {
        const params = new URLSearchParams();
        if (filters.status) params.set("status", filters.status);
        if (filters.assignee) params.set("assignee", filters.assignee);
        if (filters.includeDone) params.set("include_done", "1");
        const query = params.toString();
        const data = await apiGet(`/api/items${query ? `?${query}` : ""}`);
        setItems(Array.isArray(data.items) ? data.items : []);
      } catch (e) {
        setError(errorText(e));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [filters],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    apiGet("/api/bots")
      .then((data) => setBots(Array.isArray(data.bots) ? data.bots : []))
      .catch(() => setBots([]));
  }, []);

  const botName = (id: string) => {
    const found = bots.find((b: any) => b.id === id);
    return found ? found.name || found.id : id;
  };

  const groups = useMemo(
    () =>
      STATUSES.map((status) => ({
        status,
        rows: items.filter((item: any) => item.status === status),
      })).filter((group) => group.rows.length > 0),
    [items],
  );

  const openItem = async (id: string) => {
    setError("");
    try {
      const data = await apiGet(`/api/items/${encodeURIComponent(id)}`);
      setDetail(data.item || null);
      setCommentText("");
    } catch (e) {
      setError(errorText(e));
    }
  };

  const patchItem = async (body: Record<string, unknown>) => {
    if (!detail) return;
    setBusy(true);
    setError("");
    try {
      const data = await apiPatch(`/api/items/${encodeURIComponent(detail.id)}`, body);
      if (data.item) setDetail(data.item);
      await load(true);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const submitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !commentText.trim()) return;
    setBusy(true);
    setError("");
    try {
      const data = await apiPost(`/api/items/${encodeURIComponent(detail.id)}/comments`, {
        text: commentText.trim(),
      });
      if (data.item) setDetail(data.item);
      setCommentText("");
      await load(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="items-board">
      <div className="items-toolbar">
        <label className="items-filter">
          {t("Status")}
          <select
            name="itemStatus"
            value={filters.status}
            onChange={(e) => setFilters({ ...filters, status: e.target.value })}
          >
            <option value="">{t("All")}</option>
            {STATUSES.map((status) => (
              <option key={status} value={status}>
                {t(status)}
              </option>
            ))}
          </select>
        </label>
        <label className="items-filter">
          {t("Assignee")}
          <select
            name="itemAssignee"
            value={filters.assignee}
            onChange={(e) => setFilters({ ...filters, assignee: e.target.value })}
          >
            <option value="">{t("All")}</option>
            {bots.map((b: any) => (
              <option key={b.id} value={b.id}>
                {b.name || b.id}
              </option>
            ))}
          </select>
        </label>
        <label className="checkbox-row items-filter-check">
          <input
            type="checkbox"
            name="includeDone"
            checked={filters.includeDone}
            onChange={(e) => setFilters({ ...filters, includeDone: e.target.checked })}
          />
          <span>{t("Show done/canceled")}</span>
        </label>
        <button type="button" className="mini-btn" onClick={() => void load()}>
          {t("Refresh")}
        </button>
      </div>
      {error && !detail ? (
        <ErrorBanner className="items-error" onDismiss={() => setError("")}>
          {error}
        </ErrorBanner>
      ) : null}
      {loading ? (
        <div className="items-loading muted small">
          <span className="spinner" aria-hidden="true" /> {t("Loading…")}
        </div>
      ) : null}
      {!loading && items.length === 0 ? (
        <div className="empty-hint small">{t("No items yet")}</div>
      ) : null}
      {groups.map((group) => (
        <section key={group.status} className="item-group" data-status={group.status}>
          <div className="section-head">
            <span>{t(group.status)}</span>
            <StatBadge label={String(group.rows.length)} tone={statusTone(group.status)} />
          </div>
          {group.rows.map((item: any) => (
            <button
              key={item.id}
              type="button"
              className="item-row"
              data-item={item.id}
              data-status={item.status}
              onClick={() => void openItem(item.id)}
            >
              <span className="item-row-main">
                <span className="item-title">{item.title}</span>
                <span className="muted small mono">{item.id}</span>
              </span>
              <span className="item-row-meta">
                <StatBadge label={t(item.status)} tone={statusTone(item.status)} />
                <span className="muted small">{item.assignee ? botName(item.assignee) : t("Unassigned")}</span>
                {item.stale ? <StatBadge label={t("Stale")} tone="warn" /> : null}
                <span className="muted small">{formatTime(item.updated_at)}</span>
                <span className="muted small">{t("{n} comments", { n: (item.comments || []).length })}</span>
              </span>
            </button>
          ))}
        </section>
      ))}
      {detail ? (
        <Modal title={detail.title || t("Item")} onClose={() => setDetail(null)} wide>
          <div className="item-detail" data-item={detail.id} data-status={detail.status}>
            {error ? (
              <ErrorBanner className="items-error" onDismiss={() => setError("")}>
                {error}
              </ErrorBanner>
            ) : null}
            <div className="item-detail-meta">
              <span className="mono small">{detail.id}</span>
              <StatBadge label={t(detail.status)} tone={statusTone(detail.status)} />
              <span className="muted small">
                {t("Created by")} {detail.created_by === "owner" ? t("owner") : botName(detail.created_by)}
              </span>
              <span className="muted small">
                {t("Updated")} {formatTime(detail.updated_at)}
              </span>
            </div>
            <div className="item-detail-section">
              <div className="section-head">{t("Done means")}</div>
              <div className="item-done-means">{detail.done_means}</div>
            </div>
            {detail.ask ? (
              <div className="item-detail-section">
                <div className="section-head">{t("Ask")}</div>
                <div className="item-ask">{detail.ask}</div>
              </div>
            ) : null}
            {Array.isArray(detail.options) && detail.options.length > 0 ? (
              <div className="item-detail-section">
                <div className="section-head">{t("Options")}</div>
                <ul className="item-options">
                  {detail.options.map((option: string, index: number) => (
                    <li key={`${option}-${index}`}>{option}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {Array.isArray(detail.labels) && detail.labels.length > 0 ? (
              <div className="item-labels">
                {detail.labels.map((label: string) => (
                  <span key={label} className="mini-tag">
                    {label}
                  </span>
                ))}
              </div>
            ) : null}
            {Array.isArray(detail.links) && detail.links.length > 0 ? (
              <div className="item-detail-section">
                <div className="section-head">{t("Links")}</div>
                <ul className="item-links">
                  {detail.links.map((link: string) => (
                    <li key={link} className="mono small">
                      {link}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
            <div className="item-detail-section">
              <div className="section-head">{t("Status")}</div>
              <div className="item-status-actions">
                {STATUSES.map((status) => (
                  <button
                    key={status}
                    type="button"
                    className={`mini-btn item-status-btn ${detail.status === status ? "active" : ""}`}
                    data-status={status}
                    disabled={busy || detail.status === status}
                    onClick={() => void patchItem({ status })}
                  >
                    {t(status)}
                  </button>
                ))}
              </div>
            </div>
            <label className="item-assignee-field">
              {t("Assignee")}
              <select
                className="item-assignee-select"
                value={detail.assignee || ""}
                disabled={busy}
                onChange={(e) => void patchItem({ assignee: e.target.value })}
              >
                <option value="">{t("Unassigned")}</option>
                {bots.map((b: any) => (
                  <option key={b.id} value={b.id}>
                    {b.name || b.id}
                  </option>
                ))}
              </select>
            </label>
            <div className="item-detail-section">
              <div className="section-head">{t("Comments")}</div>
              <div className="item-comments">
                {(detail.comments || []).length === 0 ? (
                  <div className="muted small">{t("No comments yet")}</div>
                ) : (
                  (detail.comments || []).map((comment: any) => (
                    <div key={comment.id} className="item-comment" data-comment={comment.id}>
                      <div className="item-comment-head">
                        <strong>{comment.author === "owner" ? t("owner") : comment.author}</strong>{" "}
                        <span className="muted small">{formatTime(comment.created)}</span>
                      </div>
                      <div className="item-comment-text">{comment.text}</div>
                    </div>
                  ))
                )}
              </div>
              <form className="item-comment-form" onSubmit={submitComment}>
                <textarea
                  name="comment"
                  rows={2}
                  className="item-comment-input"
                  value={commentText}
                  placeholder={t("Add a comment…")}
                  onChange={(e) => setCommentText(e.target.value)}
                />
                <button className="primary item-comment-submit" type="submit" disabled={busy || !commentText.trim()}>
                  {t("Add comment")}
                </button>
              </form>
            </div>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
