const TOKEN_KEY = "freehand.token";

export function bootstrapToken(): string {
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("token");
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl);
    url.searchParams.delete("token");
    window.history.replaceState({}, "", url.pathname + (url.search ? url.search : "") + url.hash);
  }
  return localStorage.getItem(TOKEN_KEY) || "";
}

export function token(): string {
  return localStorage.getItem(TOKEN_KEY) || "";
}

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const t = token();
  return { ...(t ? { Authorization: `Bearer ${t}` } : {}), ...extra };
}

export class ApiClientError extends Error {
  status: number;
  body: any;
  constructor(status: number, body: any) {
    super(body?.error || body?.detail || `Request failed (${status})`);
    this.status = status;
    this.body = body;
  }
}

async function parse(res: Response): Promise<any> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiClientError(res.status, data);
  return data;
}

export async function apiGet<T = any>(path: string): Promise<T> {
  const res = await fetch(path, { headers: authHeaders() });
  return parse(res) as Promise<T>;
}

export async function apiPost<T = any>(path: string, body: any = {}): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  return parse(res) as Promise<T>;
}

export async function apiPatch<T = any>(path: string, body: any = {}): Promise<T> {
  const res = await fetch(path, {
    method: "PATCH",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  return parse(res) as Promise<T>;
}

export async function apiBlob(path: string): Promise<Blob> {
  const res = await fetch(path, { headers: authHeaders() });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiClientError(res.status, data);
  }
  return res.blob();
}

export function assetUrl(sessionId: string, picture: string, ticket: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(picture)}?ticket=${encodeURIComponent(ticket)}`;
}

export function ticketUrl(path: string, ticket: string): string {
  return `${path}${path.includes("?") ? "&" : "?"}ticket=${encodeURIComponent(ticket)}`;
}

export function errorText(e: unknown): string {
  if (e instanceof ApiClientError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    throw new Error("Could not reach the clipboard");
  }
}

export function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not read file"));
    reader.readAsDataURL(blob);
  });
}

export async function readBlobAsBase64(blob: Blob): Promise<string> {
  const dataUrl = await readBlobAsDataUrl(blob);
  return dataUrl.split(",", 2)[1] || "";
}

export function readFileAsText(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("Could not read file"));
    reader.readAsText(blob);
  });
}

export async function downloadSessionExport(sessionId: string, format: "html" | "md"): Promise<void> {
  const blob = await apiBlob(`/api/sessions/${encodeURIComponent(sessionId)}/export?format=${format}`);
  saveBlob(blob, `su-${sessionId}.${format}`);
}
