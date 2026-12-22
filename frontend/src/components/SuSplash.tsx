import { useEffect, useId, useRef, useState } from "react";
import { SU_CENTERLINE_PATH, SU_PRESSURE_ACCENTS, SU_VIEWBOX } from "./SuLogo";

const SPLASH_KEY = "freehand.splashed";

const T_DRAW_START = 150;
const T_DRAW_END = 1450;
const T_FLY_START = 1850;
const T_FLY_END = 2650;
const T_SAFETY_TIMEOUT = 6000;

const seg = (t: number, a: number, b: number) => Math.min(1, Math.max(0, (t - a) / (b - a)));
const io3 = (k: number) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);
const out3 = (k: number) => 1 - Math.pow(1 - k, 3);
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;

function shouldPlayInitial(): boolean {
  if (typeof window === "undefined") return false;
  if (navigator.webdriver) return false;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return false;
  try {
    if (sessionStorage.getItem(SPLASH_KEY)) return false;
    sessionStorage.setItem(SPLASH_KEY, "1");
  } catch {
    // storage blocked: still play once
  }
  return true;
}

export interface SuSplashProps {
  /** Increment to replay the intro animation on demand (0 = automatic initial check). */
  runId?: number;
  onDone?: () => void;
}

export function SuSplash({ runId = 0, onDone }: SuSplashProps) {
  const [visible, setVisible] = useState<boolean>(() => (runId > 0 ? true : shouldPlayInitial()));
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const maskPathRef = useRef<SVGPathElement | null>(null);
  const tipRef = useRef<SVGCircleElement | null>(null);
  const tipHaloRef = useRef<SVGCircleElement | null>(null);
  const uid = useId();

  useEffect(() => {
    if (runId > 0) {
      if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
      setVisible(true);
    }
  }, [runId]);

  useEffect(() => {
    if (!visible) return;
    const overlay = overlayRef.current;
    const svg = svgRef.current;
    const maskPath = maskPathRef.current;
    if (!overlay || !svg || !maskPath) return;

    let done = false;
    let rafId = 0;
    const finish = () => {
      if (done) return;
      done = true;
      cancelAnimationFrame(rafId);
      setVisible(false);
      onDone?.();
    };

    const safetyTimer = window.setTimeout(finish, T_SAFETY_TIMEOUT);
    const totalLen = maskPath.getTotalLength() || 460;
    maskPath.style.strokeDasharray = `${totalLen} ${totalLen}`;
    maskPath.style.strokeDashoffset = `${totalLen}`;

    let flight: { from: DOMRect; to: DOMRect | null } | null = null;
    const measureFlight = () => {
      const from = svg.getBoundingClientRect();
      const anchor = document.querySelector<HTMLElement>('[data-su-brand-anchor="sidebar"]');
      if (!anchor) return { from, to: null };
      const targetSvg = anchor.querySelector<SVGSVGElement>("svg") || anchor;
      const to = targetSvg.getBoundingClientRect();
      const inView =
        to.width > 0 &&
        to.height > 0 &&
        to.right > 0 &&
        to.left < window.innerWidth &&
        to.bottom > 0 &&
        to.top < window.innerHeight;
      return { from, to: inView ? to : null };
    };

    let start = performance.now();
    const skip = () => {
      const elapsed = performance.now() - start;
      if (elapsed < T_FLY_START) {
        start = performance.now() - T_FLY_START;
      }
    };

    overlay.addEventListener("pointerdown", skip);
    window.addEventListener("keydown", skip, { once: true });

    const frame = (now: number) => {
      if (done) return;
      const t = now - start;

      // Phase 1 & 2: draw stroke + amber pen-tip glow
      const drawK = io3(seg(t, T_DRAW_START, T_DRAW_END));
      const drawnLen = totalLen * drawK;
      maskPath.style.strokeDashoffset = `${(totalLen - drawnLen).toFixed(2)}`;

      if (tipRef.current && tipHaloRef.current) {
        if (t >= T_DRAW_START && t <= T_DRAW_END + 220) {
          const pt = maskPath.getPointAtLength(Math.min(totalLen, drawnLen));
          const fadeOut = 1 - seg(t, T_DRAW_END - 80, T_DRAW_END + 220);
          const fadeIn = seg(t, T_DRAW_START, T_DRAW_START + 90);
          const alpha = Math.min(fadeIn, fadeOut);
          tipRef.current.setAttribute("cx", pt.x.toFixed(1));
          tipRef.current.setAttribute("cy", pt.y.toFixed(1));
          tipRef.current.setAttribute("opacity", (alpha * 0.95).toFixed(3));
          tipHaloRef.current.setAttribute("cx", pt.x.toFixed(1));
          tipHaloRef.current.setAttribute("cy", pt.y.toFixed(1));
          tipHaloRef.current.setAttribute("opacity", (alpha * 0.35).toFixed(3));
        } else {
          tipRef.current.setAttribute("opacity", "0");
          tipHaloRef.current.setAttribute("opacity", "0");
        }
      }

      // Phase 4: fly to sidebar anchor & fade veil
      if (t >= T_FLY_START) {
        if (!flight) {
          flight = measureFlight();
          overlay.style.pointerEvents = "none";
        }
        const k = io3(seg(t, T_FLY_START, T_FLY_END));
        const { from, to } = flight;
        if (to) {
          const scale = lerp(1, to.width / from.width, k);
          const fromCx = from.left + from.width / 2;
          const fromCy = from.top + from.height / 2;
          const toCx = to.left + to.width / 2;
          const toCy = to.top + to.height / 2;
          const dx = lerp(0, toCx - fromCx, k);
          const dy = lerp(0, toCy - fromCy, k);
          svg.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(${scale.toFixed(5)})`;
        } else {
          svg.style.opacity = (1 - k).toFixed(3);
          svg.style.transform = `scale(${lerp(1, 0.94, k).toFixed(4)})`;
        }
        const veilAlpha = 1 - out3(seg(t, T_FLY_START + 40, T_FLY_END));
        overlay.style.backgroundColor = `rgba(250, 250, 250, ${veilAlpha.toFixed(3)})`;
        if (t >= T_FLY_END) {
          finish();
          return;
        }
      }

      rafId = requestAnimationFrame(frame);
    };

    rafId = requestAnimationFrame(frame);

    return () => {
      done = true;
      cancelAnimationFrame(rafId);
      window.clearTimeout(safetyTimer);
      overlay.removeEventListener("pointerdown", skip);
      window.removeEventListener("keydown", skip);
    };
  }, [visible, runId, onDone]);

  if (!visible) return null;

  const gradId = `su-splash-ink-${uid}`;
  const maskId = `su-splash-mask-${uid}`;
  const glowId = `su-splash-glow-${uid}`;

  return (
    <div ref={overlayRef} className="su-splash" aria-hidden="true">
      <svg
        ref={svgRef}
        className="su-splash-svg"
        viewBox={SU_VIEWBOX}
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <linearGradient id={gradId} x1="20" y1="18" x2="168" y2="82" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#141416" />
            <stop offset="68%" stopColor="#262422" />
            <stop offset="100%" stopColor="#c97b36" />
          </linearGradient>
          <radialGradient id={glowId} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="#e5a95c" stopOpacity="1" />
            <stop offset="100%" stopColor="#d97757" stopOpacity="0" />
          </radialGradient>
          <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="180" height="100">
            <path
              ref={maskPathRef}
              d={SU_CENTERLINE_PATH}
              stroke="#ffffff"
              strokeWidth="18"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </mask>
        </defs>
        <g mask={`url(#${maskId})`}>
          <path
            d={SU_CENTERLINE_PATH}
            stroke={`url(#${gradId})`}
            strokeWidth="6.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {SU_PRESSURE_ACCENTS.map((d, i) => (
            <path
              key={i}
              d={d}
              stroke={`url(#${gradId})`}
              strokeWidth="8.6"
              strokeLinecap="round"
              strokeLinejoin="round"
              opacity="0.92"
            />
          ))}
        </g>
        <circle ref={tipHaloRef} cx="76" cy="26" r="11" fill={`url(#${glowId})`} opacity="0" />
        <circle ref={tipRef} cx="76" cy="26" r="2.8" fill="#c97b36" opacity="0" />
      </svg>
    </div>
  );
}
