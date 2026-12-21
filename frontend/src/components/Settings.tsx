import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost, errorText } from "../api";

interface Props {
  onClose: () => void;
  onThemeChange?: (theme: string) => void;
  onSettingsChange?: () => void;
}

export function SettingsPanel({ onClose, onThemeChange, onSettingsChange }: Props) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  const [savedNote, setSavedNote] = useState("");
  const [keyService, setKeyService] = useState("openai");
  const [keyValue, setKeyValue] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await apiGet("/api/settings");
      setData(res);
      setError("");
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const saveSetting = async (key: string, value: any) => {
    setError("");
    setSavedNote("");
    try {
      const res = await apiPost("/api/settings", { key, value });
      setData((prev: any) => ({ ...prev, values: res.values }));
      setSavedNote("已保存（新会话生效）");
      onSettingsChange?.();
      if (key === "web_theme") {
        const theme = value || "dark";
        onThemeChange?.(theme);
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const saveKey = async () => {
    if (!keyValue.trim()) return;
    try {
      const res = await apiPost("/api/login", { service: keyService, key: keyValue.trim(), default: true });
      setData(res);
      setKeyValue("");
      setSavedNote("API Key 已保存");
    } catch (e) {
      setError(errorText(e));
    }
  };

  const useService = async (service: string) => {
    try {
      const res = await apiPost("/api/provider", { service });
      setData(res);
      setSavedNote("已切换默认服务（新会话生效）");
      onSettingsChange?.();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const values = data?.values || {};
  const uiToolOn = values.ui_tool !== false;

  return (
    <div className="settings-panel">
      <div className="panel-head">
        <h2>设置</h2>
        <button className="ghost" onClick={onClose}>
          返回对话
        </button>
      </div>
      {error ? <div className="error-banner">{error}</div> : null}
      {savedNote ? <div className="ok-banner">{savedNote}</div> : null}
      {!data ? (
        <div className="muted">加载设置中…</div>
      ) : (
        <div className="settings-grid">
          <section className="settings-card">
            <h3>界面与交互</h3>
            <div className="setting-row">
              <div>
                <div className="setting-label">OpenUI 可操作卡片（render_ui 工具）</div>
                <div className="setting-desc">
                  仅在 Web / AG-UI 聊天会话注册。默认开启；关闭后新会话不再提供该工具。环境变量
                  FREEHAND_UI_TOOL=0 可强制全局关闭。
                </div>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={uiToolOn}
                  onChange={(e) => void saveSetting("ui_tool", e.target.checked)}
                />
                <span className="slider" />
              </label>
            </div>
            <div className="setting-row">
              <div>
                <div className="setting-label">显示思考过程</div>
                <div className="setting-desc">模型推理摘要的显示方式。</div>
              </div>
              <select
                value={values.show_thinking || "titles"}
                onChange={(e) => void saveSetting("show_thinking", e.target.value)}
              >
                <option value="titles">标题</option>
                <option value="full">完整</option>
                <option value="off">关闭</option>
              </select>
            </div>
            <div className="setting-row">
              <div>
                <div className="setting-label">主题</div>
                <div className="setting-desc">FreeHand 与 OpenUI 卡片统一的明暗主题。</div>
              </div>
              <select
                value={values.web_theme || "dark"}
                onChange={(e) => void saveSetting("web_theme", e.target.value)}
              >
                <option value="dark">深色</option>
                <option value="light">浅色</option>
                <option value="system">跟随系统</option>
              </select>
            </div>
            <div className="setting-row">
              <div>
                <div className="setting-label">进度更新</div>
                <div className="setting-desc">运行中给模型提供进度提示与空闲提醒。</div>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={values.progress_updates !== false}
                  onChange={(e) => void saveSetting("progress_updates", e.target.checked)}
                />
                <span className="slider" />
              </label>
            </div>
            <div className="setting-row">
              <div>
                <div className="setting-label">追问建议</div>
                <div className="setting-desc">回复完成后生成下一步建议问题。</div>
              </div>
              <label className="switch">
                <input
                  type="checkbox"
                  checked={values.next_question === true}
                  onChange={(e) => void saveSetting("next_question", e.target.checked)}
                />
                <span className="slider" />
              </label>
            </div>
          </section>

          <section className="settings-card">
            <h3>模型与服务</h3>
            <div className="kv-grid">
              <div className="kv-key">当前服务</div>
              <div>
                {data.current || "—"} {data.provider ? `(${data.provider})` : ""}
              </div>
              <div className="kv-key">新会话默认模型</div>
              <div>{data.model || "—"}</div>
              <div className="kv-key">API Base</div>
              <div className="mono">{data.api_base || "—"}</div>
              <div className="kv-key">连接</div>
              <div>{data.connection_name || "当前配置"}</div>
              <div className="kv-key">MCP 服务</div>
              <div>{data.mcp?.length ? data.mcp.map((m: any) => m.name).join("、") : "无"}</div>
              <div className="kv-key">技能</div>
              <div>{data.skills?.length ? data.skills.length + " 个" : "无"}</div>
              <div className="kv-key">配置路径</div>
              <div className="mono small">{data.paths?.config || "—"}</div>
            </div>
            <div className="credentials-list">
              {(data.credentials || []).map((c: any) => (
                <span key={c.id || c.name} className={`cred-chip ${c.present ? "ok" : ""}`}>
                  {c.name || c.id}: {c.present ? "已配置" : "未配置"}
                </span>
              ))}
            </div>
            <div className="key-form">
              <select value={keyService} onChange={(e) => setKeyService(e.target.value)}>
                {["openai", "anthropic", "chatgpt", "copilot"].map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <input
                type="password"
                value={keyValue}
                onChange={(e) => setKeyValue(e.target.value)}
                placeholder="粘贴 API Key（不会回显）"
                autoComplete="off"
              />
              <button className="primary" onClick={() => void saveKey()} disabled={!keyValue.trim()}>
                保存 Key
              </button>
            </div>
            <div className="service-actions">
              {["chatgpt", "openai", "anthropic"].map((s) => (
                <button key={s} className="ghost" onClick={() => void useService(s)}>
                  设为默认：{s}
                </button>
              ))}
            </div>
            <div className="setting-desc">
              自定义 OpenAI 兼容端点（如 OpenCode）可通过 config.json 的 provider/api_base/model/api_key_env 配置；
              当前部署默认使用 OpenCode deepseek-v4.1-flash。
            </div>
          </section>

          <section className="settings-card">
            <h3>关于</h3>
            <div className="kv-grid">
              <div className="kv-key">版本</div>
              <div>FreeHand {data.version || "—"}（React + AG-UI + OpenUI）</div>
              <div className="kv-key">Home</div>
              <div className="mono small">{data.home || "—"}</div>
              <div className="kv-key">说明</div>
              <div className="small">
                聊天走 AG-UI 1.0 的 <span className="mono">POST /ag-ui</span> 流；可操作卡片由 OpenUI 渲染，
                按钮可用 @ToAssistant 继续对话、@OpenUrl 打开链接、@Set/@Reset 更新卡片状态。
              </div>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
