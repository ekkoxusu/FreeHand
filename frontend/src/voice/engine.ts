/** sherpa-onnx WebAssembly streaming engine and microphone capture, all in the browser. */
import { readVoiceAssets } from "./model";
import { resampleLinear } from "./transcript";

interface VoiceResult {
  text?: string;
}

interface OnlineStream {
  acceptWaveform(sampleRate: number, samples: Float32Array): void;
  inputFinished?: () => void;
  free?: () => void;
}

interface OnlineRecognizer {
  createStream(): OnlineStream;
  isReady(stream: OnlineStream): boolean;
  decode(stream: OnlineStream): void;
  getResult(stream: OnlineStream): VoiceResult;
}

export interface VoiceSession {
  accept(samples: Float32Array): string;
  finish(): string;
  free(): void;
}

export interface VoiceEngine {
  createSession(): VoiceSession;
}

interface SherpaModule {
  FS_createDataFile?: (parent: string, name: string, data: Uint8Array, canRead: boolean, canWrite: boolean) => void;
  wasmBinary?: ArrayBuffer;
  locateFile?: (path: string) => string;
  print?: (...args: unknown[]) => void;
  printErr?: (...args: unknown[]) => void;
  onRuntimeInitialized?: () => void;
  onAbort?: (what: string) => void;
  [key: string]: unknown;
}

declare global {
  interface Window {
    Module?: SherpaModule;
    createOnlineRecognizer?: (module: SherpaModule) => OnlineRecognizer;
  }
}

export function voiceSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof WebAssembly === "object"
  );
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const found = document.querySelector<HTMLScriptElement>(`script[data-voice-script="${src}"]`);
    if (found) {
      if (found.dataset.loaded === "true") resolve();
      else {
        found.addEventListener("load", () => resolve(), { once: true });
        found.addEventListener("error", () => reject(new Error(`Could not load ${src}`)), { once: true });
      }
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.dataset.voiceScript = src;
    script.addEventListener(
      "load",
      () => {
        script.dataset.loaded = "true";
        resolve();
      },
      { once: true },
    );
    script.addEventListener("error", () => reject(new Error(`Could not load ${src}`)), { once: true });
    document.head.appendChild(script);
  });
}

let enginePromise: Promise<VoiceEngine> | null = null;

/** Build the recognizer once from the cached wasm + model files; a failed start can be retried. */
export function getVoiceEngine(): Promise<VoiceEngine> {
  if (!enginePromise) {
    enginePromise = createEngine().catch((error) => {
      enginePromise = null;
      throw error;
    });
  }
  return enginePromise;
}

export function resetVoiceEngineForTests(): void {
  enginePromise = null;
}

async function createEngine(): Promise<VoiceEngine> {
  if (!voiceSupported()) throw new Error("Voice input is not supported in this browser");
  const assets = await readVoiceAssets();
  const wasm = new Uint8Array(assets.wasm);

  // The helper creates the classes createOnlineRecognizer uses; the loader starts the wasm runtime from wasmBinary.
  await loadScript("/voice/sherpa-onnx-asr.js");
  let resolveRuntime!: (module: SherpaModule) => void;
  let rejectRuntime!: (error: Error) => void;
  const runtime = new Promise<SherpaModule>((resolve, reject) => {
    resolveRuntime = resolve;
    rejectRuntime = reject;
  });
  const module: SherpaModule = {
    wasmBinary: wasm.buffer,
    locateFile: (path: string) => `/voice/${path}`,
    print: () => {},
    printErr: (message?: unknown) => console.debug("[voice wasm]", message),
    onRuntimeInitialized: () => resolveRuntime(module),
    onAbort: (what: string) => rejectRuntime(new Error(`Voice model failed to start: ${what}`)),
  };
  window.Module = module;
  await loadScript("/voice/sherpa-onnx-wasm-main-asr.js");
  const ready = await runtime;

  const modelKeys: Array<[string, string]> = [
    ["encoder.onnx", "encoder"],
    ["decoder.onnx", "decoder"],
    ["joiner.onnx", "joiner"],
    ["tokens.txt", "tokens"],
  ];
  for (const [name, key] of modelKeys) {
    if (!ready.FS_createDataFile) throw new Error("The voice runtime has no file system.");
    ready.FS_createDataFile("/", name, new Uint8Array(assets[key]), true, true);
  }
  const create = window.createOnlineRecognizer;
  if (typeof create !== "function") throw new Error("The voice recognizer helper did not load.");
  const recognizer = create(ready);
  return {
    createSession(): VoiceSession {
      const stream = recognizer.createStream();
      let freed = false;
      return {
        accept(samples: Float32Array): string {
          if (freed || !samples.length) return "";
          stream.acceptWaveform(16000, samples);
          while (recognizer.isReady(stream)) recognizer.decode(stream);
          return recognizer.getResult(stream)?.text || "";
        },
        finish(): string {
          if (freed) return "";
          try {
            stream.inputFinished?.();
            while (recognizer.isReady(stream)) recognizer.decode(stream);
            return recognizer.getResult(stream)?.text || "";
          } finally {
            stream.free?.();
            freed = true;
          }
        },
        free(): void {
          if (freed) return;
          stream.free?.();
          freed = true;
        },
      };
    },
  };
}

export function microphoneErrorMessage(error: unknown, t: (text: string) => string): string {
  const name = (error as { name?: string } | null)?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return t("Microphone access was denied");
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return t("No microphone was found");
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return t("Microphone is in use by another app");
  }
  return t("Speech recognition failed");
}

export interface AudioCapture {
  stop(): void;
}

/** Capture mono microphone audio and hand 16 kHz float samples to `onSamples` until stop/error. */
export async function startAudioCapture(
  onSamples: (samples: Float32Array) => void,
  onError: (error: unknown) => void,
): Promise<AudioCapture> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (error) {
    throw error;
  }
  const AudioCtor =
    window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) throw new Error("AudioContext unavailable");
  const audioContext = new AudioCtor();
  if (audioContext.state === "suspended") await audioContext.resume().catch(() => {});
  const inputRate = audioContext.sampleRate || 16000;
  const source = audioContext.createMediaStreamSource(stream);
  const processor = audioContext.createScriptProcessor(4096, 1, 1);
  let stopped = false;
  processor.onaudioprocess = (event: AudioProcessingEvent) => {
    if (stopped) return;
    try {
      const channel = event.inputBuffer.getChannelData(0);
      const copied = new Float32Array(channel);
      const resampled = resampleLinear(copied, inputRate, 16000);
      if (resampled.length) onSamples(resampled);
    } catch (error) {
      onError(error);
    }
  };
  source.connect(processor);
  // ScriptProcessor only fires while connected to the destination; keep it silent.
  processor.connect(audioContext.destination);
  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      try {
        processor.disconnect();
      } catch {
        // already disconnected
      }
      try {
        source.disconnect();
      } catch {
        // already disconnected
      }
      for (const track of stream.getTracks()) track.stop();
      void audioContext.close().catch(() => {});
    },
  };
}
