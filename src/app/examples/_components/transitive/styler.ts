/**
 * Style scales, ported from transitive.js `lib/styler/styles.js`.
 *
 * Everything is denominated in pixels and driven by `scale`, transitive's
 * zoom-independent size parameter (domain [0.25, 1, 4]).
 */

import type { MarkerStyle } from "./engine/render";

export function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function lerp(start: number, end: number, progress: number): number {
  return start + (end - start) * progress;
}

/** Port of transitive's `utils.pixels(scale, min, normal, max)`. */
export function pixels(
  scale: number,
  min: number,
  normal: number,
  max: number,
): number {
  if (scale <= 0.25) return min;
  if (scale >= 4) return max;
  if (scale <= 1) return min + (normal - min) * ((scale - 0.25) / 0.75);
  return normal + (max - normal) * ((scale - 1) / 3);
}

/** MapLibre zoom → transitive `scale`. */
export function zoomToScale(zoom: number): number {
  if (zoom <= 11) return 0.25;
  if (zoom >= 16) return 4;
  if (zoom <= 13) return 0.25 + ((zoom - 11) / 2) * (1 - 0.25);
  return 1 + ((zoom - 13) / 3) * (4 - 1);
}

/**
 * Schematic (0) → geographic (1). transitive.js hard-swaps between its two
 * zoomFactor regimes and rebuilds the network; we keep one graph and crossfade
 * its two renderings so the transition reads as a morph on a slippy map.
 */
export function zoomToProgress(zoom: number): number {
  return clamp01((zoom - 13.8) / 1.6);
}

/**
 * Stroke widths. transitive's `segments['stroke-width']` is a constant 10px for
 * rail, which does not suit a slippy map, so we use its zoom-aware `envelope`
 * scale for the drawn width too. The bundle offset base stays `width - 2`,
 * exactly as `RenderedEdge.computeLineWidth` computes it, which keeps the lane
 * pitch at 1.2 × (width − 2) — tight, touching lanes at every zoom.
 */
export function strokeWidthPx(scale: number, mode: number | null, type: string): number {
  if (type === "WALK") return pixels(scale, 3, 5, 8);
  if (mode === 3) return pixels(scale, 4, 6, 10);
  return pixels(scale, 6, 10, 14);
}

export function offsetBasePx(strokeWidth: number): number {
  return Math.max(1, strokeWidth - 2);
}

/** `stops_pattern` radius — half-width of a pass-through stop dot. */
export const PATTERN_RADIUS = (scale: number) => pixels(scale, 1, 2, 4);
/** `stops_merged['marker-padding']` */
export const MARKER_PADDING = 3;
/** `stops_merged.r` — fixed radius used for plain board/alight markers. */
export const MERGED_RADIUS = (scale: number) => pixels(scale, 8, 12, 16);
export const PLACE_RADIUS = (scale: number) => pixels(scale, 9, 12, 17);

export const STOP_FONT = (scale: number) => pixels(scale, 10, 12, 16);
export const PLACE_FONT = (scale: number) => pixels(scale, 11, 13, 17);
export const ROUTE_BADGE_FONT = (scale: number) => pixels(scale, 10, 12, 15);

/**
 * Station marker sizing.
 *
 * `floored` fits the marker to the lane bundle but never lets it shrink below
 * the styler's circle, so an interchange only becomes a pill once its bundle is
 * genuinely wider than a station marker — three or more lanes at these stroke
 * widths. `fitted` is the 2014 demo's rule: bundle-only, no floor, which turns
 * a two-lane interchange into a marker *smaller* than the plain stops around
 * it. Floored everywhere is the better default; fitted is kept for comparing
 * against that build.
 */
export const MARKER_STYLE: MarkerStyle = "floored";

export const WALK_COLOR = "#86cdf9";
export const NOT_FOCUSED_COLOR = "#cdd2d8";
export const NOT_FOCUSED_STROKE = "#a0a4ab";
