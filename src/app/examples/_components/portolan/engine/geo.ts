/**
 * Geometry primitives for the portolan pipeline.
 *
 * Portolan's CHART stage projects everything **once** into a local
 * azimuthal-equidistant frame centred on the data's bounding box, and every
 * downstream stage is then plain x/y metres. That single decision is what lets
 * the thresholds in this engine be written as the real distances they are —
 * "mates within 17.5 m", "cut 60 m back from the node" — instead of degrees
 * scaled by `cos(lat)` at each use site, which is where the upstream project
 * reports half its subtle bugs came from.
 *
 * Note the contrast with `../../transitive/engine/geom.ts`: the transitive
 * engine works in spherical-mercator metres because it wants a frame whose
 * metres-per-pixel is latitude-independent. Portolan wants *true* metres and
 * converts to pixels through one latitude-aware factor instead.
 */

export type LL = [number, number];
export type Pt = { x: number; y: number };

const EARTH_RADIUS = 6371008.8; // mean radius (IUGG), metres
const DEG = Math.PI / 180;

/** A local azimuthal-equidistant projection, plus its pixel scale. */
export type Frame = {
  origin: LL;
  toXY: (ll: LL) => Pt;
  toLL: (p: Pt) => LL;
  /** Ground metres per screen pixel at a MapLibre zoom, at the frame's latitude. */
  metresPerPixel: (zoom: number) => number;
};

export function frameAt(origin: LL): Frame {
  const [lon0, lat0] = origin;
  const phi1 = lat0 * DEG;
  const sinPhi1 = Math.sin(phi1);
  const cosPhi1 = Math.cos(phi1);

  return {
    origin,
    toXY([lon, lat]) {
      const phi = lat * DEG;
      const dLambda = (lon - lon0) * DEG;
      const cosPhi = Math.cos(phi);
      const sinPhi = Math.sin(phi);
      const cosC = clamp(sinPhi1 * sinPhi + cosPhi1 * cosPhi * Math.cos(dLambda), -1, 1);
      const c = Math.acos(cosC);
      // k → 1 as c → 0; the series keeps the origin numerically exact
      const k = Math.abs(c) < 1e-9 ? 1 : c / Math.sin(c);
      return {
        x: EARTH_RADIUS * k * cosPhi * Math.sin(dLambda),
        y: EARTH_RADIUS * k * (cosPhi1 * sinPhi - sinPhi1 * cosPhi * Math.cos(dLambda)),
      };
    },
    toLL({ x, y }) {
      const rho = Math.hypot(x, y) / EARTH_RADIUS;
      if (rho < 1e-12) return [lon0, lat0];
      const sinC = Math.sin(rho);
      const cosC = Math.cos(rho);
      const xr = x / EARTH_RADIUS;
      const yr = y / EARTH_RADIUS;
      const lat = Math.asin(clamp(cosC * sinPhi1 + (yr * sinC * cosPhi1) / rho, -1, 1));
      const lon =
        lon0 * DEG + Math.atan2(xr * sinC, rho * cosC * cosPhi1 - yr * sinC * sinPhi1);
      return [lon / DEG, lat / DEG];
    },
    metresPerPixel(zoom) {
      // MapLibre's world is 512·2^zoom pixels around, not 256·2^zoom: the
      // equator is 40 075 016.7 m, so a pixel is 78 271.5·cos(lat)/2^zoom
      // metres of ground. Using the 256-tile constant here doubles every
      // pixel-denominated quantity the FAIR stage bakes into the geometry.
      return (78271.516964020484 * cosPhi1) / 2 ** zoom;
    },
  };
}

/** Frame centred on the bounding box of the given coordinates. */
export function frameFor(coords: LL[]): Frame {
  if (coords.length === 0) return frameAt([0, 0]);
  let minLon = Infinity;
  let maxLon = -Infinity;
  let minLat = Infinity;
  let maxLat = -Infinity;
  for (const [lon, lat] of coords) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return frameAt([(minLon + maxLon) / 2, (minLat + maxLat) / 2]);
}

// ── vectors ──────────────────────────────────────────────────────────────────

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export const add = (a: Pt, b: Pt): Pt => ({ x: a.x + b.x, y: a.y + b.y });
export const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
export const mul = (a: Pt, k: number): Pt => ({ x: a.x * k, y: a.y * k });
export const dot = (a: Pt, b: Pt): number => a.x * b.x + a.y * b.y;
export const cross = (a: Pt, b: Pt): number => a.x * b.y - a.y * b.x;
export const len = (a: Pt): number => Math.hypot(a.x, a.y);
export const dist = (a: Pt, b: Pt): number => Math.hypot(a.x - b.x, a.y - b.y);
export const lerp = (a: Pt, b: Pt, t: number): Pt => ({
  x: a.x + (b.x - a.x) * t,
  y: a.y + (b.y - a.y) * t,
});

export function unit(a: Pt): Pt {
  const l = Math.hypot(a.x, a.y);
  return l < 1e-12 ? { x: 0, y: 0 } : { x: a.x / l, y: a.y / l };
}

/** Left normal of a direction vector — the +offset side in every stage below. */
export const normal = (d: Pt): Pt => ({ x: -d.y, y: d.x });

/** Smallest angle between two directions, radians in [0, π]. */
export function angleBetween(a: Pt, b: Pt): number {
  const ua = unit(a);
  const ub = unit(b);
  return Math.acos(clamp(dot(ua, ub), -1, 1));
}

// ── polylines ────────────────────────────────────────────────────────────────

export function polylineLength(pts: Pt[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i++) total += dist(pts[i - 1], pts[i]);
  return total;
}

export function cumulative(pts: Pt[]): number[] {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i - 1], pts[i]));
  return cum;
}

/** Point at arc-length `s` along the polyline (clamped at both ends). */
export function pointAtLength(pts: Pt[], s: number): Pt {
  if (pts.length === 0) return { x: 0, y: 0 };
  if (pts.length === 1) return pts[0];
  let remaining = s;
  if (remaining <= 0) return pts[0];
  for (let i = 1; i < pts.length; i++) {
    const segment = dist(pts[i - 1], pts[i]);
    if (remaining <= segment) {
      return segment === 0 ? pts[i] : lerp(pts[i - 1], pts[i], remaining / segment);
    }
    remaining -= segment;
  }
  return pts[pts.length - 1];
}

/** Unit tangent at arc-length `s`, oriented along the polyline's direction. */
export function tangentAtLength(pts: Pt[], s: number): Pt {
  if (pts.length < 2) return { x: 1, y: 0 };
  const cum = cumulative(pts);
  const target = clamp(s, 0, cum[cum.length - 1]);
  for (let i = 1; i < pts.length; i++) {
    if (cum[i] >= target || i === pts.length - 1) {
      const d = sub(pts[i], pts[i - 1]);
      return len(d) < 1e-9 ? { x: 1, y: 0 } : unit(d);
    }
  }
  return { x: 1, y: 0 };
}

/** The sub-polyline between two arc-lengths, endpoints interpolated exactly. */
export function sliceByLength(pts: Pt[], from: number, to: number): Pt[] {
  const cum = cumulative(pts);
  const total = cum[cum.length - 1];
  const a = clamp(Math.min(from, to), 0, total);
  const b = clamp(Math.max(from, to), 0, total);
  const out: Pt[] = [pointAtLength(pts, a)];
  for (let i = 0; i < pts.length; i++) {
    if (cum[i] > a && cum[i] < b) out.push(pts[i]);
  }
  out.push(pointAtLength(pts, b));
  return dedupe(out);
}

/**
 * Uniform arc-length resample at `step` metres; both endpoints are kept.
 *
 * One pass over the input, not one `pointAtLength` per sample: the pipeline
 * resamples every line at 5 m, and a per-sample walk from the start makes that
 * quadratic in the line — on a 27 km line that is 14 million segment steps.
 */
export function resampleByStep(pts: Pt[], step: number): Pt[] {
  const total = polylineLength(pts);
  if (total === 0 || pts.length < 2) return pts.slice(0, 1);
  const count = Math.max(1, Math.round(total / step));
  const spacing = total / count;

  const out: Pt[] = [pts[0]];
  let segment = 1;
  let consumed = 0; // arc length up to the start of `segment`
  for (let i = 1; i < count; i++) {
    const target = spacing * i;
    for (;;) {
      const length = dist(pts[segment - 1], pts[segment]);
      if (consumed + length >= target || segment === pts.length - 1) {
        const t = length === 0 ? 0 : (target - consumed) / length;
        out.push(lerp(pts[segment - 1], pts[segment], t));
        break;
      }
      consumed += length;
      segment++;
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

export function dedupe(pts: Pt[], tol = 1e-6): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last || dist(last, p) > tol) out.push(p);
  }
  return out;
}

/** Douglas–Peucker, used only to keep emitted geometry compact. */
export function simplify(pts: Pt[], tol: number): Pt[] {
  if (pts.length < 3) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length) {
    const [lo, hi] = stack.pop()!;
    let best = -1;
    let bestD = tol;
    for (let i = lo + 1; i < hi; i++) {
      const d = pointSegmentDistance(pts[i], pts[lo], pts[hi]);
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([lo, best], [best, hi]);
    }
  }
  return pts.filter((_, i) => keep[i] === 1);
}

/**
 * Gaussian low-pass over the vertex sequence with the endpoints pinned.
 * Portolan finishes its centerline with a σ≈8 m pass; because our vertices are
 * uniformly spaced, σ is expressed in samples here.
 */
export function smoothGaussian(pts: Pt[], sigmaSamples: number): Pt[] {
  if (pts.length < 3 || sigmaSamples <= 0) return pts.slice();
  const radius = Math.max(1, Math.ceil(sigmaSamples * 2));
  const weights: number[] = [];
  for (let i = -radius; i <= radius; i++) {
    weights.push(Math.exp(-(i * i) / (2 * sigmaSamples * sigmaSamples)));
  }
  return pts.map((p, i) => {
    if (i === 0 || i === pts.length - 1) return p;
    let sx = 0;
    let sy = 0;
    let sw = 0;
    for (let k = -radius; k <= radius; k++) {
      const j = i + k;
      if (j < 0 || j >= pts.length) continue;
      const w = weights[k + radius];
      sx += pts[j].x * w;
      sy += pts[j].y * w;
      sw += w;
    }
    return { x: sx / sw, y: sy / sw };
  });
}

/** Chaikin corner cutting — rounds the polyline without moving its endpoints. */
export function chaikin(pts: Pt[], iterations = 1): Pt[] {
  let out = pts;
  for (let n = 0; n < iterations; n++) {
    if (out.length < 3) return out;
    const next: Pt[] = [out[0]];
    for (let i = 0; i < out.length - 1; i++) {
      next.push(lerp(out[i], out[i + 1], 0.25), lerp(out[i], out[i + 1], 0.75));
    }
    next.push(out[out.length - 1]);
    out = next;
  }
  return out;
}

export function pointSegmentDistance(p: Pt, a: Pt, b: Pt): number {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  if (l2 < 1e-12) return dist(p, a);
  const t = clamp(dot(sub(p, a), ab) / l2, 0, 1);
  return dist(p, add(a, mul(ab, t)));
}

export type Projection = { point: Pt; distance: number; along: number; index: number };

/** Nearest point on a polyline, with its arc-length position. */
export function projectOnPolyline(pts: Pt[], p: Pt): Projection {
  let best: Projection = { point: pts[0], distance: Infinity, along: 0, index: 0 };
  let run = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const ab = sub(b, a);
    const l2 = dot(ab, ab);
    const segLen = Math.sqrt(l2);
    const t = l2 < 1e-12 ? 0 : clamp(dot(sub(p, a), ab) / l2, 0, 1);
    const q = add(a, mul(ab, t));
    const d = dist(p, q);
    if (d < best.distance) {
      best = { point: q, distance: d, along: run + t * segLen, index: i - 1 };
    }
    run += segLen;
  }
  return best;
}

/**
 * Where the ray `origin + t·direction` (t ≥ 0) first meets the polyline.
 *
 * Portolan's first implementation law: cross-sections are perpendicular
 * *intersections*, never nearest-point projections. Projection clamps to
 * endpoints and biases on curves; the intersection of the normal with the
 * neighbour polyline is the true cross-section, so the SOUND and refinement
 * stages both go through here.
 */
export function rayHitPolyline(
  origin: Pt,
  direction: Pt,
  pts: Pt[],
  maxT: number,
): number | null {
  let best: number | null = null;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const seg = sub(pts[i], a);
    const denom = cross(direction, seg);
    if (Math.abs(denom) < 1e-12) continue;
    const diff = sub(a, origin);
    const t = cross(diff, seg) / denom;
    const u = cross(diff, direction) / denom;
    if (t < 0 || t > maxT || u < 0 || u > 1) continue;
    if (best === null || t < best) best = t;
  }
  return best;
}

// ── indexes ──────────────────────────────────────────────────────────────────

/** Uniform hash grid over points. The support graph's node lookup runs on it. */
export class PointGrid<T> {
  private cells = new Map<number, Array<{ p: Pt; value: T }>>();
  constructor(private cell: number) {}

  private key(ix: number, iy: number): number {
    // 2^20 cells per axis is far more than any city needs at a metric cell size
    return ix * 1048576 + iy;
  }

  insert(p: Pt, value: T): void {
    const k = this.key(Math.floor(p.x / this.cell), Math.floor(p.y / this.cell));
    const bucket = this.cells.get(k);
    if (bucket) bucket.push({ p, value });
    else this.cells.set(k, [{ p, value }]);
  }

  /** Everything within `radius` of `p`, unordered. */
  near(p: Pt, radius: number): T[] {
    const reach = Math.ceil(radius / this.cell);
    const ix = Math.floor(p.x / this.cell);
    const iy = Math.floor(p.y / this.cell);
    const out: T[] = [];
    for (let dx = -reach; dx <= reach; dx++) {
      for (let dy = -reach; dy <= reach; dy++) {
        const bucket = this.cells.get(this.key(ix + dx, iy + dy));
        if (!bucket) continue;
        for (const entry of bucket) {
          if (dist(entry.p, p) <= radius) out.push(entry.value);
        }
      }
    }
    return out;
  }
}

/** Uniform hash grid over polyline segments, for the cross-section probes. */
export class SegmentGrid<T> {
  private cells = new Map<number, Array<{ id: T; a: Pt; b: Pt }>>();
  constructor(private cell: number) {}

  private key(ix: number, iy: number): number {
    return ix * 1048576 + iy;
  }

  insert(id: T, pts: Pt[]): void {
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      const minX = Math.floor(Math.min(a.x, b.x) / this.cell);
      const maxX = Math.floor(Math.max(a.x, b.x) / this.cell);
      const minY = Math.floor(Math.min(a.y, b.y) / this.cell);
      const maxY = Math.floor(Math.max(a.y, b.y) / this.cell);
      for (let ix = minX; ix <= maxX; ix++) {
        for (let iy = minY; iy <= maxY; iy++) {
          const k = this.key(ix, iy);
          const bucket = this.cells.get(k);
          if (bucket) bucket.push({ id, a, b });
          else this.cells.set(k, [{ id, a, b }]);
        }
      }
    }
  }

  /** Ids whose segments come within `radius` of `p`. */
  near(p: Pt, radius: number): Set<T> {
    const reach = Math.ceil(radius / this.cell);
    const ix = Math.floor(p.x / this.cell);
    const iy = Math.floor(p.y / this.cell);
    const out = new Set<T>();
    for (let dx = -reach; dx <= reach; dx++) {
      for (let dy = -reach; dy <= reach; dy++) {
        const bucket = this.cells.get(this.key(ix + dx, iy + dy));
        if (!bucket) continue;
        for (const entry of bucket) {
          if (out.has(entry.id)) continue;
          if (pointSegmentDistance(p, entry.a, entry.b) <= radius) out.add(entry.id);
        }
      }
    }
    return out;
  }
}

/**
 * Parallel offset of a polyline, positive to the RIGHT of travel.
 *
 * Interior vertices use the angle bisector scaled by `1/cos(θ/2)` so the offset
 * stays truly parallel through a bend; the scale is miter-limited, because a
 * hairpin would otherwise throw the vertex to infinity.
 *
 * `distance` may vary along the line: pass a function of arc-length fraction to
 * offset a ribbon that is moving between two slots.
 */
export function offsetPolyline(
  pts: Pt[],
  distance: number | ((t: number) => number),
  miterLimit = 3,
): Pt[] {
  if (pts.length < 2) return pts.slice();
  if (typeof distance === "number" && Math.abs(distance) < 1e-9) return pts.slice();
  const right = (d: Pt): Pt => ({ x: d.y, y: -d.x });
  const cum = typeof distance === "function" ? cumulative(pts) : null;
  const total = cum ? cum[cum.length - 1] : 0;
  const at = (i: number): number =>
    typeof distance === "number"
      ? distance
      : distance(total === 0 ? 0 : cum![i] / total);
  const out: Pt[] = [];

  for (let i = 0; i < pts.length; i++) {
    const before = i > 0 ? unit(sub(pts[i], pts[i - 1])) : null;
    const after = i < pts.length - 1 ? unit(sub(pts[i + 1], pts[i])) : null;
    if (!before && !after) return pts.slice();

    const d = at(i);
    if (!before || !after) {
      const along = (before ?? after)!;
      out.push(add(pts[i], mul(right(along), d)));
      continue;
    }
    const bisector = unit(add(right(before), right(after)));
    if (len(bisector) < 1e-9) {
      out.push(add(pts[i], mul(right(before), d)));
      continue;
    }
    const cosHalf = clamp(dot(bisector, right(before)), -1, 1);
    const scale = Math.abs(cosHalf) < 1e-6 ? miterLimit : Math.min(miterLimit, 1 / cosHalf);
    out.push(add(pts[i], mul(bisector, d * scale)));
  }
  return out;
}

/** Cubic Bézier sampled at `steps + 1` points, endpoints included. */
export function cubicBezier(p0: Pt, p1: Pt, p2: Pt, p3: Pt, steps: number): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - t;
    const a = u * u * u;
    const b = 3 * u * u * t;
    const c = 3 * u * t * t;
    const d = t * t * t;
    out.push({
      x: a * p0.x + b * p1.x + c * p2.x + d * p3.x,
      y: a * p0.y + b * p1.y + c * p2.y + d * p3.y,
    });
  }
  return out;
}

/**
 * Centripetal Catmull–Rom spline through every input point. Unlike Chaikin it
 * *interpolates*, so a shape built from station positions still passes through
 * its stations; centripetal parameterisation is what keeps it from overshooting
 * on the tight ones.
 */
export function catmullRom(points: Pt[], perSpan = 8): Pt[] {
  if (points.length < 3) return points.slice();
  const pts = [points[0], ...points, points[points.length - 1]];
  const out: Pt[] = [points[0]];

  for (let i = 1; i + 2 < pts.length; i++) {
    const [p0, p1, p2, p3] = [pts[i - 1], pts[i], pts[i + 1], pts[i + 2]];
    const t0 = 0;
    const t1 = t0 + Math.sqrt(dist(p0, p1)) || t0 + 1e-6;
    const t2 = t1 + Math.sqrt(dist(p1, p2)) || t1 + 1e-6;
    const t3 = t2 + Math.sqrt(dist(p2, p3)) || t2 + 1e-6;

    for (let s = 1; s <= perSpan; s++) {
      const t = t1 + ((t2 - t1) * s) / perSpan;
      const a1 = blend(p0, p1, t0, t1, t);
      const a2 = blend(p1, p2, t1, t2, t);
      const a3 = blend(p2, p3, t2, t3, t);
      const b1 = blend(a1, a2, t0, t2, t);
      const b2 = blend(a2, a3, t1, t3, t);
      out.push(blend(b1, b2, t1, t2, t));
    }
  }
  return dedupe(out, 1e-3);
}

function blend(a: Pt, b: Pt, ta: number, tb: number, t: number): Pt {
  const span = tb - ta;
  if (Math.abs(span) < 1e-12) return a;
  const f = (t - ta) / span;
  return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f };
}

/**
 * Round every interior corner of a polyline with a fixed-radius arc, cutting
 * back at most half of each adjacent segment.
 *
 * Used to synthesize plausible track from station positions. An interpolating
 * spline is the obvious alternative and the wrong one: its shape depends on the
 * points *beyond* each span, so two lines sharing a corridor but terminating at
 * different stations get measurably different geometry along track they
 * genuinely share. Rounding is local — two lines agree wherever their station
 * sequences agree.
 */
export function roundCorners(pts: Pt[], radius: number, perCorner = 8): Pt[] {
  if (pts.length < 3) return pts.slice();
  const out: Pt[] = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const before = sub(pts[i - 1], pts[i]);
    const after = sub(pts[i + 1], pts[i]);
    const cut = Math.min(radius, len(before) / 2, len(after) / 2);
    if (cut < 1) {
      out.push(pts[i]);
      continue;
    }
    const a = add(pts[i], mul(unit(before), cut));
    const b = add(pts[i], mul(unit(after), cut));
    out.push(a);
    for (let s = 1; s < perCorner; s++) {
      const t = s / perCorner;
      const u = 1 - t;
      out.push({
        x: u * u * a.x + 2 * u * t * pts[i].x + t * t * b.x,
        y: u * u * a.y + 2 * u * t * pts[i].y + t * t * b.y,
      });
    }
    out.push(b);
  }
  out.push(pts[pts.length - 1]);
  return dedupe(out, 1e-3);
}

/**
 * A polyline with its segments in a grid, so the cross-section probes are local
 * rather than a scan of the whole shape. The refinement casts one probe per
 * vertex per iteration per member; without the index that is the whole build.
 */
export class PolylineIndex {
  private grid: SegmentGrid<number>;
  private cum: number[];
  constructor(
    readonly pts: Pt[],
    cell = 50,
  ) {
    this.grid = new SegmentGrid<number>(cell);
    for (let i = 1; i < pts.length; i++) this.grid.insert(i, [pts[i - 1], pts[i]]);
    this.cum = cumulative(pts);
  }

  /**
   * Nearest point within `reach`, with its arc-length position — the indexed
   * form of `projectOnPolyline`, which the map-match calls once per probe per
   * candidate edge per step.
   */
  project(p: Pt, reach: number): { distance: number; along: number } | null {
    let best: { distance: number; along: number } | null = null;
    for (const i of this.grid.near(p, reach)) {
      const a = this.pts[i - 1];
      const ab = sub(this.pts[i], a);
      const l2 = dot(ab, ab);
      const t = l2 < 1e-12 ? 0 : clamp(dot(sub(p, a), ab) / l2, 0, 1);
      const q = add(a, mul(ab, t));
      const d = dist(p, q);
      if (!best || d < best.distance) {
        best = { distance: d, along: this.cum[i - 1] + t * Math.sqrt(l2) };
      }
    }
    return best;
  }

  /** Distance to the first crossing of `origin + t·direction`, t in [0, maxT]. */
  rayHit(origin: Pt, direction: Pt, maxT: number): number | null {
    let best: number | null = null;
    for (const i of this.grid.near(origin, maxT)) {
      const a = this.pts[i - 1];
      const seg = sub(this.pts[i], a);
      const denom = cross(direction, seg);
      if (Math.abs(denom) < 1e-12) continue;
      const diff = sub(a, origin);
      const t = cross(diff, seg) / denom;
      const u = cross(diff, direction) / denom;
      if (t < 0 || t > maxT || u < 0 || u > 1) continue;
      if (best === null || t < best) best = t;
    }
    return best;
  }
}
