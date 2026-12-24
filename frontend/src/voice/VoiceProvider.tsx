import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../i18n";
import { Modal } from "../components/Modal";
import {
  downloadVoiceModel,
  isVoiceModelCached,
  VOICE_TOTAL_BYTES,
  type VoiceDownloadProgress,
} from "./model";
import { formatBytes, formatModelSize } from "./transcript";

interface VoiceModelValue {
  /** null while the first cache check runs, then whether the model is cached locally. */
  ready: boolean | null;
  /** Resolve true once the model is cached; shows the first-use download dialog and waits for the choice. */
  ensureReady: () => Promise<boolean>;
}

const VoiceModelContext = createContext<VoiceModelValue>({
  ready: null,
  ensureReady: async () => false,
});

export function useVoiceModel(): VoiceModelValue {
  return useContext(VoiceModelContext);
}

type DialogPhase = "confirm" | "downloading" | "error";

export function VoiceModelProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const [ready, setReady] = useState<boolean | null>(null);
  const readyRef = useRef(false);
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  const [phase, setPhase] = useState<DialogPhase>("confirm");
  const [progress, setProgress] = useState<VoiceDownloadProgress>({
    loaded: 0,
    total: VOICE_TOTAL_BYTES,
    percent: 0,
  });
  const [error, setError] = useState("");
  const waitersRef = useRef<Array<(ok: boolean) => void>>([]);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let alive = true;
    void isVoiceModelCached().then((cached) => {
      if (!alive) return;
      readyRef.current = cached;
      setReady(cached);
    });
    return () => {
      alive = false;
    };
  }, []);

  const settle = useCallback((ok: boolean) => {
    const waiters = waitersRef.current;
    waitersRef.current = [];
    for (const resolve of waiters) resolve(ok);
  }, []);

  const ensureReady = useCallback(async (): Promise<boolean> => {
    if (readyRef.current) return true;
    if (await isVoiceModelCached()) {
      readyRef.current = true;
      setReady(true);
      return true;
    }
    return new Promise<boolean>((resolve) => {
      waitersRef.current.push(resolve);
      if (!openRef.current) {
        openRef.current = true;
        setError("");
        setPhase("confirm");
        setProgress({ loaded: 0, total: VOICE_TOTAL_BYTES, percent: 0 });
        setOpen(true);
      }
    });
  }, []);

  const startDownload = useCallback(async () => {
    if (abortRef.current) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setPhase("downloading");
    setError("");
    setProgress({ loaded: 0, total: VOICE_TOTAL_BYTES, percent: 0 });
    try {
      await downloadVoiceModel((next) => setProgress(next), controller.signal);
      if (controller.signal.aborted) return;
      abortRef.current = null;
      readyRef.current = true;
      setReady(true);
      openRef.current = false;
      setOpen(false);
      setPhase("confirm");
      settle(true);
    } catch (err) {
      abortRef.current = null;
      if ((err as { name?: string } | null)?.name === "AbortError") return;
      setPhase("error");
      setError(t("Voice model download failed"));
    }
  }, [settle, t]);

  const cancel = useCallback(() => {
    const controller = abortRef.current;
    abortRef.current = null;
    controller?.abort();
    openRef.current = false;
    setOpen(false);
    setPhase("confirm");
    setError("");
    if (!readyRef.current) settle(false);
  }, [settle]);

  const value: VoiceModelValue = { ready, ensureReady };

  return (
    <VoiceModelContext.Provider value={value}>
      {children}
      {open ? (
        <Modal title={t("Download voice model")} onClose={cancel} className="voice-download-modal">
          {phase === "downloading" ? (
            <>
              <p className="voice-download-lead">{t("Downloading the voice model…")}</p>
              <div
                className="voice-progress"
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress.percent}
              >
                <span style={{ width: `${progress.percent}%` }} />
              </div>
              <div className="voice-progress-text" data-voice-progress={progress.percent}>
                {progress.percent}% · {formatBytes(progress.loaded)} / {formatBytes(progress.total)}
              </div>
              <div className="modal-actions">
                <button type="button" className="ghost" onClick={cancel} data-voice-action="cancel">
                  {t("Cancel")}
                </button>
              </div>
            </>
          ) : phase === "error" ? (
            <>
              <p className="error-text" role="alert">
                {error || t("Voice model download failed")}
              </p>
              <p className="muted small">
                {t("Check the connection and try again. Nothing was kept from the incomplete download.")}
              </p>
              <div className="modal-actions">
                <button type="button" className="ghost" onClick={cancel} data-voice-action="cancel">
                  {t("Cancel")}
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() => void startDownload()}
                  data-voice-action="download"
                >
                  {t("Retry")}
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="voice-download-lead">
                {t(
                  "Voice input runs locally in this browser. The first use downloads the speech model "
                  + "(about {size}). It is saved in this browser, and your audio never leaves this device.",
                  { size: formatModelSize(VOICE_TOTAL_BYTES) },
                )}
              </p>
              <ul className="voice-download-points">
                <li>{t("Speech recognition runs entirely on this device.")}</li>
                <li>{t("Downloaded once and reused after refreshes.")}</li>
                <li>{t("You can close or cancel now; nothing is downloaded until you confirm.")}</li>
              </ul>
              <div className="modal-actions">
                <button type="button" className="ghost" onClick={cancel} data-voice-action="cancel">
                  {t("Cancel")}
                </button>
                <button
                  type="button"
                  className="primary"
                  onClick={() => void startDownload()}
                  data-voice-action="download"
                >
                  {t("Download")}
                </button>
              </div>
            </>
          )}
        </Modal>
      ) : null}
    </VoiceModelContext.Provider>
  );
}
