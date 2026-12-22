import { useId } from "react";

export const SU_VIEWBOX = "0 0 180 100";

/**
 * Single continuous cursive stroke: starts at top-right of 'S', flows through
 * the upper arc, diagonal spine, lower bowl, loops up without lifting into 'u',
 * descends left stem, rounds the bottom bowl, climbs to right stem, descends
 * and flicks out to the right.
 */
export const SU_CENTERLINE_PATH =
  "M 76 26 " +
  "C 66 15, 42 14, 34 28 " +
  "C 27 40, 40 48, 56 52 " +
  "C 72 56, 80 66, 70 78 " +
  "C 58 91, 31 88, 24 76 " +
  "C 19 67, 32 61, 47 64 " +
  "C 66 68, 86 58, 96 42 " +
  "C 93 58, 90 74, 98 81 " +
  "C 106 88, 121 79, 130 61 " +
  "C 134 53, 136 45, 138 40 " +
  "C 135 56, 133 73, 141 80 " +
  "C 148 86, 159 78, 166 66";

/**
 * Accent pressure segments overlaid along the same trajectory to give natural
 * fountain-pen weight variation (heavier on downstrokes, lighter on hairlines).
 */
export const SU_PRESSURE_ACCENTS = [
  // 'S' main spine downstroke
  "M 34 28 C 28 39, 41 48, 56 52 C 69 55, 77 63, 72 75",
  // 'u' left downstroke into bottom curve
  "M 96 42 C 93 58, 90 74, 98 81",
  // 'u' right downstroke
  "M 138 40 C 135 56, 133 73, 141 80",
];

export interface SuLogoProps {
  /** Height in px (width scales automatically via 180:100 aspect ratio). */
  size?: number;
  /** Wrap in the fixed warm-white rounded badge so it stays crisp on any surface. */
  showBadge?: boolean;
  className?: string;
  /** Optional data-su-brand-anchor value used by SuSplash to fly into position. */
  anchor?: string;
}

export function SuLogo({ size = 28, showBadge = true, className = "", anchor }: SuLogoProps) {
  const gradId = useId();
  const width = Math.round(size * 1.8);

  const svg = (
    <svg
      viewBox={SU_VIEWBOX}
      width={width}
      height={size}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      role="img"
      aria-label="Su"
      className="su-logo-svg"
    >
      <defs>
        <linearGradient id={gradId} x1="20" y1="18" x2="168" y2="82" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#141416" />
          <stop offset="68%" stopColor="#262422" />
          <stop offset="100%" stopColor="#c97b36" />
        </linearGradient>
      </defs>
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
    </svg>
  );

  if (!showBadge) {
    return (
      <span className={`su-logo-plain ${className}`.trim()} data-su-brand-anchor={anchor}>
        {svg}
      </span>
    );
  }

  return (
    <span className={`su-logo-badge ${className}`.trim()} data-su-brand-anchor={anchor}>
      {svg}
    </span>
  );
}
