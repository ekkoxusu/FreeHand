import { createLibrary, Renderer } from "@openuidev/react-lang";
import { openuiChatLibrary } from "@openuidev/react-ui";
import names from "./library.json";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { useI18n } from "../i18n";

export const uiLibrary = createLibrary({
  components: names
    .map((name) => (openuiChatLibrary.components as Record<string, any>)[name])
    .filter(Boolean),
  root: "Card",
});

export interface OpenUIActionEvent {
  type: string;
  humanFriendlyMessage?: string;
  params?: Record<string, any>;
  formState?: Record<string, any>;
  formName?: string;
}

export function normalizeOpenUIAction(event: any): { send?: string; openUrl?: string } {
  const result: { send?: string; openUrl?: string } = {};
  if (!event || typeof event !== "object") return result;
  if (event.type === "continue_conversation") {
    const parts: string[] = [];
    if (typeof event.humanFriendlyMessage === "string" && event.humanFriendlyMessage.trim()) {
      parts.push(event.humanFriendlyMessage.trim());
    }
    const context = event.params?.context;
    if (context !== undefined && context !== null) {
      parts.push(`上下文: ${typeof context === "string" ? context : JSON.stringify(context)}`);
    }
    if (event.formState && typeof event.formState === "object" && Object.keys(event.formState).length) {
      parts.push(`表单数据: ${JSON.stringify(event.formState)}`);
    }
    if (parts.length) result.send = parts.join("\n\n");
  } else if (event.type === "open_url") {
    const url = event.params?.url;
    if (typeof url === "string" && /^https?:\/\//i.test(url)) result.openUrl = url;
  }
  return result;
}

class CardBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn("OpenUI card render failed", error, info);
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function OpenUICard({
  lang,
  title,
  onAction,
}: {
  lang: string;
  title?: string;
  onAction: (event: OpenUIActionEvent) => void;
}) {
  const { t } = useI18n();
  if (!lang || !lang.trim()) return null;
  const fallback = (
    <div className="card-fallback">
      <div className="card-fallback-title">{t("OpenUI card failed to render; showing the OpenUI source instead")}</div>
      {title ? <div className="card-fallback-sub">{title}</div> : null}
      <pre>{lang}</pre>
    </div>
  );
  return (
    <div className="openui-card" data-openui-card="1">
      {title ? <div className="openui-card-title">{title}</div> : null}
      <CardBoundary fallback={fallback}>
        <Renderer library={uiLibrary} response={lang} onAction={(event) => onAction(event as OpenUIActionEvent)} />
      </CardBoundary>
    </div>
  );
}
