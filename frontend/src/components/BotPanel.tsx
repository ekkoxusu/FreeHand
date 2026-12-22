import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost, errorText } from "../api";
import { useI18n } from "../i18n";
import { BotAvatar } from "./BotAvatar";

interface Props {
  botId: string;
  initialTab?: string;
  onClose: () => void;
  onChanged: () => void;
  onDeleted: (id: string) => void;
}

const TABS = ["general", "soul", "memory", "skills", "schedules", "inbox"];

function statusLabel(type: string, status: string): string {
  if (status === "queued" || status === "processing") return "Waiting";
  if (status === "failed") return "Failed";
  if (status === "timeout") return "Timeout";
  if (status === "done") return type === "reply" ? "Replied" : "Done";
  return status || "—";
}

export function BotPanel({ botId, initialTab, onClose, onChanged, onDeleted }: Props) {
  const { t } = useI18n();
  const [tab, setTab] = useState(initialTab || "general");
  const [detail, setDetail] = useState<any>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [form, setForm] = useState({ name: "", description: "", model: "", provider: "", workspace: "" });
  const [whitelist, setWhitelist] = useState<string[]>([]);
  const [soul, setSoul] = useState("");
  const [memoryFile, setMemoryFile] = useState("MEMORY.md");
  const [memoryText, setMemoryText] = useState("");
  const [newMemoryFile, setNewMemoryFile] = useState("");
  const [scheduleForm, setScheduleForm] = useState({
    name: "",
    cron: "",
    at: "",
    prompt: "",
    command: "",
    enabled: true,
  });
  const [threads, setThreads] = useState<any[]>([]);
  const [thread, setThread] = useState<any>(null);

  const load = useCallback(async () => {
    try {
      const data = await apiGet(`/api/bots/${encodeURIComponent(botId)}`);
      setDetail(data);
      setError("");
      const bot = data.bot || {};
      setForm({
        name: bot.name || "",
        description: bot.description || "",
        model: bot.model || "",
        provider: bot.provider || "",
        workspace: bot.workspace || "",
      });
      setWhitelist(Array.isArray(data.mcp_whitelist) ? data.mcp_whitelist : []);
      setSoul(data.soul || "");
      const files = Array.isArray(data.memory) ? data.memory : [];
      const current = files.find((f: any) => f.name === memoryFile) || files[0];
      if (current) {
        setMemoryFile(current.name);
        setMemoryText(current.content || "");
      }
    } catch (e) {
      setError(errorText(e));
    }
  }, [botId, memoryFile]);

  const loadInbox = useCallback(async () => {
    try {
      const data = await apiGet(`/api/bots/${encodeURIComponent(botId)}/threads`);
      setThreads(Array.isArray(data.threads) ? data.threads : []);
    } catch (e) {
      setError(errorText(e));
    }
  }, [botId]);

  useEffect(() => {
    setTab(initialTab || "general");
  }, [botId, initialTab]);

  useEffect(() => {
    void load();
  }, [botId]);

  useEffect(() => {
    if (tab === "inbox") void loadInbox();
  }, [tab, loadInbox]);

  const act = async (fn: () => Promise<any>, message = "") => {
    setError("");
    setNotice("");
    try {
      const res = await fn();
      if (message) setNotice(message);
      return res;
    } catch (e) {
      setError(errorText(e));
      return null;
    }
  };

  const saveGeneral = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await act(
      () =>
        apiPost(`/api/bots/${encodeURIComponent(botId)}`, {
          ...form,
          mcp_servers: whitelist,
        }),
      t("Saved"),
    );
    if (res?.detail) setDetail(res.detail);
    onChanged();
  };

  const deleteBot = async () => {
    if (botId === "default") return;
    if (!window.confirm(t("Delete this bot?"))) return;
    const res = await act(() => apiPost(`/api/bots/${encodeURIComponent(botId)}/delete`, {}));
    if (res) {
      onDeleted(botId);
      onClose();
    }
  };

  const uploadAvatar = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError("");
    setNotice("");
    if (file.size > 2 * 1024 * 1024) {
      setError(t("Avatar must be 2 MB or smaller"));
      return;
    }
    setAvatarBusy(true);
    try {
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const res = await apiPost(`/api/bots/${encodeURIComponent(botId)}/avatar`, { data, name: file.name });
      setDetail(res);
      setNotice(t("Saved"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setAvatarBusy(false);
    }
  };

  const removeAvatar = async () => {
    setError("");
    setNotice("");
    setAvatarBusy(true);
    try {
      const res = await apiPost(`/api/bots/${encodeURIComponent(botId)}/avatar`, { remove: true });
      setDetail(res);
      setNotice(t("Saved"));
      onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setAvatarBusy(false);
    }
  };

  const saveSoul = async (e: React.FormEvent) => {
    e.preventDefault();
    await act(() => apiPost(`/api/bots/${encodeURIComponent(botId)}/soul`, { content: soul }), t("Saved"));
  };

  const pickMemory = (name: string) => {
    const files = Array.isArray(detail?.memory) ? detail.memory : [];
    const found = files.find((f: any) => f.name === name);
    setMemoryFile(name);
    setMemoryText(found?.content || "");
  };

  const saveMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    let file = memoryFile;
    if (newMemoryFile.trim()) {
      const raw = newMemoryFile.trim();
      file = raw === "MEMORY.md" || raw.startsWith("memory/") ? raw : `memory/${raw.endsWith(".md") ? raw : raw + ".md"}`;
    }
    const res = await act(
      () =>
        apiPost(`/api/bots/${encodeURIComponent(botId)}/memory`, {
          file,
          content: memoryText,
          mode: "replace",
        }),
      t("Saved"),
    );
    if (res?.memory) {
      setDetail((prev: any) => (prev ? { ...prev, memory: res.memory } : prev));
      setMemoryFile(file);
      setNewMemoryFile("");
    }
  };

  const addSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    const body: Record<string, any> = { name: scheduleForm.name.trim(), enabled: scheduleForm.enabled };
    for (const key of ["cron", "at", "prompt", "command"] as const) {
      if (scheduleForm[key].trim()) body[key] = scheduleForm[key].trim();
    }
    const res = await act(() => apiPost(`/api/bots/${encodeURIComponent(botId)}/schedules`, body));
    if (res) {
      setScheduleForm({ name: "", cron: "", at: "", prompt: "", command: "", enabled: true });
      await load();
      onChanged();
    }
  };

  const scheduleAction = async (name: string, action: "delete" | "toggle" | "run", enabled?: boolean) => {
    const path = `/api/bots/${encodeURIComponent(botId)}/schedules/${encodeURIComponent(name)}/${action}`;
    const res = await act(() => apiPost(path, action === "toggle" ? { enabled } : {}));
    if (res) {
      await load();
      onChanged();
    }
  };

  const openThread = async (threadId: string) => {
    const res = await act(() => apiGet(`/api/bots/${encodeURIComponent(botId)}/threads/${encodeURIComponent(threadId)}`));
    if (res) {
      setThread(res);
      await loadInbox();
      onChanged();
    }
  };

  const files = Array.isArray(detail?.memory) ? detail.memory : [];
  const schedules = Array.isArray(detail?.schedules) ? detail.schedules : [];
  const runs = Array.isArray(detail?.runs) ? detail.runs : [];
  const globalMcp = Array.isArray(detail?.mcp_servers) ? detail.mcp_servers : [];
  const skills = Array.isArray(detail?.skills) ? detail.skills : [];
  const commands = Array.isArray(detail?.commands) ? detail.commands : [];

  return (
    <div className="bot-panel" data-bot-panel={botId}>
      <div className="panel-head">
        <div className="bot-panel-title">
          <BotAvatar bot={{ id: botId, name: detail?.bot?.name || botId, avatar_url: detail?.bot?.avatar_url }} size={22} />
          <strong>{detail?.bot?.name || botId}</strong> <span className="muted small">{botId}</span>
        </div>
        <button className="ghost" onClick={onClose}>
          {t("Back to chat")}
        </button>
      </div>
      {detail ? (
        <div className="bot-avatar-editor">
          <BotAvatar bot={detail.bot || { id: botId, name: botId }} size={64} />
          <div className="bot-avatar-editor-actions">
            <label className="bot-avatar-upload">
              {t("Upload avatar")}
              <input
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                aria-label={t("Upload avatar")}
                disabled={avatarBusy}
                onChange={(e) => void uploadAvatar(e)}
              />
            </label>
            <button
              type="button"
              className="ghost"
              disabled={avatarBusy || !detail.bot?.has_avatar}
              onClick={() => void removeAvatar()}
            >
              {t("Remove avatar")}
            </button>
            {avatarBusy ? <span className="muted small">{t("Loading…")}</span> : null}
          </div>
        </div>
      ) : null}
      <div className="bot-tabs">
        {TABS.map((name) => (
          <button
            key={name}
            data-tab={name}
            className={tab === name ? "bot-tab active" : "bot-tab"}
            onClick={() => setTab(name)}
          >
            {t(name === "general" ? "General" : name === "soul" ? "SOUL.md" : name === "memory" ? "Memory"
              : name === "skills" ? "Skills" : name === "schedules" ? "Schedules" : "Inbox")}
          </button>
        ))}
      </div>
      {error ? (
        <div className="error-banner bot-panel-error" role="alert">
          {error}
        </div>
      ) : null}
      {notice ? <div className="bot-panel-notice">{notice}</div> : null}
      {!detail ? (
        <div className="muted small">{t("Loading…")}</div>
      ) : (
        <div className="bot-panel-body">
          {tab === "general" ? (
            <form className="bot-general-form" onSubmit={saveGeneral}>
              <label>
                {t("Display name")}
                <input name="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              </label>
              <label>
                {t("Description")}
                <input
                  name="description"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                />
              </label>
              <div className="bot-form-row">
                <label>
                  {t("Provider")}
                  <input
                    name="provider"
                    value={form.provider}
                    placeholder={t("Inherit default")}
                    onChange={(e) => setForm({ ...form, provider: e.target.value })}
                  />
                </label>
                <label>
                  {t("Model")}
                  <input
                    name="model"
                    value={form.model}
                    placeholder={t("Inherit default")}
                    onChange={(e) => setForm({ ...form, model: e.target.value })}
                  />
                </label>
              </div>
              <label>
                {t("Workspace")}
                <input
                  name="workspace"
                  value={form.workspace}
                  placeholder={detail.workspace}
                  onChange={(e) => setForm({ ...form, workspace: e.target.value })}
                />
              </label>
              <div className="bot-mcp-whitelist">
                <div className="section-head">{t("MCP whitelist")}</div>
                {globalMcp.length === 0 ? (
                  <div className="muted small">{t("No MCP servers configured")}</div>
                ) : (
                  globalMcp.map((m: any) => (
                    <label key={m.name} className="checkbox-row">
                      <input
                        type="checkbox"
                        name={`mcp-${m.name}`}
                        checked={whitelist.includes(m.name)}
                        onChange={(e) => {
                          setWhitelist((prev) =>
                            e.target.checked ? [...new Set([...prev, m.name])] : prev.filter((n) => n !== m.name),
                          );
                        }}
                      />
                      <span>{m.name}</span>
                      <span className="muted small">{m.target}</span>
                    </label>
                  ))
                )}
              </div>
              <div className="bot-form-actions">
                <button className="primary" type="submit">
                  {t("Save bot")}
                </button>
                <button
                  className="ghost danger-text"
                  type="button"
                  disabled={botId === "default"}
                  onClick={() => void deleteBot()}
                >
                  {t("Delete bot")}
                </button>
              </div>
            </form>
          ) : null}
          {tab === "soul" ? (
            <form className="bot-soul-form" onSubmit={saveSoul}>
              <label>
                {t("SOUL.md")}
                <textarea name="soul" rows={16} value={soul} onChange={(e) => setSoul(e.target.value)} />
              </label>
              <button className="primary" type="submit">
                {t("Save")}
              </button>
            </form>
          ) : null}
          {tab === "memory" ? (
            <form className="bot-memory" onSubmit={saveMemory}>
              <div className="memory-file-list">
                {files.map((f: any) => (
                  <button
                    key={f.name}
                    type="button"
                    className={`memory-file ${memoryFile === f.name ? "active" : ""}`}
                    data-file={f.name}
                    onClick={() => pickMemory(f.name)}
                  >
                    {f.name}
                  </button>
                ))}
              </div>
              <label>
                {t("New memory file")}
                <input
                  name="newMemoryFile"
                  value={newMemoryFile}
                  placeholder="memory/topic.md"
                  onChange={(e) => setNewMemoryFile(e.target.value)}
                />
              </label>
              <label>
                {memoryFile}
                <textarea
                  name="memory"
                  rows={14}
                  value={memoryText}
                  onChange={(e) => setMemoryText(e.target.value)}
                />
              </label>
              <button className="primary" type="submit">
                {t("Save memory")}
              </button>
            </form>
          ) : null}
          {tab === "skills" ? (
            <div className="bot-skills">
              <div className="section-head">{t("Skills")}</div>
              {skills.length === 0 ? (
                <div className="muted small">{t("No skills")}</div>
              ) : (
                skills.map((s: any) => (
                  <div key={s.name} className="skill-row">
                    <strong>{s.name}</strong> <span className="muted small">{s.description}</span>
                  </div>
                ))
              )}
              <div className="section-head">{t("Commands")}</div>
              {commands.length === 0 ? (
                <div className="muted small">{t("No commands")}</div>
              ) : (
                commands.map((c: any) => (
                  <div key={c.name} className="skill-row">
                    <strong>{c.name}</strong>
                  </div>
                ))
              )}
            </div>
          ) : null}
          {tab === "schedules" ? (
            <div className="bot-schedules">
              <form className="schedule-add-form" onSubmit={addSchedule}>
                <label>
                  {t("Name")}
                  <input
                    name="name"
                    value={scheduleForm.name}
                    onChange={(e) => setScheduleForm({ ...scheduleForm, name: e.target.value })}
                    required
                  />
                </label>
                <div className="bot-form-row">
                  <label>
                    {t("Cron (5 fields)")}
                    <input
                      name="cron"
                      value={scheduleForm.cron}
                      placeholder="0 9 * * *"
                      onChange={(e) => setScheduleForm({ ...scheduleForm, cron: e.target.value })}
                    />
                  </label>
                  <label>
                    {t("At (ISO)")}
                    <input
                      name="at"
                      value={scheduleForm.at}
                      placeholder="2026-01-01T09:00:00"
                      onChange={(e) => setScheduleForm({ ...scheduleForm, at: e.target.value })}
                    />
                  </label>
                </div>
                <div className="bot-form-row">
                  <label>
                    {t("Prompt")}
                    <input
                      name="prompt"
                      value={scheduleForm.prompt}
                      onChange={(e) => setScheduleForm({ ...scheduleForm, prompt: e.target.value })}
                    />
                  </label>
                  <label>
                    {t("Command")}
                    <input
                      name="command"
                      value={scheduleForm.command}
                      placeholder={t("commands/<name>.md")}
                      onChange={(e) => setScheduleForm({ ...scheduleForm, command: e.target.value })}
                    />
                  </label>
                </div>
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    name="enabled"
                    checked={scheduleForm.enabled}
                    onChange={(e) => setScheduleForm({ ...scheduleForm, enabled: e.target.checked })}
                  />
                  <span>{t("Enabled")}</span>
                </label>
                <button className="primary" type="submit">
                  {t("Add schedule")}
                </button>
              </form>
              <div className="section-head">
                {t("Schedules")}
                <button className="mini-add" title={t("Refresh")} onClick={() => void load()}>
                  ↻
                </button>
              </div>
              {schedules.length === 0 ? <div className="muted small">{t("No schedules yet")}</div> : null}
              {schedules.map((s: any) => (
                <div key={s.name} className="schedule-row" data-name={s.name}>
                  <div>
                    <strong>{s.name}</strong>{" "}
                    <span className="muted small">{s.cron ? `cron ${s.cron}` : `at ${s.at}`}</span>{" "}
                    <span className="muted small">{s.enabled ? "on" : "off"}</span>
                  </div>
                  <div className="schedule-actions">
                    <button
                      className="mini-btn"
                      onClick={() => void scheduleAction(s.name, "toggle", !s.enabled)}
                    >
                      {s.enabled ? t("Disable") : t("Enable")}
                    </button>
                    <button className="mini-btn" onClick={() => void scheduleAction(s.name, "run")}>
                      {t("Run now")}
                    </button>
                    <button className="mini-btn danger-text" onClick={() => void scheduleAction(s.name, "delete")}>
                      {t("Delete")}
                    </button>
                  </div>
                </div>
              ))}
              <div className="section-head">{t("Run history")}</div>
              {runs.length === 0 ? <div className="muted small">{t("No runs yet")}</div> : null}
              {runs.slice().reverse().map((r: any, i: number) => (
                <div key={i} className="schedule-run" data-status={r.status}>
                  {r.task} · {r.status} · {Number(r.duration_s || 0).toFixed(2)}s · {r.session_id || "-"}
                  {r.error ? ` · ${r.error}` : ""}
                </div>
              ))}
            </div>
          ) : null}
          {tab === "inbox" ? (
            <div className="bot-inbox">
              <div className="section-head">
                {t("Threads")}
                <button className="mini-add" title={t("Refresh")} onClick={() => void loadInbox()}>
                  ↻
                </button>
              </div>
              {threads.length === 0 ? <div className="muted small">{t("No messages")}</div> : null}
              {threads.map((th: any) => (
                <button
                  key={th.thread_id}
                  className={`inbox-thread ${thread?.thread_id === th.thread_id ? "active" : ""}`}
                  data-thread={th.thread_id}
                  onClick={() => void openThread(th.thread_id)}
                >
                  <span className="inbox-subject">{th.subject || "(no subject)"}</span>
                  <span className="muted small">{th.participants?.join(", ")}</span>
                  {th.unread ? <span className="bot-unread">{th.unread}</span> : null}
                  <span className="mini-tag">{statusLabel(th.last_type, th.last_status)}</span>
                </button>
              ))}
              {thread ? (
                <div className="inbox-thread-view">
                  <div className="section-head">{thread.subject || thread.thread_id}</div>
                  {(thread.messages || []).map((m: any) => (
                    <div key={m.id} className="inbox-message" data-status={m.status} data-type={m.type}>
                      <div className="inbox-message-head">
                        {m.from} → {m.to} · {m.type} · <span>{statusLabel(m.type, m.status)}</span>
                      </div>
                      {m.subject ? <div className="inbox-message-subject">{m.subject}</div> : null}
                      <div className="inbox-message-body">{m.body}</div>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
