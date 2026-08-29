/**
 * The median-strand refinement — the one piece of portolan's own stack that
 * `docs/CENTERLINE.md` keeps after adopting the support-graph construction.
 *
 * The support graph's node positions are the *mean* of the passes that merged
 * into them, and a mean has gravitational pull toward whatever is nearby: one
 * yard track or one strand peeling off at a station drags the corridor with it.
 * So each edge is re-seated on the **median** of its member shapes: every vertex
 * casts a perpendicular of the *current* centreline, collects the members it
 * intersects, and moves a damped step toward their median offset. The median
 * moves only in honest discrete steps.
 *
 * Two rules carried over verbatim from the upstream stage:
 *   - perpendicular *intersections*, never nearest-point projection;
 *   - scope the median to **through members** — a strand present along less than
 *     `throughFraction` of the edge belongs to the fork, not to this centreline.
 */

import {
  PolylineIndex,
  cumulative,
  normal,
  pointAtLength,
  polylineLength,
  resampleByStep,
  simplify,
  smoothGaussian,
  sub,
  unit,
  type Pt,
} from "./geo";
import type { LinePath, SupportGraph, SupportParams } from "./support";

export type RefineParams = {
  /** half-length of the cross-section probe, metres */
  probeM: number;
  iterations: number;
  /** damping on each median step (portolan: 0.8) */
  damping: number;
  /** a member must be hit along at least this fraction of the edge to count */
  throughFraction: number;
  /** final low-pass, metres */
  smoothM: number;
};

export const DEFAULT_REFINE: RefineParams = {
  probeM: 25,
  iterations: 4,
  damping: 0.8,
  throughFraction: 0.8,
  smoothM: 8,
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Signed distance from `origin` to the first crossing of `member` along ±`dir`. */
function signedCrossing(
  origin: Pt,
  dir: Pt,
  member: PolylineIndex,
  reach: number,
): number | null {
  const forward = member.rayHit(origin, dir, reach);
  const backward = member.rayHit(origin, { x: -dir.x, y: -dir.y }, reach);
  if (forward !== null && (backward === null || forward <= backward)) return forward;
  if (backward !== null) return -backward;
  return null;
}

/** Unit tangent at vertex `i` of a polyline, central-differenced. */
function tangentAt(pts: Pt[], i: number): Pt {
  const a = pts[Math.max(0, i - 1)];
  const b = pts[Math.min(pts.length - 1, i + 1)];
  return unit(sub(b, a));
}

export function refineGraph(
  graph: SupportGraph,
  paths: LinePath[],
  support: SupportParams,
  params: RefineParams = DEFAULT_REFINE,
): void {
  const byId = new Map(paths.map((p) => [p.id, new PolylineIndex(p.pts)]));
  const sigmaSamples = params.smoothM / support.sampleM;

  for (const edge of graph.edges.values()) {
    const members = [...edge.patterns]
      .map((id) => byId.get(id))
      .filter((p): p is PolylineIndex => Boolean(p));
    if (members.length === 0 || edge.pts.length < 2) continue;

    // a uniform vertex spacing is what lets σ be expressed in samples
    let pts = resampleByStep(edge.pts, support.sampleM);
    if (pts.length < 4) continue;

    for (let iteration = 0; iteration < params.iterations; iteration++) {
      // which members run the whole edge — recomputed each pass, because the
      // centreline the probes are cast from has moved
      const offsets: Array<Array<number | null>> = members.map((member) =>
        pts.map((p, i) =>
          i === 0 || i === pts.length - 1
            ? null
            : signedCrossing(p, normal(tangentAt(pts, i)), member, params.probeM),
        ),
      );
      const through = offsets.filter((series) => {
        const hits = series.filter((v) => v !== null).length;
        return hits >= (pts.length - 2) * params.throughFraction;
      });
      const active = through.length > 0 ? through : offsets;

      const moved = pts.map((p, i) => {
        if (i === 0 || i === pts.length - 1) return p;
        const sample = active
          .map((series) => series[i])
          .filter((v): v is number => v !== null);
        if (sample.length === 0) return p;
        const step = median(sample) * params.damping;
        const n = normal(tangentAt(pts, i));
        return { x: p.x + n.x * step, y: p.y + n.y * step };
      });
      pts = moved;
    }

    pts = smoothGaussian(pts, sigmaSamples);
    // endpoints are junction positions, set by intersection smoothing — pin them
    pts[0] = edge.pts[0];
    pts[pts.length - 1] = edge.pts[edge.pts.length - 1];
    edge.pts = simplify(pts, 0.5);
  }
}

/** Diagnostic: mean distance from each pattern to the graph it was matched onto. */
export function centerlineDeviation(graph: SupportGraph, paths: LinePath[]): number {
  const byId = new Map(paths.map((p) => [p.id, new PolylineIndex(p.pts)]));
  let sum = 0;
  let count = 0;
  for (const edge of graph.edges.values()) {
    const length = polylineLength(edge.pts);
    if (length === 0) continue;
    const cum = cumulative(edge.pts);
    for (const id of edge.patterns) {
      const member = byId.get(id);
      if (!member) continue;
      for (let s = 0; s <= cum[cum.length - 1]; s += 25) {
        const p = pointAtLength(edge.pts, s);
        const i = Math.max(1, Math.min(edge.pts.length - 2, Math.round(s / 25)));
        const hit = signedCrossing(p, normal(tangentAt(edge.pts, i)), member, 60);
        if (hit === null) continue;
        sum += Math.abs(hit);
        count++;
      }
    }
  }
  return count === 0 ? 0 : sum / count;
}
