/** Pure text, audio and size helpers shared by the dictation UI and its tests. */

const CJK = /[\u3000-\u9fff\uf900-\ufaff]/;
const CJK_END = /[\u3000-\u9fff\uf900-\ufaff]$/;
const CJK_START = /^[\u3000-\u9fff\uf900-\ufaff]/;

/** Put what was heard after the text the session began with, without splitting Chinese words with a space. */
export function composeDictation(base: string, heard: string): string {
  if (!heard) return base;
  if (!base) return heard;
  if (/\s$/.test(base) || /^\s/.test(heard)) return base + heard;
  if (CJK_END.test(base) || CJK_START.test(heard)) return base + heard;
  return `${base} ${heard}`;
}

/** The finished utterance after `stop()`: the recognizer's final text, or the last partial when final is empty. */
export function finalTranscript(partial: string, final: string): string {
  return final.trim() ? final : partial;
}

/** Linear interpolation resampling to 16 kHz for the streaming recognizer. */
export function resampleLinear(samples: Float32Array, fromRate: number, toRate = 16000): Float32Array {
  if (!samples.length) return new Float32Array(0);
  if (!fromRate || fromRate === toRate) return samples;
  const ratio = fromRate / toRate;
  const length = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const pos = i * ratio;
    const left = Math.floor(pos);
    const right = Math.min(samples.length - 1, left + 1);
    const frac = pos - left;
    out[i] = (samples[left] || 0) * (1 - frac) + (samples[right] || 0) * frac;
  }
  return out;
}

/** A human readable model size, rounded up so the promise is never smaller than the download. */
export function formatModelSize(bytes: number): string {
  const mb = Math.ceil(bytes / 1_000_000);
  return `${mb} MB`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
