import { useCallback, useEffect, useRef, useState } from "react";
import {
  getVoiceEngine,
  microphoneErrorMessage,
  startAudioCapture,
  type AudioCapture,
  type VoiceSession,
} from "./engine";
import { finalTranscript } from "./transcript";

export type VoicePhase = "idle" | "starting" | "listening";

interface ActiveRun {
  session: VoiceSession | null;
  capture: AudioCapture | null;
  cancelled: boolean;
  lastPartial: string;
  token: number;
}

/**
 * Dictation into the input: partial text while speaking, finalized text on stop. Audio and recognition stay local.
 * `start()` is called only after the model is cached (see VoiceModelProvider.ensureReady).
 */
export function useVoiceCapture(
  t: (text: string) => string,
  onPartial: (heard: string) => void,
  onError: (message: string) => void,
) {
  const [phase, setPhase] = useState<VoicePhase>("idle");
  const activeRef = useRef<ActiveRun | null>(null);
  const tokenRef = useRef(0);
  const callbacksRef = useRef({ t, onPartial, onError });
  useEffect(() => {
    callbacksRef.current = { t, onPartial, onError };
  });

  const finishWithoutWords = useCallback((active: ActiveRun) => {
    active.cancelled = true;
    if (activeRef.current === active) activeRef.current = null;
    active.capture?.stop();
    active.session?.free();
    setPhase("idle");
  }, []);

  const start = useCallback(async () => {
    if (activeRef.current) return;
    const active: ActiveRun = {
      session: null,
      capture: null,
      cancelled: false,
      lastPartial: "",
      token: ++tokenRef.current,
    };
    activeRef.current = active;
    setPhase("starting");
    try {
      const engine = await getVoiceEngine();
      if (active.cancelled || activeRef.current !== active) return;
      const session = engine.createSession();
      active.session = session;
      const capture = await startAudioCapture(
        (samples) => {
          if (active.cancelled || activeRef.current !== active) return;
          const text = session.accept(samples);
          if (text !== active.lastPartial) {
            active.lastPartial = text;
            callbacksRef.current.onPartial(text);
          }
        },
        (error) => {
          if (active.cancelled) return;
          const message = microphoneErrorMessage(error, callbacksRef.current.t);
          finishWithoutWords(active);
          callbacksRef.current.onError(message);
        },
      );
      if (active.cancelled || activeRef.current !== active) {
        capture.stop();
        session.free();
        return;
      }
      active.capture = capture;
      setPhase("listening");
    } catch (error) {
      if (active.cancelled || activeRef.current !== active) return;
      const raw = error instanceof Error ? error.message : "";
      const message =
        raw === "Voice input is not supported in this browser"
          ? callbacksRef.current.t(raw)
          : microphoneErrorMessage(error, callbacksRef.current.t);
      finishWithoutWords(active);
      callbacksRef.current.onError(message);
    }
  }, [finishWithoutWords]);

  const stop = useCallback(() => {
    const active = activeRef.current;
    if (!active) {
      setPhase("idle");
      return;
    }
    if (active.cancelled) return;
    activeRef.current = null;
    active.capture?.stop();
    setPhase("idle");
    if (!active.session) {
      active.cancelled = true;
      return;
    }
    try {
      const final = active.session.finish();
      const heard = finalTranscript(active.lastPartial, final);
      if (heard && heard !== active.lastPartial) callbacksRef.current.onPartial(heard);
    } catch {
      callbacksRef.current.onError(callbacksRef.current.t("Speech recognition failed"));
    }
  }, []);

  const cancel = useCallback(() => {
    const active = activeRef.current;
    if (!active) {
      setPhase("idle");
      return;
    }
    tokenRef.current++;
    finishWithoutWords(active);
  }, [finishWithoutWords]);

  useEffect(() => () => cancel(), [cancel]);

  return {
    phase,
    listening: phase === "listening",
    preparing: phase === "starting",
    start,
    stop,
    cancel,
  };
}
