import { useEffect, useRef } from "react";
import { useI18n } from "../i18n";

/** One model call as the server accounted it (control.usage_stats); every figure may be absent. */
export interface CallUsage {
  input_tokens?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  output_tokens?: number;
  reasoning_tokens?: number;
  latency_s?: number;
  context_tokens?: number;
  cost_usd?: number | null;
  model?: string | null;
  tokens_per_s?: number | null;
  cache_hit_ratio?: number | null;
  new_tokens?: number;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** A ratio between 0 and 1 as a percentage; a dash while there is nothing it could be divided from. Under half a
 *  percent it keeps a decimal, so a little use does not read as none. */
export function pct(ratio: unknown, digits = 0): string {
  const r = num(ratio);
  if (r === null) return "—";
  const hundredths = 100 * r;
  return `${hundredths.toFixed(hundredths > 0 && hundredths < 0.5 ? Math.max(digits, 1) : digits)}%`;
}

/** A call costs a fraction of a cent: small ones keep a digit more, rather than reading as free. */
function dollars(cost: number): string {
  return `$${cost < 0.01 ? cost.toFixed(5) : cost.toFixed(4)}`;
}

/** A count of tokens with its thousands separated, so a window reads 200,000. */
export function count(value: unknown): string {
  const n = num(value);
  return n === null ? "—" : Math.round(n).toLocaleString("en-US");
}

/** The figures beside the input, each about the latest model call: speed, the window it filled, its cache hit. */
export function liveParts(state: any): string[] {
  const parts: string[] = [];
  const rate = num(state?.tokens_per_s);
  if (rate !== null) parts.push(`${Math.round(rate)} tok/s`);
  const share = num(state?.context_share);
  if (share !== null) parts.push(`Ctx ${pct(share)}`);
  const hit = num(state?.last_call?.cache_hit_ratio);
  if (hit !== null) parts.push(`Cache ${pct(hit, 1)}`);
  return parts;
}

/** How the context window is split after the latest call: what came from the cache, what was new, what is free. */
export function contextSplit(state: any): { cached: number; fresh: number; left: number; window: number } | null {
  const window = num(state?.context_window);
  const used = num(state?.context_tokens);
  if (!window || used === null || used <= 0) return null;
  const taken = Math.min(used, window);
  const cached = Math.min(num(state?.last_call?.cached_tokens) ?? 0, taken);
  return { cached, fresh: taken - cached, left: window - taken, window };
}

function seconds(value: unknown): string | null {
  const s = num(value);
  return s === null ? null : `${s.toFixed(1)} s`;
}

function Row({ label, value, detail }: { label: string; value: string; detail?: string }) {
  return (
    <div className="usage-row">
      <dt>{label}</dt>
      <dd>
        {value}
        {detail ? <span className="usage-detail"> {detail}</span> : null}
      </dd>
    </div>
  );
}

interface Props {
  state: any;
  onClose: () => void;
}

/** What the figures beside the input stand for, as a card above them: the latest call, the window, the session. */
export function UsagePopover({ state, onClose }: Props) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // Captured before the input's own keys, so Escape closes this card and does not also stop the turn.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    // The trigger is left alone: its own click closes the card, and must not reopen it right after this would.
    const onDown = (e: PointerEvent) => {
      const target = e.target as Element | null;
      if (ref.current && !ref.current.contains(target as Node) && !target?.closest?.(".metrics")) onClose();
    };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onDown);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [onClose]);

  const last: CallUsage = state?.last_call && typeof state.last_call === "object" ? state.last_call : {};
  const speed = num(last.tokens_per_s);
  const latency = seconds(last.latency_s);
  const cost = num(last.cost_usd);
  // A subscription is billed at API prices as an estimate only; the session's own cost text says so with ≈.
  const approx = String(state?.cost || "").startsWith("≈");
  const split = contextSplit(state);
  const turn = state?.last_turn && typeof state.last_turn === "object" ? state.last_turn : null;
  const turnCalls = num(turn?.model_calls);
  const turnSeconds = seconds(turn?.elapsed_s);
  const lastTokens = num(last.input_tokens);
  return (
    <div className="usage-popover" role="dialog" aria-label={t("Usage")} ref={ref}>
      <div className="usage-head">
        <strong>{t("Usage")}</strong>
        <button type="button" className="icon-btn" onClick={onClose} aria-label={t("Close")} title={t("Close")}>
          ✕
        </button>
      </div>
      {speed !== null || latency !== null || lastTokens !== null ? (
        <>
          <h3 className="usage-title">{t("Latest call")}</h3>
          <dl className="usage-list">
            {speed !== null ? <Row label={t("Speed")} value={`${Math.round(speed)} tok/s`} /> : null}
            {latency !== null ? <Row label={t("Latency")} value={latency} /> : null}
            {num(last.output_tokens) !== null ? (
              <Row
                label={t("Output tokens")}
                value={count(last.output_tokens)}
                detail={num(last.reasoning_tokens) ? `(${t("Reasoning")} ${count(last.reasoning_tokens)})` : undefined}
              />
            ) : null}
            {lastTokens !== null ? (
              <Row
                label={t("Input tokens")}
                value={count(lastTokens)}
                detail={num(last.new_tokens) ? `(${t("New")} ${count(last.new_tokens)})` : undefined}
              />
            ) : null}
            {num(last.cache_hit_ratio) !== null ? (
              <Row
                label={t("Cache hit (this call)")}
                value={pct(last.cache_hit_ratio, 1)}
                detail={num(last.cached_tokens) ? `(${count(last.cached_tokens)})` : undefined}
              />
            ) : null}
            {num(last.cache_write_tokens) ? (
              <Row label={t("Cache write")} value={count(last.cache_write_tokens)} />
            ) : null}
            {cost !== null ? (
              <Row label={t("Cost")} value={`${approx ? "≈" : ""}${dollars(cost)}`} />
            ) : null}
          </dl>
        </>
      ) : null}

      {split || num(state?.context_share) !== null ? (
        <>
          <h3 className="usage-title">{t("Context window")}</h3>
          {split ? (
            <>
              <div
                className="ctx-bar"
                role="img"
                aria-label={t("Context: {cached} cached, {fresh} new, {left} free of {window} tokens", {
                  cached: count(split.cached),
                  fresh: count(split.fresh),
                  left: count(split.left),
                  window: count(split.window),
                })}
              >
                <span className="ctx-cached" style={{ width: `${(100 * split.cached) / split.window}%` }} />
                <span className="ctx-new" style={{ width: `${(100 * split.fresh) / split.window}%` }} />
              </div>
              <p className="usage-note">
                {t("{used} used · {usedTokens} / {window} tokens · {left} left", {
                  used: pct(state.context_share),
                  usedTokens: count(state.context_tokens),
                  window: count(split.window),
                  left: count(split.left),
                })}
              </p>
            </>
          ) : (
            <p className="usage-note">
              {t("{used} used · {usedTokens} tokens",
                { used: pct(state.context_share), usedTokens: count(state.context_tokens) })}
            </p>
          )}
        </>
      ) : null}

      <h3 className="usage-title">{t("Session")}</h3>
      <dl className="usage-list">
        <Row label={t("Model calls")} value={count(state?.model_calls)} />
        {turnCalls !== null && turnSeconds !== null ? (
          <Row
            label={t("Last turn")}
            value={
              turnCalls === 1
                ? t("1 call · {elapsed}", { elapsed: turnSeconds })
                : t("{calls} calls · {elapsed}", { calls: turnCalls, elapsed: turnSeconds })
            }
          />
        ) : null}
        {num(state?.cache_hit_ratio) !== null ? (
          <Row
            label={t("Cache hit (session)")}
            value={pct(state.cache_hit_ratio, 1)}
            detail={num(state?.cached_tokens)
              ? `(${count(state.cached_tokens)} / ${count(state.input_tokens)})` : undefined}
          />
        ) : null}
        {state?.cost ? <Row label={t("Cost")} value={String(state.cost)} /> : null}
        {num(state?.model_latency_s) ? (
          <Row label={t("Model time")} value={`${Number(state.model_latency_s).toFixed(1)} s`} />
        ) : null}
        {state?.service ? <Row label={t("Service")} value={String(state.service)} /> : null}
      </dl>
    </div>
  );
}
