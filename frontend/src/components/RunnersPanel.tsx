import { useCallback, useEffect, useState } from "react";
import { apiGet, apiPost, errorText } from "../api";
import { useI18n } from "../i18n";
import { Modal } from "./Modal";

interface Props {
  onClose: () => void;
}

export function RunnersPanel({ onClose }: Props) {
  const { t } = useI18n();
  const [runners, setRunners] = useState<any[]>([]);
  const [jobs, setJobs] = useState<any[]>([]);
  const [downloads, setDownloads] = useState<any[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const [addOpen, setAddOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [newTags, setNewTags] = useState("");
  const [createdToken, setCreatedToken] = useState<{ name: string; token: string } | null>(null);

  const [deployFor, setDeployFor] = useState<any | null>(null);
  const [deployForm, setDeployForm] = useState({
    repo_url: "",
    branch: "",
    local_path: "",
    port_map: "",
    health_url: "",
  });

  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [jobDetail, setJobDetail] = useState<any | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await apiGet("/api/runners");
      setRunners(Array.isArray(data.runners) ? data.runners : []);
      setJobs(Array.isArray(data.jobs) ? data.jobs : []);
      setDownloads(Array.isArray(data.downloads) ? data.downloads : []);
      setError("");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!selectedJobId) {
      setJobDetail(null);
      return;
    }
    let alive = true;
    const load = async () => {
      try {
        const d = await apiGet(`/api/runners/jobs/${encodeURIComponent(selectedJobId)}`);
        if (alive) setJobDetail(d);
      } catch {
        // ignore transient poll error
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 1200);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [selectedJobId]);

  const createRunner = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    setError("");
    try {
      const tags = newTags
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await apiPost("/api/runners", { name: newName.trim(), tags });
      setCreatedToken({ name: res.runner?.name || newName.trim(), token: res.token });
      setNewName("");
      setNewTags("");
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const triggerInstall = async (r: any) => {
    setError("");
    try {
      const res = await apiPost(`/api/runners/${encodeURIComponent(r.id)}/install-env`, {});
      if (res.job?.id) setSelectedJobId(res.job.id);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const triggerPrune = async (r: any) => {
    setError("");
    try {
      const res = await apiPost(`/api/runners/${encodeURIComponent(r.id)}/prune`, {});
      if (res.job?.id) setSelectedJobId(res.job.id);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const triggerSelfUpdate = async (r: any) => {
    setError("");
    try {
      const res = await apiPost(`/api/runners/${encodeURIComponent(r.id)}/self-update`, {});
      if (res.job?.id) setSelectedJobId(res.job.id);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const submitDeploy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deployFor) return;
    setError("");
    try {
      const res = await apiPost(`/api/runners/${encodeURIComponent(deployFor.id)}/deploy`, deployForm);
      setDeployFor(null);
      if (res.job?.id) setSelectedJobId(res.job.id);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const cancelJob = async (jobId: string) => {
    try {
      await apiPost(`/api/runners/jobs/${encodeURIComponent(jobId)}/cancel`, {});
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const revokeRunner = async (r: any) => {
    if (!window.confirm(`${t("Revoke token for")} ${r.name}?`)) return;
    try {
      await apiPost(`/api/runners/${encodeURIComponent(r.id)}/revoke`, {});
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const deleteRunner = async (r: any) => {
    if (!window.confirm(`${t("Delete runner")} ${r.name}?`)) return;
    try {
      await apiPost(`/api/runners/${encodeURIComponent(r.id)}/delete`, {});
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const downloadBinary = async (item: { name: string; url: string }) => {
    try {
      const res = await fetch(item.url, {
        headers: { Authorization: `Bearer ${localStorage.getItem("freehand.token") || ""}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = item.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const serverOrigin = typeof window !== "undefined" ? window.location.origin : "http://10.8.0.1:18098";

  return (
    <div className="runners-panel">
      <div className="runners-head">
        <div>
          <h2>{t("Remote Runners")}</h2>
          <div className="muted small">
            {t("Connect Windows, macOS, or Linux machines to build & deploy Git projects with Docker.")}
          </div>
        </div>
        <div className="runners-head-actions">
          <button className="ghost small" onClick={() => void refresh()}>
            ↻ {t("Refresh")}
          </button>
          <button
            className="primary small"
            onClick={() => {
              setCreatedToken(null);
              setAddOpen(true);
            }}
          >
            ＋ {t("Add machine")}
          </button>
          <button className="ghost small" onClick={onClose}>
            ✕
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

      {downloads.length ? (
        <div className="runner-downloads">
          <span className="muted small">{t("Download su-runner client:")}</span>
          {downloads.map((d) => (
            <button key={d.name} className="ghost small" onClick={() => void downloadBinary(d)}>
              ⬇ {d.name.replace("su-runner-", "")} ({(d.size / (1024 * 1024)).toFixed(1)} MB)
            </button>
          ))}
        </div>
      ) : null}

      <div className="runners-grid">
        {loading && !runners.length ? <div className="muted small">{t("Loading…")}</div> : null}
        {!loading && !runners.length ? (
          <div className="runner-empty">
            <p className="muted">{t("No machines registered yet. Click 'Add machine' to generate a runner token.")}</p>
          </div>
        ) : null}
        {runners.map((r) => {
          const cap = r.capabilities || {};
          const provides: string[] = Array.isArray(cap.provides)
            ? cap.provides.filter((p: unknown): p is string => typeof p === "string" && p.trim() !== "")
            : [];
          return (
            <div key={r.id} className={`runner-card ${r.online ? "online" : "offline"}`}>
              <div className="runner-card-top">
                <div className="runner-card-title">
                  <span className={`worker-status-dot ${r.online ? "status-done" : r.revoked ? "status-error" : ""}`} />
                  <b>{r.name}</b>
                  <span className="muted small mono">{r.id}</span>
                </div>
                <span className="mini-tag">
                  {r.revoked ? t("Revoked") : r.online ? t("Online") : t("Offline")}
                </span>
              </div>
              <div className="runner-meta">
                <span>
                  {cap.os ? `${cap.os}/${cap.arch}` : t("Waiting for first connection")}
                </span>
                {cap.hostname ? <span className="mono">{cap.hostname}</span> : null}
                {typeof cap.disk_free_gb === "number" && cap.disk_free_gb >= 0 ? (
                  <span>
                    {t("Disk free")}: {cap.disk_free_gb} GB
                  </span>
                ) : null}
              </div>
              <div className="runner-badges">
                <span className={`mini-tag ${cap.docker_ready ? "ok-tag" : "warn-tag"}`}>
                  Docker: {cap.docker_ready ? `${cap.docker_version || "ready"} (${cap.docker_runtime || "ok"})` : t("Not ready")}
                </span>
                <span className="mini-tag">Git: {cap.git_ready ? "OK" : t("Missing")}</span>
                {cap.runner_version ? <span className="mini-tag mono">v{cap.runner_version}</span> : null}
              </div>
              {provides.length ? (
                <div className="runner-provides">
                  <span className="muted small">{t("Capabilities")}:</span>
                  {provides.map((p) => (
                    <span key={p} className="mini-tag">
                      {p}
                    </span>
                  ))}
                </div>
              ) : null}
              {cap.blocker ? <div className="muted small">{cap.blocker}</div> : null}
              <div className="runner-card-actions">
                <button
                  className="primary small"
                  disabled={!r.online}
                  onClick={() => {
                    setDeployFor(r);
                    setDeployForm({ repo_url: "", branch: "", local_path: "", port_map: "", health_url: "" });
                  }}
                >
                  {t("Deploy project")}
                </button>
                {!cap.docker_ready ? (
                  <button className="ghost small" disabled={!r.online} onClick={() => void triggerInstall(r)}>
                    {t("Install Docker")}
                  </button>
                ) : (
                  <button className="ghost small" disabled={!r.online} onClick={() => void triggerPrune(r)}>
                    {t("Prune cache")}
                  </button>
                )}
                <button className="ghost small" disabled={!r.online} onClick={() => void triggerSelfUpdate(r)}>
                  {t("Update client")}
                </button>
                {!r.revoked ? (
                  <button className="ghost small" onClick={() => void revokeRunner(r)}>
                    {t("Revoke")}
                  </button>
                ) : null}
                <button className="ghost small danger-text" onClick={() => void deleteRunner(r)}>
                  {t("Delete")}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <div className="runner-jobs-section">
        <h3>{t("Recent jobs")}</h3>
        <div className="runner-jobs-layout">
          <div className="runner-jobs-list">
            {!jobs.length ? <div className="muted small">{t("No jobs yet")}</div> : null}
            {jobs.map((j) => (
              <button
                key={j.id}
                className={`runner-job-row ${selectedJobId === j.id ? "active" : ""}`}
                onClick={() => setSelectedJobId(j.id)}
              >
                <span
                  className={`worker-status-dot ${
                    j.status === "running" || j.status === "queued"
                      ? "status-running"
                      : j.status === "done"
                        ? "status-done"
                        : "status-error"
                  }`}
                />
                <span className="runner-job-name">
                  {j.runner_name} · {j.type}
                </span>
                <span className="muted small mono">{j.status}</span>
              </button>
            ))}
          </div>
          {jobDetail ? (
            <div className="runner-log-box">
              <div className="runner-log-head">
                <span className="mono small">
                  {jobDetail.id} · {jobDetail.runner_name} · <b>{jobDetail.status}</b>
                  {jobDetail.detail ? ` (${jobDetail.detail})` : ""}
                </span>
                {jobDetail.status === "running" || jobDetail.status === "queued" ? (
                  <button className="ghost small danger-text" onClick={() => void cancelJob(jobDetail.id)}>
                    {t("Cancel job")}
                  </button>
                ) : null}
              </div>
              <pre className="runner-log-pre">
                {(jobDetail.logs || []).length ? jobDetail.logs.join("\n") : t("Waiting for logs…")}
              </pre>
            </div>
          ) : null}
        </div>
      </div>

      {addOpen ? (
        <Modal title={t("Add machine")} onClose={() => setAddOpen(false)}>
          {createdToken ? (
            <div className="runner-token-box">
              <p className="muted small">
                {t("Copy this token now (shown once). Run the command below on your target machine:")}
              </p>
              <pre className="runner-cmd-pre">
                {`# macOS (Apple Silicon)\nchmod +x su-runner-darwin-arm64 && ./su-runner-darwin-arm64 -server ${serverOrigin} -token ${createdToken.token}\n\n# Linux (x64)\nchmod +x su-runner-linux-amd64 && ./su-runner-linux-amd64 -server ${serverOrigin} -token ${createdToken.token}\n\n# Windows (PowerShell)\n.\\su-runner-windows-amd64.exe -server ${serverOrigin} -token ${createdToken.token}`}
              </pre>
              <div className="modal-actions">
                <button
                  className="ghost"
                  onClick={() => void navigator.clipboard?.writeText(createdToken.token)}
                >
                  {t("Copy token")}
                </button>
                <button className="primary" onClick={() => setAddOpen(false)}>
                  {t("Done")}
                </button>
              </div>
            </div>
          ) : (
            <form className="bot-create-form" onSubmit={createRunner}>
              <label>
                {t("Machine name")}
                <input
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="My MacBook / Windows Dev / Linux Box"
                  required
                  autoFocus
                />
              </label>
              <label>
                {t("Tags (comma separated, optional)")}
                <input
                  value={newTags}
                  onChange={(e) => setNewTags(e.target.value)}
                  placeholder="mac, gpu, office"
                />
              </label>
              <div className="modal-actions">
                <button className="ghost" type="button" onClick={() => setAddOpen(false)}>
                  {t("Cancel")}
                </button>
                <button className="primary" type="submit">
                  {t("Create runner")}
                </button>
              </div>
            </form>
          )}
        </Modal>
      ) : null}

      {deployFor ? (
        <Modal title={`${t("Deploy project")} · ${deployFor.name}`} onClose={() => setDeployFor(null)}>
          <form className="bot-create-form" onSubmit={submitDeploy}>
            <label>
              {t("Git repository URL (cloned/pulled on client)")}
              <input
                value={deployForm.repo_url}
                onChange={(e) => setDeployForm({ ...deployForm, repo_url: e.target.value })}
                placeholder="https://github.com/user/repo.git"
              />
            </label>
            <label>
              {t("Branch (optional)")}
              <input
                value={deployForm.branch}
                onChange={(e) => setDeployForm({ ...deployForm, branch: e.target.value })}
                placeholder="main"
              />
            </label>
            <label>
              {t("Or existing client local path")}
              <input
                value={deployForm.local_path}
                onChange={(e) => setDeployForm({ ...deployForm, local_path: e.target.value })}
                placeholder="~/work/my-app"
              />
            </label>
            <label>
              {t("Port mapping (optional, for Dockerfile)")}
              <input
                value={deployForm.port_map}
                onChange={(e) => setDeployForm({ ...deployForm, port_map: e.target.value })}
                placeholder="127.0.0.1:8080:80"
              />
            </label>
            <label>
              {t("Health check URL on client (optional)")}
              <input
                value={deployForm.health_url}
                onChange={(e) => setDeployForm({ ...deployForm, health_url: e.target.value })}
                placeholder="http://127.0.0.1:8080/health"
              />
            </label>
            <div className="modal-actions">
              <button className="ghost" type="button" onClick={() => setDeployFor(null)}>
                {t("Cancel")}
              </button>
              <button className="primary" type="submit">
                {t("Start Docker deploy")}
              </button>
            </div>
          </form>
        </Modal>
      ) : null}
    </div>
  );
}
