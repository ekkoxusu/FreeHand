/** Downloading, caching and reading the local speech model assets (Cache Storage, never uploaded). */

export interface VoiceAsset {
  key: string;
  url: string;
  bytes: number;
  type: string;
}

/** Runtime wasm plus the zh streaming zipformer int8 model; about 37 MB altogether. */
export const VOICE_ASSETS: VoiceAsset[] = [
  {
    key: "wasm",
    url: "/voice/sherpa-onnx-wasm-main-asr.wasm",
    bytes: 11_840_286,
    type: "application/wasm",
  },
  {
    key: "encoder",
    url: "/voice/encoder.onnx",
    bytes: 21_621_684,
    type: "application/octet-stream",
  },
  {
    key: "decoder",
    url: "/voice/decoder.onnx",
    bytes: 1_888_682,
    type: "application/octet-stream",
  },
  {
    key: "joiner",
    url: "/voice/joiner.onnx",
    bytes: 1_795_562,
    type: "application/octet-stream",
  },
  {
    key: "tokens",
    url: "/voice/tokens.txt",
    bytes: 48_697,
    type: "text/plain; charset=utf-8",
  },
];

export const VOICE_TOTAL_BYTES = VOICE_ASSETS.reduce((sum, asset) => sum + asset.bytes, 0);
export const VOICE_CACHE_NAME = "su-voice-v1";
export const VOICE_CACHE_KEY = "/voice/__complete__.json";

export interface VoiceDownloadProgress {
  loaded: number;
  total: number;
  percent: number;
}

export interface CacheLike {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
  keys(): Promise<readonly Request[]>;
  delete(key: string): Promise<boolean>;
}

export interface VoiceDeps {
  fetchFn: typeof fetch;
  openCache: () => Promise<CacheLike>;
}

function resolveDeps(deps?: Partial<VoiceDeps>): VoiceDeps | null {
  const openCache =
    deps?.openCache ||
    (typeof caches !== "undefined"
      ? () => caches.open(VOICE_CACHE_NAME) as unknown as Promise<CacheLike>
      : null);
  if (!openCache) return null;
  return { fetchFn: deps?.fetchFn || fetch.bind(globalThis), openCache };
}

function abortError(): Error {
  const error = new Error("The download was cancelled.");
  error.name = "AbortError";
  return error;
}

/** True when every asset and the completion marker are in Cache Storage. */
export async function isVoiceModelCached(deps?: Partial<VoiceDeps>): Promise<boolean> {
  const resolved = resolveDeps(deps);
  if (!resolved) return false;
  try {
    const cache = await resolved.openCache();
    return Boolean(await cache.match(VOICE_CACHE_KEY));
  } catch {
    return false;
  }
}

export async function clearVoiceModel(): Promise<void> {
  if (typeof caches === "undefined") return;
  await caches.delete(VOICE_CACHE_NAME);
}

async function readProgress(
  asset: VoiceAsset,
  response: Response,
  loadedBefore: number,
  total: number,
  onProgress: (progress: VoiceDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal?.aborted) throw abortError();
  let loaded = loadedBefore;
  let bytes: Uint8Array;
  const reader = response.body?.getReader();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw abortError();
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length) {
        chunks.push(value);
        size += value.length;
        loaded += value.length;
        onProgress({ loaded, total, percent: Math.min(99, Math.round((loaded / total) * 100)) });
      }
    }
    bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  } else {
    const buffer = await response.arrayBuffer();
    bytes = new Uint8Array(buffer);
    loaded += bytes.length;
    onProgress({ loaded, total, percent: Math.min(99, Math.round((loaded / total) * 100)) });
  }
  if (!bytes.length) throw new Error(`The voice asset ${asset.key} was empty.`);
  return bytes;
}

/** Fetch every asset into Cache Storage, reporting aggregate progress; failures leave no half cache behind. */
export async function downloadVoiceModel(
  onProgress: (progress: VoiceDownloadProgress) => void,
  signal?: AbortSignal,
  deps?: Partial<VoiceDeps>,
): Promise<void> {
  const resolved = resolveDeps(deps);
  if (!resolved) throw new Error("Browser storage is unavailable.");
  const cache = await resolved.openCache();
  const total = VOICE_TOTAL_BYTES;
  let loaded = 0;
  onProgress({ loaded: 0, total, percent: 0 });
  try {
    for (const asset of VOICE_ASSETS) {
      if (signal?.aborted) throw abortError();
      const response = await resolved.fetchFn(asset.url, { signal, cache: "no-store" });
      if (!response.ok) throw new Error(`The voice model download failed (${response.status}).`);
      const bytes = await readProgress(asset, response, loaded, total, onProgress, signal);
      loaded += bytes.length;
      await cache.put(
        asset.url,
        new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, {
          headers: { "Content-Type": asset.type, "Content-Length": String(bytes.length) },
        }),
      );
    }
    await cache.put(
      VOICE_CACHE_KEY,
      new Response(JSON.stringify({ version: 1, files: VOICE_ASSETS.map((asset) => asset.url) }), {
        headers: { "Content-Type": "application/json" },
      }),
    );
    onProgress({ loaded: total, total, percent: 100 });
  } catch (error) {
    try {
      await cache.delete(VOICE_CACHE_KEY);
      for (const asset of VOICE_ASSETS) await cache.delete(asset.url).catch(() => false);
    } catch {
      // cache cleanup is best effort; the completion marker is gone so the next run downloads again
    }
    throw error;
  }
}

/** Read the cached model bytes; throws if the model is missing so callers can show the download dialog. */
export async function readVoiceAssets(deps?: Partial<VoiceDeps>): Promise<Record<string, ArrayBuffer>> {
  const resolved = resolveDeps(deps);
  if (!resolved) throw new Error("Browser storage is unavailable.");
  const cache = await resolved.openCache();
  if (!(await cache.match(VOICE_CACHE_KEY))) throw new Error("The voice model has not been downloaded yet.");
  const out: Record<string, ArrayBuffer> = {};
  for (const asset of VOICE_ASSETS) {
    const response = await cache.match(asset.url);
    if (!response) throw new Error("The cached voice model is incomplete; download it again.");
    out[asset.key] = await response.arrayBuffer();
  }
  return out;
}
