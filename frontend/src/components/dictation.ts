import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n, type Lang } from "../i18n";

/** The part of the Web Speech API that is used; it is not in TypeScript's DOM library. */
interface Recognizer {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

/** The browser's own speech recognizer, or null where it has none (Firefox, most headless builds). */
export function speechRecognizer(): (new () => Recognizer) | null {
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
  return typeof ctor === "function" ? (ctor as new () => Recognizer) : null;
}

/** Why recognition stopped, in the person's words; nothing said and a run ended on purpose are not worth telling. */
export function dictationError(error: string | undefined, t: (text: string) => string): string {
  switch (error) {
    case "not-allowed":
    case "service-not-allowed":
      return t("Microphone access was denied");
    case "network":
      return t("Speech recognition needs a network connection");
    case "audio-capture":
      return t("No microphone was found");
    default:
      return t("Speech recognition failed");
  }
}

/** Errors that are not worth a message: nothing was said, or listening was ended on purpose. */
const QUIET_ERRORS = new Set([undefined, "no-speech", "aborted"]);

/**
 * Dictation into the input, only where the browser offers it. `onText` gets everything heard in the current run each
 * time it grows, so the caller appends it to the draft as it stood when listening began.
 */
export function useDictation(
  lang: Lang,
  t: (text: string) => string,
  onText: (heard: string) => void,
  onError: (message: string) => void,
) {
  const [listening, setListening] = useState(false);
  const recRef = useRef<Recognizer | null>(null);
  // a run cancelled by hand: a result that still arrives is not wanted
  const droppedRef = useRef(false);
  const latest = useRef({ lang, t, onText, onError });
  useEffect(() => {
    latest.current = { lang, t, onText, onError };
  });

  const toggle = useCallback(() => {
    const active = recRef.current;
    if (active) {
      active.stop();                    // onend below clears the state once the last result is in
      return;
    }
    const ctor = speechRecognizer();
    if (!ctor) return;
    const rec = new ctor();
    droppedRef.current = false;
    rec.lang = latest.current.lang === "zh" ? "zh-CN" : "en-US";
    rec.interimResults = true;
    rec.continuous = true;
    rec.onresult = (ev) => {
      if (droppedRef.current) return;
      let heard = "";
      for (let i = 0; i < ev.results.length; i++) heard += ev.results[i][0].transcript;
      latest.current.onText(heard);
    };
    rec.onerror = (ev) => {
      if (!QUIET_ERRORS.has(ev.error)) latest.current.onError(dictationError(ev.error, latest.current.t));
    };
    rec.onend = () => {
      recRef.current = null;
      setListening(false);
    };
    recRef.current = rec;
    setListening(true);
    try {
      rec.start();
    } catch {
      recRef.current = null;
      setListening(false);
    }
  }, []);

  /** End a run at once and keep what was heard so far out, e.g. because its text was just sent. */
  const cancel = useCallback(() => {
    const rec = recRef.current;
    if (!rec) return;
    droppedRef.current = true;
    rec.onend = null;
    rec.abort();
    recRef.current = null;
    setListening(false);
  }, []);

  useEffect(
    () => () => {
      const rec = recRef.current;
      if (rec) {
        rec.onend = null;
        rec.abort();
        recRef.current = null;
      }
    },
    [],
  );
  return { supported: Boolean(speechRecognizer()), listening, toggle, cancel };
}
