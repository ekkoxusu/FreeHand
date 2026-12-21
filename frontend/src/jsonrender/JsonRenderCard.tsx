import { Component, useMemo, useRef, type ErrorInfo, type ReactNode } from "react";
import { ActionProvider, Renderer, StateProvider, ValidationProvider, VisibilityProvider } from "@json-render/react";
import type { Spec } from "@json-render/core";
import { registry } from "./registry";
import { useI18n } from "../i18n";

export interface CardActionEvent {
  type: "continue_conversation" | "open_url";
  params?: Record<string, unknown>;
}

export function isSafeHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export function normalizeCardAction(event: any): { send?: string; openUrl?: string } {
  const result: { send?: string; openUrl?: string } = {};
  if (!event || typeof event !== "object") return result;
  if (event.type === "continue_conversation" || event.type === "continueConversation") {
    const params = event.params && typeof event.params === "object" ? event.params : {};
    const raw =
      typeof params.message === "string"
        ? params.message
        : typeof event.humanFriendlyMessage === "string"
          ? event.humanFriendlyMessage
          : "";
    const message = raw.trim();
    if (message) result.send = message;
  } else if (event.type === "open_url" || event.type === "openUrl") {
    const params = event.params && typeof event.params === "object" ? event.params : {};
    const url = params.url ?? event.url;
    if (isSafeHttpUrl(url)) result.openUrl = url;
  }
  return result;
}

function isValidSpec(value: unknown): value is Spec {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const spec = value as Record<string, any>;
  if (typeof spec.root !== "string" || !spec.root.trim()) return false;
  const elements = spec.elements;
  if (!elements || typeof elements !== "object" || Array.isArray(elements)) return false;
  return Object.prototype.hasOwnProperty.call(elements, spec.root);
}

function sourceText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function CardFallback({ title, message, source }: { title?: string; message: string; source: string }) {
  return (
    <div className="card-fallback" data-jsonrender-fallback="1">
      <div className="card-fallback-title">{message}</div>
      {title ? <div className="card-fallback-sub">{title}</div> : null}
      <pre>{source}</pre>
    </div>
  );
}

class CardBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn("json-render card render failed", error, info);
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function JsonRenderCard({
  spec,
  title,
  onAction,
}: {
  spec: unknown;
  title?: string;
  onAction: (event: CardActionEvent) => void;
}) {
  const { t } = useI18n();
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const handlers = useMemo(
    () => ({
      continueConversation: async (params: Record<string, unknown>) => {
        const message = typeof params?.message === "string" ? params.message.trim() : "";
        if (message) onActionRef.current({ type: "continue_conversation", params: { message } });
      },
      openUrl: async (params: Record<string, unknown>) => {
        if (isSafeHttpUrl(params?.url)) onActionRef.current({ type: "open_url", params: { url: params.url } });
      },
    }),
    [],
  );
  const raw = sourceText(spec);
  if (!isValidSpec(spec)) {
    return (
      <div className="jsonrender-card" data-jsonrender-card="invalid" data-openui-card="1">
        {title ? <div className="jsonrender-card-title">{title}</div> : null}
        <CardFallback title={title} message={t("UI card is missing a valid spec; showing the source instead")} source={raw} />
      </div>
    );
  }
  const initialState =
    spec.state && typeof spec.state === "object" && !Array.isArray(spec.state)
      ? (spec.state as Record<string, unknown>)
      : {};
  return (
    <div className="jsonrender-card" data-jsonrender-card="1" data-openui-card="1">
      {title ? <div className="jsonrender-card-title">{title}</div> : null}
      <CardBoundary
        fallback={
          <CardFallback title={title} message={t("UI card failed to render; showing the source instead")} source={raw} />
        }
      >
        <StateProvider initialState={initialState}>
          <VisibilityProvider>
            <ValidationProvider>
              <ActionProvider handlers={handlers}>
                <Renderer spec={spec} registry={registry} />
              </ActionProvider>
            </ValidationProvider>
          </VisibilityProvider>
        </StateProvider>
      </CardBoundary>
    </div>
  );
}

export function LegacyOpenUICard({ source, title }: { source: string; title?: string }) {
  const { t } = useI18n();
  return (
    <div className="jsonrender-card legacy-openui-card" data-jsonrender-card="legacy" data-openui-card="1">
      {title ? <div className="jsonrender-card-title">{title}</div> : null}
      <details className="legacy-openui">
        <summary>{t("Legacy OpenUI card (shown as source)")}</summary>
        <pre>{source}</pre>
      </details>
    </div>
  );
}
