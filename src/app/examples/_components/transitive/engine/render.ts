/**
 * Rendering — port of `Edge.getRenderCoords` / `getGeometricCoords`,
 * `RenderedEdge.intersect` and `Point.constructMergedMarker`.
 *
 * Two things matter here and both were wrong before:
 *
 *   - offsets are applied PER END, along that end's right-vector, and the elbow
 *     is then *recomputed* from the two offset rays. Each straight leg keeps a
 *     constant offset; the lane change happens at the corner. (The old renderer
 *     interpolated the offset along the whole edge, so neighbouring lines drifted
 *     diagonally relative to each other.)
 *   - the corner radius is denominated in PIXELS (15px, adjusted by the offsets
 *     so concentric lanes stay concentric) and converted to metres with the
 *     current metres-per-pixel, so it looks identical at every zoom.
 */

import {
  ccw,
  cumulativeLengths,
  distance,
  getRadiusFromAngleChord,
  lineIntersection,
  normalizeVector,
  pointAlongArc,
  rayIntersection,
  resample,
  type Vec,
} from "./geom";
import type { Edge, NetPoint, RenderedEdge, Vertex } from "./graph";

/** transitive.js `Edge.getBaseRadiusPx()` */
export const BASE_CORNER_RADIUS_PX = 15;
/** samples used to flatten one elbow arc into a MapLibre-friendly polyline */
const ARC_SAMPLES = 12;

function vertexSchematic(v: Vertex): Vec {
  return { x: v.x, y: v.y };
}

/**
 * Schematic render coordinates for one edge, in mercator metres.
 * `fromOffsetPx`/`toOffsetPx` are in pixels (lane units × stroke width).
 */
export function renderSchematic(
  edge: Edge,
  fromOffsetPx: number,
  toOffsetPx: number,
  metresPerPx: number,
  forward: boolean,
): Vec[] {
  const fromOffset = fromOffsetPx * metresPerPx;
  const toOffset = toOffsetPx * metresPerPx;

  const fv = vertexSchematic(edge.fromVertex);
  const tv = vertexSchematic(edge.toVertex);

  const fx = fv.x + fromOffset * edge.fromRightVector.x;
  const fy = fv.y + fromOffset * edge.fromRightVector.y;
  const tx = tv.x + toOffset * edge.toRightVector.x;
  const ty = tv.y + toOffset * edge.toRightVector.y;

  const fvx = edge.fromVector.x;
  const fvy = edge.fromVector.y;
  const tvx = -edge.toVector.x;
  const tvy = -edge.toVector.y;

  const coords: Vec[] = [{ x: fx, y: fy }];

  if (!edge.isStraight()) {
    const isect = rayIntersection(fx, fy, fvx, fvy, tx, ty, tvx, tvy);
    if (isect.intersect) {
      const ex = fx + fvx * isect.u;
      const ey = fy + fvy * isect.u;

      // upstream computes this in screen space (y down); we are y up
      const ccwScreen = -ccw(fx, fy, ex, ey, tx, ty);

      const angleR = edge.getElbowAngle();
      const radius =
        BASE_CORNER_RADIUS_PX * metresPerPx -
        (ccwScreen * (fromOffset + toOffset)) / 2;

      let d = radius * Math.tan(angleR / 2);
      d = Math.min(d, distance(fx, fy, ex, ey), distance(tx, ty, ex, ey));

      const x1 = ex - edge.fromVector.x * d;
      const y1 = ey - edge.fromVector.y * d;
      const x2 = ex + edge.toVector.x * d;
      const y2 = ey + edge.toVector.y * d;

      const arcRadius = getRadiusFromAngleChord(angleR, distance(x1, y1, x2, y2));
      const sweep = ccw(x1, y1, ex, ey, x2, y2);

      coords.push({ x: x1, y: y1 });
      if (Number.isFinite(arcRadius) && arcRadius > 0 && d > 0) {
        for (let i = 1; i < ARC_SAMPLES; i++) {
          coords.push(
            pointAlongArc(x1, y1, x2, y2, arcRadius, angleR, sweep, i / ARC_SAMPLES),
          );
        }
      }
      coords.push({ x: x2, y: y2 });
    }
  }

  coords.push({ x: tx, y: ty });
  return forward ? coords : coords.reverse();
}

/**
 * Geographic render coordinates — port of `Edge.getGeometricCoords`. Real-world
 * shape points, displaced by a constant perpendicular offset (upstream applies
 * `fromOffset` to the whole run; there is no elbow to step at).
 */
export function renderGeographic(
  edge: Edge,
  fromOffsetPx: number,
  metresPerPx: number,
  forward: boolean,
): Vec[] {
  const offset = fromOffsetPx * metresPerPx;

  let base: Vec[];
  if (edge.geomCoords && edge.geomCoords.length >= 2) {
    base = [...edge.geomCoords];
    // pin the ends to the points the markers use, so lines meet their stations
    base[0] = { ...edge.fromVertex.point.world };
    base[base.length - 1] = { ...edge.toVertex.point.world };
  } else {
    base = [{ ...edge.fromVertex.point.world }, { ...edge.toVertex.point.world }];
  }

  const coords: Vec[] = [];
  for (let i = 0; i < base.length; i++) {
    const prev = base[Math.max(0, i - 1)];
    const next = base[Math.min(base.length - 1, i + 1)];
    const dir = { x: next.x - prev.x, y: next.y - prev.y };
    if (dir.x === 0 && dir.y === 0) {
      coords.push({ ...base[i] });
      continue;
    }
    const right = normalizeVector({ x: dir.y, y: -dir.x });
    coords.push({ x: base[i].x + offset * right.x, y: base[i].y + offset * right.y });
  }
  return forward ? coords : coords.reverse();
}

/**
 * Morph one rendered edge between its schematic and geographic renderings.
 * Both polylines are resampled onto a shared arc-length parameterisation, so
 * corresponding points travel together and the two endpoints stay pinned to the
 * stations at every value of `progress`.
 */
export function morphEdge(
  rEdge: RenderedEdge,
  lineWidthPx: number,
  metresPerPx: number,
  progress: number,
): Vec[] {
  const edge = rEdge.graphEdge;
  const fromPx = rEdge.fromOffset * lineWidthPx;
  const toPx = rEdge.toOffset * lineWidthPx;

  if (progress <= 0) {
    return renderSchematic(edge, fromPx, toPx, metresPerPx, rEdge.forward);
  }
  if (progress >= 1) {
    return renderGeographic(edge, fromPx, metresPerPx, rEdge.forward);
  }

  const schematic = renderSchematic(edge, fromPx, toPx, metresPerPx, rEdge.forward);
  const geographic = renderGeographic(edge, fromPx, metresPerPx, rEdge.forward);
  const count = Math.max(schematic.length, geographic.length, 16);
  const a = resample(schematic, count);
  const b = resample(geographic, count);
  return a.map((p, i) => ({
    x: p.x + (b[i].x - p.x) * progress,
    y: p.y + (b[i].y - p.y) * progress,
  }));
}

/**
 * Port of `RenderedEdge.intersect`: where two offset edges of the same bundle
 * meet at a pass-through vertex, extend both and move the shared endpoint to
 * their intersection, so the lane has no notch at the joint.
 */
export function intersectAdjacent(
  a: RenderedEdge,
  aCoords: Vec[],
  b: RenderedEdge,
  bCoords: Vec[],
): void {
  if (a.graphEdge.renderedEdges.length !== b.graphEdge.renderedEdges.length) return;
  const commonVertex = a.graphEdge.commonVertex(b.graphEdge);
  if (!commonVertex || commonVertex.point.containsSegmentEndPoint()) return;

  const aAtStart =
    (commonVertex === a.graphEdge.fromVertex && a.forward) ||
    (commonVertex === a.graphEdge.toVertex && !a.forward);
  const bAtStart =
    (commonVertex === b.graphEdge.fromVertex && b.forward) ||
    (commonVertex === b.graphEdge.toVertex && !b.forward);

  const p1 = aAtStart ? aCoords[0] : aCoords[aCoords.length - 1];
  const p2 = bAtStart ? bCoords[0] : bCoords[bCoords.length - 1];
  const v1 = a.graphEdge.getVector(commonVertex);
  const v2 = b.graphEdge.getVector(commonVertex);
  if (!p1 || !p2 || !v1 || !v2 || (p1.x === p2.x && p1.y === p2.y)) return;

  const isect = lineIntersection(
    p1.x,
    p1.y,
    p1.x + v1.x,
    p1.y + v1.y,
    p2.x,
    p2.y,
    p2.x + v2.x,
    p2.y + v2.y,
  );
  if (!isect.intersect) return;

  p1.x = isect.x!;
  p1.y = isect.y!;
  p2.x = isect.x!;
  p2.y = isect.y!;
}

// ── markers ──────────────────────────────────────────────────────────────────

/**
 * How a merged station marker is sized.
 *
 * - `fitted`   the 2014 behaviour behind conveyal's demo: the marker is the
 *              bounding box of the lane endpoints plus padding, so an
 *              interchange stretches into a pill across its bundle. Points that
 *              only board or alight (no transfer) keep the styler's circle so
 *              journey termini stay prominent.
 * - `floored`  never smaller than the styler's fixed radius. Closest to
 *              transitive @HEAD, whose default style supplies both
 *              `marker-type: circle` and a fixed `r` and so never fits the
 *              bundle at all — but a wide bundle still grows out of the circle
 *              rather than poking through it.
 */
export type MarkerStyle = "fitted" | "floored";

export type MergedMarker = {
  /** centre, mercator metres */
  center: Vec;
  /** width / height in metres, already including padding */
  width: number;
  height: number;
  /** corner radius in metres */
  radius: number;
  type: "circle" | "roundedrect";
};

/**
 * Port of `Point.constructMergedMarker`: the marker is the bounding box of the
 * endpoint coordinates actually contributed by the rendered edges at this
 * point, padded by the pattern radius. That is why it always spans exactly the
 * lanes that terminate there — no `laneSpan` guesswork.
 */
export function constructMergedMarker(
  endpoints: Vec[],
  point: NetPoint,
  patternRadiusPx: number,
  markerPaddingPx: number,
  fixedRadiusPx: number,
  metresPerPx: number,
  style: MarkerStyle = "floored",
  /** widest stroke terminating here — the marker must at least cover it */
  lineWidthPx = 0,
): MergedMarker | null {
  if (endpoints.length === 0) return null;

  const xs = endpoints.map((p) => p.x);
  const ys = endpoints.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const center = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };

  const fixedSize = fixedRadiusPx * 2 * metresPerPx;

  if (style === "fitted") {
    // A pure terminus reads better as the styler's circle; everything else is
    // fitted to its bundle. The radius is at least half the fattest stroke so
    // the marker can never be thinner than the line running through it.
    const isTerminusOnly =
      (point.containsBoardPoint() || point.containsAlightPoint()) &&
      !point.containsTransferPoint();
    if (isTerminusOnly) {
      return {
        center,
        width: fixedSize,
        height: fixedSize,
        radius: fixedSize / 2,
        type: "circle",
      };
    }
    const r =
      (Math.max(patternRadiusPx, lineWidthPx / 2) + markerPaddingPx) * metresPerPx;
    const width = maxX - minX + 2 * r;
    const height = maxY - minY + 2 * r;
    return {
      center,
      width,
      height,
      radius: Math.min(width, height) / 2,
      type: width === height ? "circle" : "roundedrect",
    };
  }

  const r = (patternRadiusPx + markerPaddingPx) * metresPerPx;
  const width = Math.max(maxX - minX + 2 * r, fixedSize);
  const height = Math.max(maxY - minY + 2 * r, fixedSize);

  if (width === fixedSize && height === fixedSize) {
    return { center, width, height, radius: fixedSize / 2, type: "circle" };
  }
  return {
    center,
    width,
    height,
    radius: Math.min(width, height) / 2,
    type: "roundedrect",
  };
}

/** Position of an internal (pass-through) point along a rendered polyline. */
export function pointAlongPolyline(coords: Vec[], t: number): Vec {
  if (coords.length === 0) return { x: 0, y: 0 };
  const cum = cumulativeLengths(coords);
  const total = cum[cum.length - 1];
  if (total === 0) return coords[0];
  const target = total * Math.max(0, Math.min(1, t));
  for (let i = 1; i < cum.length; i++) {
    if (cum[i] >= target) {
      const segLen = cum[i] - cum[i - 1];
      const f = segLen === 0 ? 0 : (target - cum[i - 1]) / segLen;
      return {
        x: coords[i - 1].x + (coords[i].x - coords[i - 1].x) * f,
        y: coords[i - 1].y + (coords[i].y - coords[i - 1].y) * f,
      };
    }
  }
  return coords[coords.length - 1];
}
