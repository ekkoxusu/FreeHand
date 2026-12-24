import assert from "node:assert/strict";
import test from "node:test";
import {
  composeDictation,
  finalTranscript,
  formatBytes,
  formatModelSize,
  resampleLinear,
} from "../src/voice/transcript.ts";
import {
  downloadVoiceModel,
  isVoiceModelCached,
  readVoiceAssets,
  VOICE_ASSETS,
  VOICE_CACHE_KEY,
  VOICE_TOTAL_BYTES,
} from "../src/voice/model.ts";

test("dictation appends Chinese without spaces and English with one", () => {
  assert.equal(composeDictation("", "你好"), "你好");
  assert.equal(composeDictation("", "你好，我要开始输入了"), "你好，我要开始输入了");
  assert.equal(composeDictation("Fix ", "the login"), "Fix the login");
  assert.equal(composeDictation("Fix", "the login"), "Fix the login");
  assert.equal(composeDictation("请帮我", "打开文件"), "请帮我打开文件");
  assert.equal(composeDictation("hello", "世界"), "hello世界");
  assert.equal(composeDictation(" prefix ", "next"), " prefix next");
});

test("streaming partials update the same draft and final text wins when present", () => {
  const base = "Fix";
  assert.equal(composeDictation(base, "你好"), "Fix你好");
  assert.equal(composeDictation(base, "你好，我要开始输入了"), "Fix你好，我要开始输入了");
  assert.equal(finalTranscript("partial words", "final words"), "final words");
  assert.equal(finalTranscript("partial words", ""), "partial words");
  assert.equal(finalTranscript("partial words", "   "), "partial words");
});

test("linear resampling moves 48k microphone audio to 16k", () => {
  const input = new Float32Array([0, 0.5, 1, 0.5, 0, -0.5, -1, -0.5, 0]);
  const out = resampleLinear(input, 48000, 16000);
  assert.equal(out.length, 3);
  assert.deepEqual(Array.from(out), [0, 0.5, -1]);
  assert.equal(resampleLinear(new Float32Array(0), 48000).length, 0);
  assert.equal(resampleLinear(input, 16000, 16000), input);
});

test("model size label comes from the manifest total", () => {
  assert.equal(VOICE_ASSETS.length, 5);
  assert.equal(VOICE_TOTAL_BYTES, 37_194_911);
  assert.equal(formatModelSize(VOICE_TOTAL_BYTES), "38 MB");
  assert.equal(formatBytes(1500), "1.5 KB");
  assert.equal(formatBytes(37_194_911), "37.2 MB");
});

function bytesChunks(size, chunk = 4) {
  const encoder = new TextEncoder();
  const chunks = [];
  for (let i = 0; i < size; i += chunk) chunks.push(encoder.encode("x".repeat(Math.min(chunk, size - i))));
  return chunks;
}

function fakeCache() {
  const store = new Map();
  return {
    store,
    async match(key) {
      return store.get(key);
    },
    async put(key, response) {
      store.set(key, response);
    },
    async delete(key) {
      return store.delete(key);
    },
    async keys() {
      return [...store.keys()].map((key) => new Request(key));
    },
  };
}

test("download reports progress and stores every asset plus the completion marker", async () => {
  const cache = fakeCache();
  const fetched = [];
  const progress = [];
  const fetchFn = async (url) => {
    fetched.push(url);
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of bytesChunks(8)) controller.enqueue(chunk);
        controller.close();
      },
    });
    return new Response(body, { status: 200 });
  };
  await downloadVoiceModel((p) => progress.push(p), undefined, {
    fetchFn,
    openCache: async () => cache,
  });
  assert.deepEqual(
    fetched,
    VOICE_ASSETS.map((asset) => asset.url),
  );
  assert.equal(cache.store.size, VOICE_ASSETS.length + 1);
  assert.ok(cache.store.has(VOICE_CACHE_KEY));
  assert.equal(progress[0].loaded, 0);
  assert.equal(progress[0].percent, 0);
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i].loaded >= progress[i - 1].loaded);
  assert.equal(progress.at(-1).percent, 100);
  assert.equal(progress.at(-1).loaded, VOICE_TOTAL_BYTES);
});

test("a cancelled download keeps nothing cached and marks the model uncached", async () => {
  const cache = fakeCache();
  const controller = new AbortController();
  const fetchFn = async (url) => {
    if (url.endsWith(".wasm")) {
      controller.abort();
      const error = new Error("aborted");
      error.name = "AbortError";
      throw error;
    }
    return new Response("data", { status: 200 });
  };
  await assert.rejects(
    downloadVoiceModel(() => {}, controller.signal, { fetchFn, openCache: async () => cache }),
    (error) => error.name === "AbortError",
  );
  assert.equal(cache.store.size, 0);
  assert.equal(await isVoiceModelCached({ openCache: async () => cache }), false);
});

test("failed download clears the partial cache and cached model reads back by key", async () => {
  const cache = fakeCache();
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    if (calls === 2) return new Response("missing", { status: 404 });
    return new Response("abc", { status: 200 });
  };
  await assert.rejects(downloadVoiceModel(() => {}, undefined, { fetchFn, openCache: async () => cache }));
  assert.equal(cache.store.size, 0);

  for (const asset of VOICE_ASSETS) {
    await cache.put(asset.url, new Response(new TextEncoder().encode(asset.key)));
  }
  await cache.put(VOICE_CACHE_KEY, new Response("{}"));
  assert.equal(await isVoiceModelCached({ openCache: async () => cache }), true);
  const assets = await readVoiceAssets({ openCache: async () => cache });
  assert.deepEqual(Object.keys(assets).sort(), ["decoder", "encoder", "joiner", "tokens", "wasm"]);
  assert.equal(new TextDecoder().decode(assets.encoder), "encoder");
});
