/**
 * Portolan's `transit_line_segments` contract, and the renderer that draws it.
 *
 * This is the interface the whole directory is organised around. Upstream emits
 * it from `internal/pipeline` in two interchangeable forms — GeoJSON, and the
 * PLNB binary its npm client decodes — and `engine/` produces the same thing in
 * the browser. Either way a segment is **the ribbon's own centreline plus a
 * lateral offset in pixels**: the geometry carries no offset, so one build
 * serves every screen scale.
 *
 * Applying that offset is the renderer's job, and it is the one place upstream
 * needs a MapLibre fork — a `line-offset` that varies along `line-progress`, so
 * a transition can ease from one slot to the next inside the shader. Stock
 * MapLibre has only a constant offset per feature, so `bake` resolves the
 * offsets into coordinates at a given metres-per-pixel instead. That is the
 * whole of the divergence: the contract, the stages above it and the numbers in
 * it are upstream's.
 */

import {
  frameFor,
  offsetPolyline,
  type Frame,
  type LL,
  type Pt,
} from "./engine/geo";
import type { LngLat } from "./types";

/**
 * `steady` holds one slot for its whole length (a corridor body, or a stub into
 * a terminus). `transition` moves between two slots across a junction.
 * `bridge` is upstream's gap crossing, where a route's shape has no track under
 * it; nothing here emits one, but an imported build may contain them.
 */
export type SegmentKind = "steady" | "transition" | "bridge";

/** One drawn ribbon, in portolan's contract. Field names are upstream's. */
export type NetworkSegment = {
  kind: SegmentKind;
  /** the centreline this ribbon runs beside — WITHOUT the lateral offset */
  coords: LngLat[];
  /** display colour, `#RRGGBB`; on a colour-trunked feed this is also the slot key */
  color: string;
  /** lateral offset in px, constant along a `steady` segment */
  offsetPx: number;
  /** a `transition` eases from this to `offToPx` along its length */
  offFromPx: number;
  offToPx: number;
  slot: number;
  nslots: number;
  /**
   * Zoom band, HALF-OPEN: `[bandMin, bandMax)`. Upstream emits one copy of the
   * network per band. A producer that rebuilds on every zoom change instead —
   * `engine/` does — has no bands and emits an unbounded range.
   */
  bandMin: number;
  bandMax: number;
  routeType: number;
  label: string;
  mode: string;
  /** route ids, verbatim from the feed */
  routes: string[];
};

/** The segments valid at a zoom. Unbanded segments are valid everywhere. */
export function selectBand(segments: NetworkSegment[], zoom: number): NetworkSegment[] {
  const banded = segments.filter((s) => zoom >= s.bandMin && zoom < s.bandMax);
  return banded.length > 0 ? banded : segments;
}

/**
 * Cosine ease, so a ribbon leaves and rejoins its corridor with no kink.
 *
 * A linear ramp between two offsets meets the steady ribbon at an angle of
 * `atan(Δoffset / length)` — a few degrees on a three-slot trunk, and visible.
 * Upstream ties its blends with a cosine ramp for this reason
 * (`docs/ALGORITHM.md` §6); the derivative is zero at both ends, so the seam is
 * G1 whatever the offset absorbed. Upstream additionally shortens the ramp
 * window in proportion to that offset (~5 m of run per metre); ramping across
 * the whole segment, as here, is the gentler end of the same rule.
 */
function ease(t: number): number {
  return (1 - Math.cos(Math.PI * Math.min(1, Math.max(0, t)))) / 2;
}

/**
 * Resolve one segment's offset into coordinates at a given scale.
 *
 * `metresPerPixel` is what turns the contract's pixels into ground distance, so
 * the ribbon spacing is constant on screen at whatever zoom it is drawn for.
 */
export function bake(
  segment: NetworkSegment,
  metresPerPixel: number,
  frame: Frame,
): LngLat[] {
  const pts = segment.coords.map((ll) => frame.toXY(ll));
  const from = segment.offFromPx * metresPerPixel;
  const to = segment.offToPx * metresPerPixel;

  const offset =
    segment.kind === "transition" && Math.abs(to - from) > 1e-9
      ? (t: number) => from + (to - from) * ease(t)
      : segment.offsetPx * metresPerPixel;

  return offsetPolyline(pts, offset).map((p) => frame.toLL(p) as LngLat);
}

/** A frame for a set of segments, when the producer did not supply one. */
export function frameForSegments(segments: NetworkSegment[]): Frame {
  return frameFor(segments.flatMap((s) => s.coords as LL[]));
}

export type { Frame, Pt };
