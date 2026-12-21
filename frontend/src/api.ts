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

export async function apiGet<T = any>(path: string): Promise<T> {
  const res = await fetch(path, { headers: authHeaders() });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiClientError(res.status, data);
  return data as T;
}

export async function apiPost<T = any>(path: string, body: any = {}): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiClientError(res.status, data);
  return data as T;
}

export async function apiBlob(path: string): Promise<Blob> {
  const res = await fetch(path, { headers: authHeaders() });
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  return res.blob();
}

export function assetUrl(sessionId: string, picture: string, ticket: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}/images/${encodeURIComponent(picture)}?ticket=${encodeURIComponent(ticket)}`;
}

export function errorText(e: unknown): string {
  if (e instanceof ApiClientError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
