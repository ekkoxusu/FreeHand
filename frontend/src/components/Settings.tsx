import { useCallback, useEffect, useState, type ReactNode } from "react";
import { apiGet, apiPost, errorText } from "../api";
import { useI18n, type Lang } from "../i18n";
import { Modal } from "./Modal";
import { SuLogo } from "./SuLogo";
import { useVoiceModel } from "../voice/VoiceProvider";

interface Props {
  onClose: () => void;
  onThemeChange?: (theme: string) => void;
  onLanguageChange?: (lang: Lang) => void;
  lang: Lang;
  settingsValues?: any;
  onSettingsChange?: () => void;
  onReplaySplash?: () => void;
}

type Tab = "general" | "models" | "appearance" | "mcp" | "skills" | "usage" | "workspaces" | "trash" | "about";

const TABS: Tab[] = ["general", "models", "appearance", "mcp", "skills", "usage", "workspaces", "trash", "about"];

function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={`switch-btn ${checked ? "on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  );
}

function Card({
  title,
  detail,
  children,
  className,
}: {
  title: ReactNode;
  detail?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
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

interface ConnPreset {
  id: string;
  name: string;
  config: any;
  places?: Record<string, { value: string; pattern: string; what: string }>;
  address?: string;
  deployment?: boolean;
  signin?: string;
}

interface ConnItem {
  id: string;
  name: string;
  config: any;
  credential: { source: string; variable: string; ready: boolean; saved: boolean };
  default_model?: string;
  models?: string[] | null;
}

function credentialText(
  cred: { source: string; ready: boolean },
  t: (s: string) => string,
): string {
  if (cred?.ready) {
    if (cred.source === "environment") return t("From environment");
    if (cred.source === "sign-in") return t("Signed in");
    if (cred.source === "none") return t("No key needed");
    return t("Saved");
  }
  return t("Not configured");
}

export function SettingsPanel({
  onClose,
  onThemeChange,
  onLanguageChange,
  lang,
  settingsValues,
  onSettingsChange,
  onReplaySplash,
}: Props) {
  const { t, setLang } = useI18n();
  const voiceModel = useVoiceModel();
  const [tab, setTab] = useState<Tab>("general");
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [connections, setConnections] = useState<any>(null);
  const [signin, setSignin] = useState<any>(null);
  const [signinUrl, setSigninUrl] = useState("");
  const [keyService, setKeyService] = useState("openai");
  const [keyValue, setKeyValue] = useState("");
  const [editing, setEditing] = useState<{
    id?: string;
    preset?: ConnPreset;
    name: string;
    places: Record<string, string>;
    provider: string;
    api_base: string;
    model: string;
    auth: string;
    api_key_env: string;
    reasoning_effort: string;
    context_window: string;
    max_output_tokens: string;
    gateway: string;
    request_extra: string;
    models: string;
    key: string;
    makeDefault: boolean;
  } | null>(null);
  const [connCheck, setConnCheck] = useState<Record<string, any>>({});
  const [showMoreProviders, setShowMoreProviders] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpPairs, setMcpPairs] = useState("");
  const [mcpTools, setMcpTools] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const res = await apiGet(`/api/settings`);
      setData(res);
      setError("");
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  const loadConnections = useCallback(async () => {
    try {
      const res = await apiGet("/api/workbench/connections");
      setConnections(res);
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (tab === "models") void loadConnections();
  }, [tab, loadConnections]);

  // Poll while a ChatGPT / Copilot sign-in is in progress.
  useEffect(() => {
    if (!signin && !signinUrl) return;
    const timer = setInterval(async () => {
      try {
        const res = await apiGet("/api/settings");
        setData(res);
        const s = res.signin || {};
        if (s.url) setSigninUrl(s.url);
        if (s.done || s.error) {
          setSignin(null);
          setSigninUrl("");
          if (s.done) {
            setNote(t("Signed in"));
            void loadConnections();
            onSettingsChange?.();
          } else if (s.error) {
            setError(String(s.error));
          }
        }
      } catch {
        // retry on next tick
      }
    }, 2000);
    return () => clearInterval(timer);
  }, [signin, signinUrl, loadConnections, onSettingsChange, t]);

  const saveSetting = async (key: string, value: any) => {
    setError("");
    setNote("");
    try {
      const res = await apiPost("/api/settings", { key, value });
      setData((prev: any) => ({ ...prev, values: res.values }));
      setNote(t("Saved"));
      if (key === "web_theme") {
        const theme = value || "dark";
        onThemeChange?.(theme);
      }
      onSettingsChange?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const saveKey = async () => {
    if (!keyValue.trim()) return;
    setError("");
    try {
      const res = await apiPost("/api/login", { service: keyService, key: keyValue.trim(), default: true });
      setData(res);
      setKeyValue("");
      setNote(t("API key saved"));
      await loadConnections();
      onSettingsChange?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const useService = async (service: string) => {
    setError("");
    try {
      const res = await apiPost("/api/provider", { service });
      setData(res);
      setNote(t("Default service changed (applies to new conversations)"));
      await loadConnections();
      onSettingsChange?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const logout = async (service: string) => {
    setError("");
    try {
      const res = await apiPost("/api/logout", { service });
      setData(res);
      setNote(t("Signed out"));
      await loadConnections();
      onSettingsChange?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const startSignin = async (service: "chatgpt" | "copilot", allowPlaintext = false) => {
    setError("");
    try {
      const res = await apiPost("/api/login", allowPlaintext ? { service, allow_plaintext: true } : { service });
      if (service === "copilot" && res.signin && res.signin.consent && !res.signin.url && !allowPlaintext) {
        setSignin({ service, consent: res.signin.consent });
        return;
      }
      const s = res.signin || res;
      setSignin(s);
      if (s?.url) setSigninUrl(s.url);
      if (s?.error) setError(String(s.error));
      if (s?.done) {
        setSignin(null);
        setNote(t("Signed in"));
        await loadConnections();
        onSettingsChange?.();
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const openPreset = (preset: ConnPreset) => {
    const places: Record<string, string> = {};
    for (const [place, spec] of Object.entries(preset.places || {})) places[place] = spec.value || "";
    const cfg = preset.config || {};
    setEditing({
      preset,
      name: preset.name,
      places,
      provider: cfg.provider || "openai-chat",
      api_base: preset.address || cfg.api_base || "",
      model: cfg.model || "",
      auth: cfg.auth || "api_key",
      api_key_env: cfg.api_key_env || "",
      reasoning_effort: cfg.reasoning_effort || "",
      context_window: cfg.context_window ?? "",
      max_output_tokens: cfg.max_output_tokens ?? "",
      gateway: cfg.gateway ? JSON.stringify(cfg.gateway, null, 2) : "",
      request_extra: cfg.request_extra ? JSON.stringify(cfg.request_extra, null, 2) : "",
      models: "",
      key: "",
      makeDefault: !connections?.items?.some((item: ConnItem) => item.credential?.ready),
    });
    setError("");
    setNote("");
  };

  const openEdit = (item: ConnItem) => {
    const cfg = item.config || {};
    setEditing({
      id: item.id,
      name: item.name,
      places: {},
      provider: cfg.provider || "openai-responses",
      api_base: cfg.api_base || "",
      model: cfg.model || "",
      auth: cfg.auth || "auto",
      api_key_env: cfg.api_key_env || "",
      reasoning_effort: cfg.reasoning_effort || "",
      context_window: cfg.context_window ?? "",
      max_output_tokens: cfg.max_output_tokens ?? "",
      gateway: cfg.gateway ? JSON.stringify(cfg.gateway, null, 2) : "",
      request_extra: cfg.request_extra ? JSON.stringify(cfg.request_extra, null, 2) : "",
      models: Array.isArray(item.models) ? item.models.join("\n") : "",
      key: "",
      makeDefault: false,
    });
    setError("");
    setNote("");
  };

  const saveConnection = async () => {
    if (!editing) return;
    setError("");
    const config: any = {
      provider: editing.provider,
      auth: editing.auth || "auto",
    };
    let apiBase = editing.api_base.trim();
    for (const [place, value] of Object.entries(editing.places)) {
      apiBase = apiBase.split(`{${place}}`).join(value.trim());
    }
    if (apiBase) config.api_base = apiBase;
    if (editing.model.trim()) config.model = editing.model.trim();
    if (editing.api_key_env.trim()) config.api_key_env = editing.api_key_env.trim();
    if (editing.reasoning_effort.trim()) config.reasoning_effort = editing.reasoning_effort.trim();
    if (editing.context_window !== "") {
      const n = Number(editing.context_window);
      if (!Number.isFinite(n) || n <= 0) {
        setError(t("Context window must be a positive number."));
        return;
      }
      config.context_window = n;
    }
    if (editing.max_output_tokens !== "") {
      const n = Number(editing.max_output_tokens);
      if (!Number.isFinite(n) || n <= 0) {
        setError(t("Output token limit must be a positive number."));
        return;
      }
      config.max_output_tokens = n;
    }
    try {
      if (editing.gateway.trim()) config.gateway = JSON.parse(editing.gateway);
      if (editing.request_extra.trim()) config.request_extra = JSON.parse(editing.request_extra);
    } catch {
      setError(t("JSON fields must be valid JSON."));
      return;
    }
    if (!editing.name.trim()) {
      setError(t("Name the connection."));
      return;
    }
    try {
      const res = await apiPost("/api/workbench/connection", {
        operation: "save",
        id: editing.id,
        name: editing.name.trim(),
        config,
        ...(editing.key.trim() ? { key: editing.key.trim() } : {}),
        ...(editing.makeDefault ? { default: true } : {}),
      });
      const cid = res.id || editing.id;
      const models = editing.models
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (cid && models.length) {
        await apiPost("/api/workbench/connection", { operation: "models", id: cid, models });
      }
      setNote(t("Connection saved"));
      setEditing(null);
      await loadConnections();
      await load();
      onSettingsChange?.();
      if (cid && (!editing.preset || editing.key.trim() || editing.makeDefault)) {
        void checkConnection(cid);
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const checkConnection = async (id: string) => {
    setConnCheck((prev) => ({ ...prev, [id]: { pending: true } }));
    try {
      const res = await apiPost("/api/workbench/connection-models", { id });
      setConnCheck((prev) => ({ ...prev, [id]: { models: res.models || [], metadata: res.metadata } }));
    } catch (e) {
      setConnCheck((prev) => ({ ...prev, [id]: { error: errorText(e) } }));
    }
  };

  const activateConnection = async (id: string, name: string) => {
    setError("");
    try {
      await apiPost("/api/workbench/connection", { operation: "activate", id });
      setNote(t("New conversations will use {name}", { name }));
      await loadConnections();
      await load();
      onSettingsChange?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const deleteConnection = async (id: string) => {
    if (!window.confirm(t("Delete connection?"))) return;
    setError("");
    try {
      await apiPost("/api/workbench/connection", { operation: "delete", id, confirm: true });
      await loadConnections();
      await load();
      onSettingsChange?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const saveMcp = async () => {
    setError("");
    try {
      const res = await apiPost("/api/mcp", {
        name: mcpName.trim(),
        pairs_line: mcpPairs,
        ...(/^https?:\/\//.test(mcpCommand.trim())
          ? { url: mcpCommand.trim() }
          : { command_line: mcpCommand.trim() }),
      });
      setData(res);
      setMcpName("");
      setMcpCommand("");
      setMcpPairs("");
      setNote(t("MCP server added"));
      onSettingsChange?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const removeMcp = async (name: string) => {
    if (!window.confirm(t("Remove {name}?", { name }))) return;
    try {
      const res = await apiPost("/api/mcp", { name, remove: true });
      setData(res);
      onSettingsChange?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const checkMcp = async (name: string) => {
    setMcpTools((prev) => ({ ...prev, [name]: t("Asking…") }));
    try {
      const res = await apiGet(`/api/mcp/${encodeURIComponent(name)}/tools`);
      const lines = (res.tools || []).map((tool: any) => `${tool.name}: ${(tool.description || "").split("\n")[0]}`);
      setMcpTools((prev) => ({ ...prev, [name]: lines.length ? lines.join("\n") : t("It answers, and offers no tools.") }));
    } catch (e) {
      setMcpTools((prev) => ({ ...prev, [name]: errorText(e) }));
    }
  };

  const copy = (text: string) => {
    void navigator.clipboard?.writeText(text).then(() => setNote(t("Copied")));
  };

  const themeValue = data?.values?.web_theme || "dark";
  const values = data?.values || {};

  return (
    <div className="settings-panel">
      <div className="panel-head">
        <h2>{t("Settings")}</h2>
        <div className="panel-head-actions">
          {note ? <span className="ok-inline">{note}</span> : null}
          <button className="ghost" onClick={onClose}>
            {t("Back to chat")}
          </button>
        </div>
      </div>
      {error ? (
        <div className="error-banner">
          {error}
          <button className="mini-btn" onClick={() => setError("")}>
            ✕
          </button>
        </div>
      ) : null}
      <div className="settings-layout">
        <nav className="settings-nav" aria-label={t("Settings sections")}>
          {TABS.map((id) => (
            <button
              key={id}
              data-tab={id}
              className={tab === id ? "on" : ""}
              onClick={() => {
                setTab(id);
                setNote("");
                setError("");
              }}
            >
              {t(
                {
                  general: "General",
                  models: "Models & services",
                  appearance: "Appearance",
                  mcp: "MCP servers",
                  skills: "Skills",
                  usage: "Usage",
                  workspaces: "Workspaces",
                  trash: "Trash",
                  about: "About",
                }[id],
              )}
            </button>
          ))}
        </nav>
        <div className="settings-pane">
          {!data && tab !== "usage" && tab !== "workspaces" && tab !== "trash" ? (
            <div className="muted">{t("Loading settings…")}</div>
          ) : null}
          {tab === "general" ? (
            <>
              <h3>{t("General")}</h3>
              <Card
                title={t("Interactive UI cards (render_ui tool)")}
                detail={t(
                  "Only registered for Web / AG-UI chat sessions. On by default; off, new sessions no longer offer the tool.",
                )}
              >
                <Toggle
                  checked={values.ui_tool !== false}
                  onChange={(v) => void saveSetting("ui_tool", v)}
                  label={t("Interactive UI cards (render_ui tool)")}
                />
              </Card>
              <Card title={t("Progress updates")} detail={t("Brief updates before tools, at key findings and when work goes quiet. On by default.")}>
                <Toggle
                  checked={values.progress_updates !== false}
                  onChange={(v) => void saveSetting("progress_updates", v)}
                  label={t("Progress updates")}
                />
              </Card>
              <Card
                title={t("Next-question suggestions")}
                detail={t(
                  "A suggested next message after a reply. Tab or → accepts; nothing is sent automatically. Off by default.",
                )}
              >
                <Toggle
                  checked={values.next_question === true}
                  onChange={(v) => {
                    if (v) {
                      const ok = window.confirm(
                        t(
                          "This may increase your costs. Each suggestion sends recent conversation text to this conversation's model in a separate request, not included in its cost counter. Cancelling cannot undo tokens already billed. Suggestions never send themselves.",
                        ),
                      );
                      if (!ok) return;
                    }
                    void saveSetting("next_question", v);
                  }}
                  label={t("Next-question suggestions")}
                />
              </Card>
              <Card
                title={t("Voice input")}
                detail={t("Local speech recognition in this browser. Audio stays on this device.")}
              >
                <Toggle
                  checked={values.voice_input !== false}
                  onChange={(v) => {
                    void saveSetting("voice_input", v);
                    if (v) void voiceModel.ensureReady();
                  }}
                  label={t("Voice input")}
                />
              </Card>
              <h3>{t("Notifications")}</h3>
              <Card
                title={t("Notify when a reply is ready")}
                detail={t("A notification, while you are in another window or conversation")}
              >
                <select
                  aria-label={t("Notifications")}
                  value={values.notify || "bell"}
                  onChange={(e) => void saveSetting("notify", e.target.value === "bell" ? null : e.target.value)}
                >
                  <option value="system">{t("System")}</option>
                  <option value="bell">{t("Bell")}</option>
                  <option value="off">{t("Off")}</option>
                </select>
              </Card>
              <h3>{t("Editor")}</h3>
              <Card title={t("Open files in")} detail={t("The editor that Open in editor uses")}>
                <select
                  aria-label={t("Open files in")}
                  defaultValue={localStorage.getItem("freehand.editor") || "code"}
                  onChange={(e) => {
                    localStorage.setItem("freehand.editor", e.target.value);
                    setNote(t("Saved"));
                  }}
                >
                  <option value="code">VS Code</option>
                  <option value="cursor">Cursor</option>
                  <option value="windsurf">Windsurf</option>
                  <option value="zed">Zed</option>
                </select>
              </Card>
              <h3>{t("Keys and commands")}</h3>
              <div className="settings-info">
                <div><kbd>Enter</kbd> · {t("send; while working, steer")}</div>
                <div><kbd>⌘Enter / Ctrl+Enter</kbd> · {t("queue until the current turn finishes")}</div>
                <div><kbd>Shift+Enter</kbd> · {t("a new line")}</div>
                <div><kbd>Esc</kbd> · {t("stop the model; close a menu or panel")}</div>
                <div><kbd>/</kbd> · {t("/ commands · @ files · ! your own shell")}</div>
              </div>
              <h3>{t("Service health & recovery")}</h3>
              <AdvancedDefaults onNote={setNote} onError={setError} />
            </>
          ) : null}

          {tab === "appearance" ? (
            <>
              <h3>{t("Appearance & interaction")}</h3>
              <Card title={t("Theme")} detail={t("Theme, type and language.")}>
                <select
                  aria-label={t("Theme")}
                  value={themeValue}
                  onChange={(e) => void saveSetting("web_theme", e.target.value)}
                >
                  <option value="dark">{t("Dark")}</option>
                  <option value="light">{t("Light")}</option>
                  <option value="system">{t("System")}</option>
                </select>
              </Card>
              <Card title={t("Language")}>
                <select
                  aria-label={t("Language")}
                  value={lang}
                  onChange={(e) => {
                    const next = e.target.value as Lang;
                    setLang(next);
                    onLanguageChange?.(next);
                    setNote(t("Saved"));
                  }}
                >
                  <option value="en">English</option>
                  <option value="zh">简体中文</option>
                </select>
              </Card>
              <Card title={t("Show thinking")} detail={t("Reasoning summary display.")}>
                <select
                  aria-label={t("Show thinking")}
                  value={values.show_thinking || "full"}
                  onChange={(e) => void saveSetting("show_thinking", e.target.value)}
                >
                  <option value="titles">{t("Titles")}</option>
                  <option value="full">{t("Full")}</option>
                  <option value="off">{t("Off")}</option>
                </select>
              </Card>
            </>
          ) : null}

          {tab === "models" ? (
            <>
              <h3>{t("Models & services")}</h3>
              <div className="models-hero">
                <div>
                  <div className="muted small">{t("Default model")}</div>
                  <b className="raw">{data?.model || "—"}</b>
                </div>
                <div>
                  <div className="muted small">{t("Default connection")}</div>
                  <b>{data?.connection_name || data?.current || "—"}</b>
                </div>
              </div>

              <h3>{t("Sign in")}</h3>
              <Card
                title="ChatGPT"
                detail={
                  data?.credentials?.find((c: any) => c.id === "chatgpt")?.present
                    ? t("Signed in")
                    : t("Sign in with your ChatGPT plan")
                }
              >
                {data?.credentials?.find((c: any) => c.id === "chatgpt")?.present ? (
                  <button className="ghost" onClick={() => void logout("chatgpt")}>
                    {t("Sign out of ChatGPT")}
                  </button>
                ) : (
                  <button className="primary" onClick={() => void startSignin("chatgpt")}>
                    {t("Sign in with ChatGPT")}
                  </button>
                )}
              </Card>
              {signinUrl ? (
                <div className="settings-info">
                  <b>{t("Finish signing in in your browser")}</b>
                  <a href={signinUrl} target="_blank" rel="noreferrer noopener">
                    {t("Open the sign-in page")}
                  </a>
                </div>
              ) : null}
              {signin?.service === "copilot" && signin?.consent ? (
                <div className="consent-box">
                  <p>{String(signin.consent)}</p>
                  <button className="primary" onClick={() => void startSignin("copilot", true)}>
                    {t("Continue")}
                  </button>
                </div>
              ) : null}
              <Card
                title="GitHub Copilot"
                detail={
                  data?.credentials?.find((c: any) => c.id === "copilot")?.present
                    ? t("Signed in")
                    : t("Sign in with your GitHub Copilot subscription")
                }
              >
                {data?.credentials?.find((c: any) => c.id === "copilot")?.present ? (
                  <button className="ghost" onClick={() => void logout("copilot")}>
                    {t("Sign out of Copilot")}
                  </button>
                ) : (
                  <button className="ghost" onClick={() => void startSignin("copilot")}>
                    {t("Sign in with GitHub")}
                  </button>
                )}
              </Card>

              <h3>{t("API keys")}</h3>
              <div className="credentials-table">
                {(data?.credentials || []).map((c: any) => (
                  <div className="credential-row" key={c.id}>
                    <span className="cred-name">{c.name || c.label || c.id}</span>
                    <span className={`cred-state ${c.present ? "ok" : ""}`}>
                      {c.present ? credentialText({ source: c.source, ready: true }, t) : t("Not configured")}
                    </span>
                    <span className="muted small mono">{c.detail || ""}</span>
                    <span className="cred-actions">
                      <button className="mini-btn" onClick={() => setKeyService(c.id)}>
                        {t("Use")}
                      </button>
                      {c.present && c.id !== "chatgpt" && c.id !== "copilot" ? (
                        <button className="mini-btn danger-text" onClick={() => void logout(c.id)}>
                          {t("Remove")}
                        </button>
                      ) : null}
                    </span>
                  </div>
                ))}
              </div>
              <div className="key-form">
                <select value={keyService} onChange={(e) => setKeyService(e.target.value)} aria-label={t("Service")}>
                  {["openai", "anthropic", "openrouter", "deepseek", "gemini", "kimi", "qwen", "zai", "zhipu", "minimax", "xai", "groq", "mistral"].map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
                <input
                  type="password"
                  value={keyValue}
                  onChange={(e) => setKeyValue(e.target.value)}
                  placeholder={t("Paste API key (not shown again)")}
                  autoComplete="off"
                />
                <button className="primary" onClick={() => void saveKey()} disabled={!keyValue.trim()}>
                  {t("Save & use")}
                </button>
              </div>
              <div className="service-actions">
                {["chatgpt", "openai", "anthropic"].map((s) => (
                  <button key={s} className="ghost" onClick={() => void useService(s)}>
                    {t("Make default")}: {s}
                  </button>
                ))}
              </div>
              <p className="muted small">
                {t("Sign in or save a key once; every connection to that service uses it. Keys stay on this computer.")}
              </p>

              <h3>{t("Connections")}</h3>
              {connections?.items?.length ? (
                <div className="connections-list">
                  {connections.items.map((item: ConnItem) => {
                    const check = connCheck[item.id];
                    return (
                      <div className="connection-item" key={item.id}>
                        <div className="connection-main">
                          <div>
                            <b>{item.name}</b>
                            {connections.active === item.id ? <span className="mini-tag">{t("Default")}</span> : null}
                            <div className="muted small">
                              {item.config?.model || item.default_model || item.config?.api_base || ""}
                            </div>
                            <div className={`cred-state ${item.credential?.ready ? "ok" : ""}`}>
                              {credentialText(item.credential, t)}
                              {item.credential?.variable ? ` · ${item.credential.variable}` : ""}
                            </div>
                          </div>
                          <div className="connection-actions">
                            {connections.active !== item.id ? (
                              <button className="ghost small" onClick={() => void activateConnection(item.id, item.name)}>
                                {t("Make default")}
                              </button>
                            ) : null}
                            <button className="ghost small" onClick={() => openEdit(item)}>
                              {t("Edit")}
                            </button>
                            <button
                              className="ghost small"
                              onClick={() => void checkConnection(item.id)}
                              disabled={Boolean(check?.pending)}
                            >
                              {check?.pending ? t("Checking…") : t("Check")}
                            </button>
                            {connections.active !== item.id ? (
                              <button className="ghost small danger-text" onClick={() => void deleteConnection(item.id)}>
                                {t("Delete")}
                              </button>
                            ) : null}
                          </div>
                        </div>
                        {check ? (
                          <div className="connection-check">
                            {check.error
                              ? check.error
                              : check.models
                                ? t("{n} models found", { n: check.models.length })
                                : t("Checking connection…")}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="muted small">{t("No connections yet. Pick a service below to add one.")}</div>
              )}

              {editing ? (
                <div className="connection-form">
                  <h3>
                    {editing.id ? t("Edit connection") : `${t("Add connection")} · ${editing.preset?.name || ""}`}
                  </h3>
                  <div className="form-grid">
                    <label>
                      <span>{t("Connection name")}</span>
                      <input
                        value={editing.name}
                        onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                      />
                    </label>
                    {Object.entries(editing.places).map(([place, value]) => (
                      <label key={place}>
                        <span>{place[0].toUpperCase() + place.slice(1)}</span>
                        <input
                          aria-label={place[0].toUpperCase() + place.slice(1)}
                          value={value}
                          placeholder={editing.preset?.places?.[place]?.what || ""}
                          onChange={(e) =>
                            setEditing({ ...editing, places: { ...editing.places, [place]: e.target.value } })
                          }
                        />
                      </label>
                    ))}
                    <label>
                      <span>{t("API key")}</span>
                      <input
                        type="password"
                        aria-label="API key"
                        autoComplete="new-password"
                        value={editing.key}
                        placeholder={t("Paste API key (not shown again)")}
                        onChange={(e) => setEditing({ ...editing, key: e.target.value })}
                      />
                    </label>
                    <label>
                      <span>{t("Protocol")}</span>
                      <select
                        value={editing.provider}
                        onChange={(e) => setEditing({ ...editing, provider: e.target.value })}
                      >
                        <option value="openai-responses">openai-responses</option>
                        <option value="openai-chat">openai-chat</option>
                        <option value="anthropic">anthropic</option>
                        <option value="copilot">copilot</option>
                      </select>
                    </label>
                    <label>
                      <span>{t("API base")}</span>
                      <input
                        value={editing.api_base}
                        placeholder={editing.preset?.address || "https://..."}
                        onChange={(e) => setEditing({ ...editing, api_base: e.target.value })}
                      />
                    </label>
                    <label>
                      <span>{t("Override model ID")}</span>
                      <input
                        value={editing.model}
                        onChange={(e) => setEditing({ ...editing, model: e.target.value })}
                      />
                    </label>
                    <label>
                      <span>{t("Authentication")}</span>
                      <select value={editing.auth} onChange={(e) => setEditing({ ...editing, auth: e.target.value })}>
                        <option value="auto">auto</option>
                        <option value="api_key">api_key</option>
                        <option value="chatgpt">chatgpt</option>
                        <option value="none">none</option>
                        <option value="google">google</option>
                      </select>
                    </label>
                    <label>
                      <span>{t("Environment variable")}</span>
                      <input
                        value={editing.api_key_env}
                        onChange={(e) => setEditing({ ...editing, api_key_env: e.target.value })}
                      />
                    </label>
                    <label>
                      <span>{t("Override reasoning_effort")}</span>
                      <select
                        value={editing.reasoning_effort}
                        onChange={(e) => setEditing({ ...editing, reasoning_effort: e.target.value })}
                      >
                        <option value="">—</option>
                        {["none", "low", "medium", "high", "xhigh", "max"].map((e) => (
                          <option key={e} value={e}>
                            {e}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{t("Context window")}</span>
                      <input
                        type="number"
                        value={editing.context_window}
                        onChange={(e) => setEditing({ ...editing, context_window: e.target.value })}
                      />
                    </label>
                    <label>
                      <span>{t("Output token limit")}</span>
                      <input
                        type="number"
                        value={editing.max_output_tokens}
                        onChange={(e) => setEditing({ ...editing, max_output_tokens: e.target.value })}
                      />
                    </label>
                  </div>
                  <label className="form-wide">
                    <span>{t("Saved model list (one per line; empty uses service discovery)")}</span>
                    <textarea
                      rows={3}
                      value={editing.models}
                      onChange={(e) => setEditing({ ...editing, models: e.target.value })}
                    />
                  </label>
                  <label className="form-wide">
                    <span>{t("Gateway JSON (api_base, api_key_env)")}</span>
                    <textarea
                      rows={2}
                      className="mono"
                      value={editing.gateway}
                      onChange={(e) => setEditing({ ...editing, gateway: e.target.value })}
                    />
                  </label>
                  <label className="form-wide">
                    <span>{t("Extra request parameters (JSON)")}</span>
                    <textarea
                      rows={2}
                      className="mono"
                      value={editing.request_extra}
                      onChange={(e) => setEditing({ ...editing, request_extra: e.target.value })}
                    />
                  </label>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={editing.makeDefault}
                      onChange={(e) => setEditing({ ...editing, makeDefault: e.target.checked })}
                    />
                    <span>{t("Make default")}</span>
                  </label>
                  <div className="modal-actions">
                    <button className="ghost" onClick={() => setEditing(null)}>
                      {t("Cancel")}
                    </button>
                    <button className="primary" onClick={() => void saveConnection()}>
                      {t("Save connection")}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <h3>{t("Service presets")}</h3>
                  <div className="preset-grid">
                    {(connections?.presets || [])
                      .filter((p: ConnPreset) => {
                        const primary = ["chatgpt", "custom", "deepseek", "anthropic", "openai", "bedrock", "azure", "vertex", "openrouter", "gemini", "ollama"].includes(p.id);
                        return showMoreProviders || primary;
                      })
                      .map((preset: ConnPreset) => (
                        <button
                          key={preset.id}
                          className="preset-tile"
                          data-service={preset.id}
                          onClick={() => openPreset(preset)}
                        >
                          <b>{t(preset.name)}</b>
                          <span className="muted small">{preset.config?.api_base || preset.config?.provider || ""}</span>
                        </button>
                      ))}
                  </div>
                  {(connections?.presets || []).length > 10 ? (
                    <button className="ghost small" onClick={() => setShowMoreProviders((v) => !v)}>
                      {showMoreProviders ? t("Fewer providers") : t("More providers")}
                    </button>
                  ) : null}
                </>
              )}
            </>
          ) : null}

          {tab === "mcp" ? (
            <>
              <h3>{t("Servers")}</h3>
              {data?.mcp?.length ? (
                data.mcp.map((server: any) => (
                  <div className="mcp-row" key={server.name}>
                    <Card title={server.name} detail={<span className="mono small">{server.target}</span>}>
                      <button className="ghost small" onClick={() => void checkMcp(server.name)}>
                        {t("Check")}
                      </button>
                      <button className="ghost small danger-text" onClick={() => void removeMcp(server.name)}>
                        {t("Remove")}
                      </button>
                    </Card>
                    {mcpTools[server.name] ? <pre className="mcp-tools">{mcpTools[server.name]}</pre> : null}
                  </div>
                ))
              ) : (
                <div className="muted small">{t("No MCP servers yet.")}</div>
              )}
              <h3>{t("Add a server")}</h3>
              <form
                className="mcp-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void saveMcp();
                }}
              >
                <label>
                  <span>{t("Name")}</span>
                  <input value={mcpName} onChange={(e) => setMcpName(e.target.value)} placeholder="files" />
                </label>
                <label>
                  <span>{t("Command or address")}</span>
                  <input
                    value={mcpCommand}
                    onChange={(e) => setMcpCommand(e.target.value)}
                    placeholder="npx -y some-mcp-server ~/notes"
                  />
                </label>
                <label>
                  <span>{t("Environment")}</span>
                  <input
                    value={mcpPairs}
                    onChange={(e) => setMcpPairs(e.target.value)}
                    placeholder="TOKEN=${MY_TOKEN}"
                  />
                </label>
                <button className="primary" type="submit" disabled={!mcpName.trim() || !mcpCommand.trim()}>
                  {t("Add server")}
                </button>
              </form>
              <p className="muted small">
                {t("MCP tools are reached from bash with freehand mcp; the model is told how to call freehand mcp.")}
              </p>
            </>
          ) : null}

          {tab === "skills" ? <SkillsTab onNote={setNote} onError={setError} data={data} /> : null}
          {tab === "usage" ? <UsageTab /> : null}
          {tab === "workspaces" ? <WorkspacesTab onError={setError} /> : null}
          {tab === "trash" ? <TrashTab onError={setError} onChanged={onSettingsChange} /> : null}

          {tab === "about" ? (
            <AboutTab data={data} onCopy={copy} onError={setError} onReplaySplash={onReplaySplash} />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function AdvancedDefaults({ onNote, onError }: { onNote: (s: string) => void; onError: (s: string) => void }) {
  const { t } = useI18n();
  const [values, setValues] = useState<any>(null);
  const [rawPolicy, setRawPolicy] = useState("");
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    apiGet("/api/workbench/advanced")
      .then((res) => {
        const next = res.values || {};
        setValues(next);
        setRawPolicy(
          next.shell_environment_policy === null || next.shell_environment_policy === undefined
            ? ""
            : JSON.stringify(next.shell_environment_policy, null, 2),
        );
      })
      .catch((e) => onError(errorText(e)));
  }, [onError]);
  if (!values) return <div className="muted small">{t("Loading…")}</div>;
  const set = (key: string, value: any) => {
    setValues((prev: any) => ({ ...prev, [key]: value }));
    setDirty(true);
  };
  const num = (key: string, label: string, detail?: string) => (
    <label className="form-wide" key={key}>
      <span>{t(label)}</span>
      <input
        type="number"
        value={values[key] ?? ""}
        onChange={(e) => set(key, e.target.value === "" ? null : Number(e.target.value))}
      />
      {detail ? <small className="muted">{t(detail)}</small> : null}
    </label>
  );
  const save = async () => {
    try {
      const payload: any = {};
      if (rawPolicy.trim()) {
        try {
          payload.shell_environment_policy = JSON.parse(rawPolicy);
        } catch {
          onError(t("JSON fields must be valid JSON."));
          return;
        }
      } else {
        payload.shell_environment_policy = null;
      }
      for (const key of [
        "reasoning_effort",
        "bash_timeout_s",
        "retry_budget_s",
        "request_max_retries",
        "stream_max_retries",
        "stream_idle_timeout_ms",
      ]) {
        const value = values[key];
        if (value === undefined) continue;
        if (value === null || value === "") continue;
        payload[key] = value;
      }
      await apiPost("/api/workbench/advanced", { values: payload });
      setDirty(false);
      onNote(t("Saved"));
    } catch (e) {
      onError(errorText(e));
    }
  };
  return (
    <div className="advanced-defaults">
      <div className="form-grid">
        <label>
          <span>{t("Default reasoning effort")}</span>
          <select
            value={values.reasoning_effort || ""}
            onChange={(e) => set("reasoning_effort", e.target.value || null)}
          >
            <option value="">—</option>
            {["none", "low", "medium", "high", "xhigh", "max"].map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
        </label>
        {num("bash_timeout_s", "Shell timeout (seconds)")}
        {num("request_max_retries", "HTTP request retries")}
        {num("stream_max_retries", "Stream reconnect retries")}
        {num("stream_idle_timeout_ms", "Stream idle timeout (milliseconds)")}
        {num("retry_budget_s", "Retry wait cap (seconds, optional)")}
      </div>
      <label className="form-wide">
        <span>{t("Shell environment policy (JSON)")}</span>
        <textarea
          rows={2}
          className="mono"
          value={rawPolicy}
          onChange={(e) => {
            setRawPolicy(e.target.value);
            setDirty(true);
          }}
        />
      </label>
      <div className="modal-actions">
        <button className="primary" disabled={!dirty} onClick={() => void save()}>
          {t("Save defaults")}
        </button>
      </div>
    </div>
  );
}

function SkillsTab({ data, onNote, onError }: { data: any; onNote: (s: string) => void; onError: (s: string) => void }) {
  const { t } = useI18n();
  const [skills, setSkills] = useState<any[]>([]);
  const [editing, setEditing] = useState<{ name: string; text: string; isNew: boolean } | null>(null);
  const load = useCallback(() => {
    apiGet("/api/workbench/skills")
      .then((res) => setSkills(Array.isArray(res.items) ? res.items : []))
      .catch((e) => onError(errorText(e)));
  }, [onError]);
  useEffect(load, [load]);
  const save = async () => {
    if (!editing?.name.trim()) return;
    try {
      await apiPost("/api/workbench/skill", {
        name: editing.name.trim(),
        text: editing.text,
        replace: !editing.isNew || true,
      });
      onNote(t("Skill saved"));
      setEditing(null);
      load();
    } catch (e) {
      onError(errorText(e));
    }
  };
  const remove = async (name: string) => {
    if (!window.confirm(t("Remove {name}?", { name }))) return;
    try {
      await apiPost("/api/workbench/skill", { name, remove: true, confirm: true });
      load();
    } catch (e) {
      onError(errorText(e));
    }
  };
  const project = (data?.skills || []).filter((s: any) => !String(s.path || "").startsWith(`${data?.home}/skills/`));
  return (
    <>
      <h3>{t("Your instructions")}</h3>
      {project.length ? (
        <>
          <div className="muted small">{t("From this project")}</div>
          {project.map((s: any) => (
            <Card key={s.path || s.name} title={s.name} detail={s.description || s.path} />
          ))}
        </>
      ) : null}
      <Card
        title="AGENTS.md"
        detail={
          data?.instructions
            ? data.instructions
            : t("Not written yet. Write {path} and the model reads it at the start of every conversation.", {
                path: `${data?.home || ""}/AGENTS.md`,
              })
        }
      />
      <h3>{t("Skills")}</h3>
      <div className="skills-list">
        {skills.map((skill) => (
          <div className="skill-row" key={skill.name}>
            <span>{skill.name}</span>
            <span className="skill-actions">
              <button className="mini-btn" onClick={() => setEditing({ name: skill.name, text: skill.text, isNew: false })}>
                {t("Edit")}
              </button>
              <button className="mini-btn danger-text" onClick={() => void remove(skill.name)}>
                {t("Remove")}
              </button>
            </span>
          </div>
        ))}
        {!skills.length ? <div className="muted small">{t("No skills yet.")}</div> : null}
      </div>
      {editing ? (
        <div className="skill-editor">
          <label>
            <span>{t("Skill name")}</span>
            <input
              value={editing.name}
              disabled={!editing.isNew}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
            />
          </label>
          <textarea
            rows={10}
            value={editing.text}
            placeholder={"---\nname: my-skill\ndescription: ...\n---\n..."}
            onChange={(e) => setEditing({ ...editing, text: e.target.value })}
          />
          <div className="modal-actions">
            <button className="ghost" onClick={() => setEditing(null)}>
              {t("Cancel")}
            </button>
            <button className="primary" onClick={() => void save()}>
              {t("Save skill")}
            </button>
          </div>
        </div>
      ) : (
        <button className="ghost" onClick={() => setEditing({ name: "", text: "---\nname: \ndescription: \n---\n", isNew: true })}>
          ＋ {t("New skill")}
        </button>
      )}
    </>
  );
}

function UsageTab() {
  const { t } = useI18n();
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    apiGet("/api/workbench/usage")
      .then(setData)
      .catch((e) => setError(errorText(e)));
  }, []);
  return (
    <>
      <h3>{t("Usage & activity")}</h3>
      {error ? <div className="error-banner">{error}</div> : null}
      {!data ? (
        <div className="muted">{t("Loading…")}</div>
      ) : (
        <>
          <p className="muted small">{t(data.note || "Local session estimates, not a provider bill or remaining subscription quota.")}</p>
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>{t("Title")}</th>
                  <th>{t("Service")}</th>
                  <th>{t("Status")}</th>
                  <th>{t("Cost")}</th>
                  <th>{t("Input")}</th>
                  <th>{t("Output")}</th>
                </tr>
              </thead>
              <tbody>
                {(data.items || []).map((row: any) => (
                  <tr key={row.id}>
                    <td>{row.title || row.id}</td>
                    <td>{row.service || "—"}</td>
                    <td>{row.status || "—"}</td>
                    <td>{row.cost_known === false ? "?" : `$${Number(row.cost || 0).toFixed(4)}`}</td>
                    <td>{row.input || 0}</td>
                    <td>{row.output || 0}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!(data.items || []).length ? <div className="muted small">{t("No sessions yet")}</div> : null}
        </>
      )}
    </>
  );
}

function WorkspacesTab({ onError }: { onError: (s: string) => void }) {
  const { t } = useI18n();
  const [data, setData] = useState<any>(null);
  const load = () => {
    apiGet("/api/workbench/workspaces")
      .then(setData)
      .catch((e) => onError(errorText(e)));
  };
  useEffect(load, []);
  const cleanup = async (id: string) => {
    if (!window.confirm(t("Delete workspace {id}? Type its ID to confirm.", { id }))) return;
    try {
      await apiPost("/api/workbench/cleanup", { id, confirm: id });
      load();
    } catch (e) {
      onError(errorText(e));
    }
  };
  return (
    <>
      <h3>{t("Workspaces")}</h3>
      <p className="muted small">
        {t("Workspaces are folders Su made so a conversation could work apart from your checkout.")}
      </p>
      {!data ? (
        <div className="muted">{t("Loading…")}</div>
      ) : !(data.items || []).length ? (
        <div className="muted small">{t("No managed workspaces yet.")}</div>
      ) : (
        data.items.map((item: any) => (
          <Card
            key={item.id}
            title={item.id}
            detail={
              <>
                <span className="mono small">{item.path}</span>
                <br />
                {item.files} {t("files")} · {Math.round(item.bytes / 1024)} KB
                {item.owners?.length ? ` · ${t("Owners")}: ${item.owners.map((o: any) => o.title || o.id).join(", ")}` : ""}
              </>
            }
          >
            <button className="ghost small danger-text" onClick={() => void cleanup(item.id)}>
              {t("Delete")}
            </button>
          </Card>
        ))
      )}
    </>
  );
}

function TrashTab({ onError, onChanged }: { onError: (s: string) => void; onChanged?: () => void }) {
  const { t } = useI18n();
  const [items, setItems] = useState<any[]>([]);
  const [loaded, setLoaded] = useState(false);
  const load = () => {
    apiGet("/api/workbench/trash")
      .then((data) => {
        setItems(Array.isArray(data.items) ? data.items : []);
        setLoaded(true);
      })
      .catch((e) => onError(errorText(e)));
  };
  useEffect(load, []);
  const restore = async (id: string) => {
    try {
      await apiPost("/api/workbench/restore", { id });
      load();
      onChanged?.();
    } catch (e) {
      onError(errorText(e));
    }
  };
  const purge = async (id: string) => {
    const typed = window.prompt(t("Type the ID to confirm"), "");
    if (typed !== id) return;
    try {
      await apiPost("/api/workbench/purge", { id, confirm: id });
      load();
    } catch (e) {
      onError(errorText(e));
    }
  };
  return (
    <>
      <h3>{t("Trash")}</h3>
      <p className="muted small">{t("Deleted conversations, with their history, until you delete them for good.")}</p>
      {!loaded ? (
        <div className="muted">{t("Loading…")}</div>
      ) : !items.length ? (
        <div className="muted small">{t("Trash is empty.")}</div>
      ) : (
        items.map((item) => (
          <Card key={item.id} title={item.title || item.id} detail={<span className="mono small">{item.cwd || ""}</span>}>
            <button className="ghost small" onClick={() => void restore(item.id)}>
              {t("Restore")}
            </button>
            <button className="ghost small danger-text" onClick={() => void purge(item.id)}>
              {t("Delete permanently…")}
            </button>
          </Card>
        ))
      )}
    </>
  );
}

function AboutTab({
  data,
  onCopy,
  onError,
  onReplaySplash,
}: {
  data: any;
  onCopy: (s: string) => void;
  onError: (s: string) => void;
  onReplaySplash?: () => void;
}) {
  const { t } = useI18n();
  const [health, setHealth] = useState<any>(null);
  useEffect(() => {
    apiGet("/api/workbench/health")
      .then(setHealth)
      .catch((e) => onError(errorText(e)));
  }, [onError]);
  const repair = async () => {
    if (!window.confirm(t("Back up and reset invalid configuration?"))) return;
    try {
      await apiPost("/api/workbench/repair-config", { confirm: true });
      window.location.reload();
    } catch (e) {
      onError(errorText(e));
    }
  };
  return (
    <>
      <div className="about-hero">
        <SuLogo size={32} />
        <div>
          <b>Su {data?.version || "—"}</b>
          <div className="muted small">{t("One loop, one bash tool, and a transcript the model edits itself.")}</div>
        </div>
        {onReplaySplash ? (
          <button className="ghost small" style={{ marginLeft: "auto" }} onClick={onReplaySplash}>
            {t("Replay intro animation")}
          </button>
        ) : null}
      </div>
      <h3>{t("Service health")}</h3>
      {health ? (
        <div className="health-grid">
          <div><span className="muted small">{t("Version")}</span><b>{health.version}</b></div>
          <div><span className="muted small">PID</span><b>{health.pid}</b></div>
          <div><span className="muted small">{t("Status")}</span><b>{health.busy ? t("Running") : t("Healthy · idle")}</b></div>
          <div><span className="muted small">Git</span><b>{health.git ? t("Available") : t("Not found")}</b></div>
          <div><span className="muted small">Config</span><b>{health.config_ok ? t("Config valid") : t("Config invalid")}</b></div>
          <div><span className="muted small">Terminals</span><b>{health.terminals}</b></div>
        </div>
      ) : (
        <div className="muted small">{t("Loading…")}</div>
      )}
      {health && !health.config_ok ? (
        <div className="error-banner">
          {health.config_error}
          <button className="ghost small" onClick={() => void repair()}>
            {t("Back up and reset invalid configuration")}
          </button>
        </div>
      ) : null}
      {health ? (
        <button
          className="ghost small"
          onClick={() => onCopy(JSON.stringify({ ...health, paths: data?.paths }, null, 2))}
        >
          {t("Copy diagnostics")}
        </button>
      ) : null}
      <h3>{t("Where things are")}</h3>
      {data?.paths ? (
        <>
          <Card title={t("Configuration")} detail={<span className="mono small">{data.paths.config}</span>}>
            <button className="ghost small" onClick={() => onCopy(data.paths.config)}>
              {t("Copy path")}
            </button>
          </Card>
          <Card title={t("Session data")} detail={<span className="mono small">{data.paths.sessions}</span>}>
            <button className="ghost small" onClick={() => onCopy(data.paths.sessions)}>
              {t("Copy path")}
            </button>
          </Card>
        </>
      ) : null}
      <p className="muted small">
        {t("The terminal has the same conversations: freehand -c continues the latest one here, freehand --resume picks one.")}
      </p>
      <p className="muted small">
        Chat: <span className="mono">POST /ag-ui</span> · json-render render_ui · React + TS + Vite
      </p>
    </>
  );
}
