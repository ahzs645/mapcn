/**
 * Geometry primitives for the transitive layout engine.
 *
 * Everything in the engine works in **spherical-mercator metres** with y
 * pointing north, the same space transitive.js calls "world" coordinates
 * (`sm.forward`). Two properties make this the right frame:
 *
 *   - angles and perpendicular offsets are Euclidean, so the octolinear angle
 *     constraint and the alignment bundling are exact rather than approximate;
 *   - metres-per-pixel is `156543.034 / 2^zoom` at *every* latitude, so a
 *     pixel-denominated quantity (lane offset, corner radius) converts to
 *     metres with no latitude fudge.
 *
 * Ports of `lib/util/index.js` keep their upstream names so the two codebases
 * can be diffed side by side.
 */

export type LngLat = [number, number];
export type Vec = { x: number; y: number };

const EARTH_RADIUS = 6378137;
const HALF_CIRCUMFERENCE = Math.PI * EARTH_RADIUS;
const TOLERANCE = 0.000001;

/** lng/lat → spherical-mercator metres (y up). */
export function forward([lon, lat]: LngLat): Vec {
  const clamped = Math.max(-89.99, Math.min(89.99, lat));
  return {
    x: (lon * HALF_CIRCUMFERENCE) / 180,
    y:
      (Math.log(Math.tan(((90 + clamped) * Math.PI) / 360)) * EARTH_RADIUS),
  };
}

/** spherical-mercator metres → lng/lat. */
export function inverse(p: Vec): LngLat {
  return [
    (p.x * 180) / HALF_CIRCUMFERENCE,
    (Math.atan(Math.exp(p.y / EARTH_RADIUS)) * 360) / Math.PI - 90,
  ];
}

/**
 * Mercator metres per screen pixel at a MapLibre zoom. Latitude-independent —
 * that is the whole reason the engine works in mercator metres.
 */
export function metresPerPixel(zoom: number): number {
  return 156543.03392804097 / 2 ** zoom;
}

export function fuzzyEquals(a: number, b: number, tol = TOLERANCE): boolean {
  return Math.abs(a - b) < tol;
}

export function distance(x1: number, y1: number, x2: number, y2: number): number {
  return Math.sqrt((x2 - x1) * (x2 - x1) + (y2 - y1) * (y2 - y1));
}

export function ccwRaw(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): number {
  return (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
}

/** +1 counter-clockwise, -1 clockwise, 0 collinear. */
export function ccw(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): number {
  const raw = ccwRaw(ax, ay, bx, by, cx, cy);
  return raw === 0 ? 0 : raw / Math.abs(raw);
}

export function getRadiusFromAngleChord(angleR: number, chordLen: number): number {
  return chordLen / 2 / Math.sin(angleR / 2);
}

/** Interior angle at B of the path A→B→C, in radians. Port of `util.angleFromThreePoints`. */
export function angleFromThreePoints(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): number {
  const c = distance(ax, ay, bx, by);
  const a = distance(bx, by, cx, cy);
  const b = distance(ax, ay, cx, cy);
  return Math.acos((a * a + c * c - b * b) / (2 * a * c));
}

/** atan2 variant matching transitive's `getVectorAngle` exactly. */
export function getVectorAngle(x: number, y: number): number {
  let t = Math.atan(y / x);
  if (x < 0 && t <= 0) t += Math.PI;
  else if (x < 0 && t >= 0) t -= Math.PI;
  return t;
}

export function rayIntersection(
  ax: number,
  ay: number,
  avx: number,
  avy: number,
  bx: number,
  by: number,
  bvx: number,
  bvy: number,
): { intersect: boolean; u: number; v: number } {
  const denom = bvx * avy - bvy * avx;
  const u = ((by - ay) * bvx - (bx - ax) * bvy) / denom;
  const v = ((by - ay) * avx - (bx - ax) * avy) / denom;
  return { intersect: u > -TOLERANCE && v > -TOLERANCE, u, v };
}

export function lineIntersection(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  x4: number,
  y4: number,
): { intersect: boolean; x?: number; y?: number } {
  const d = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4);
  if (d === 0) return { intersect: false };
  return {
    intersect: true,
    x: ((x1 * y2 - y1 * x2) * (x3 - x4) - (x1 - x2) * (x3 * y4 - y3 * x4)) / d,
    y: ((x1 * y2 - y1 * x2) * (y3 - y4) - (y1 - y2) * (x3 * y4 - y3 * x4)) / d,
  };
}

/** Is the vector projected into the positive xy quadrant? (bundle sign convention) */
export function isOutwardVector(v: Vec): boolean {
  return !fuzzyEquals(v.x, 0) ? v.x > 0 : v.y > 0;
}

export function normalizeVector(v: Vec): Vec {
  const d = Math.sqrt(v.x * v.x + v.y * v.y) || 1;
  return { x: v.x / d, y: v.y / d };
}

export function rotateVector(v: Vec, theta: number): Vec {
  return {
    x: v.x * Math.cos(theta) - v.y * Math.sin(theta),
    y: v.x * Math.sin(theta) + v.y * Math.cos(theta),
  };
}

export function negateVector(v: Vec): Vec {
  return { x: -v.x, y: -v.y };
}

/**
 * Point at fraction `t` along a circular arc from (x1,y1) to (x2,y2) of radius
 * `r` sweeping `theta` radians. Port of `util.pointAlongArc`.
 */
export function pointAlongArc(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  r: number,
  theta: number,
  ccwSign: number,
  t: number,
): Vec {
  const s = ccwSign === 0 ? 1 : Math.abs(ccwSign) / ccwSign;
  const rot = Math.PI / 2 - Math.abs(theta) / 2;
  const vectToCenter = normalizeVector(
    rotateVector({ x: x2 - x1, y: y2 - y1 }, s * rot),
  );
  const cx = x1 + r * vectToCenter.x;
  const cy = y1 + r * vectToCenter.y;
  const vectFromCenter = normalizeVector(
    rotateVector(negateVector(vectToCenter), Math.abs(theta) * t * s),
  );
  return { x: cx + r * vectFromCenter.x, y: cy + r * vectFromCenter.y };
}

/** Cumulative arc length of a polyline. */
export function cumulativeLengths(points: Vec[]): number[] {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(
      cum[i - 1] + distance(points[i - 1].x, points[i - 1].y, points[i].x, points[i].y),
    );
  }
  return cum;
}

/**
 * Resample a polyline to exactly `count` points, evenly spaced by arc length.
 * Used to give the schematic and geographic renderings of one edge a common
 * parameterisation so they can be morphed point-for-point — the endpoints of
 * both always land on the same stops, so anchoring is exact.
 */
export function resample(points: Vec[], count: number): Vec[] {
  if (points.length === 0) return [];
  if (points.length === 1) return new Array(count).fill(points[0]);
  const cum = cumulativeLengths(points);
  const total = cum[cum.length - 1];
  if (total === 0) return new Array(count).fill(points[0]);

  const out: Vec[] = [];
  let seg = 1;
  for (let i = 0; i < count; i++) {
    const target = (total * i) / (count - 1);
    while (seg < cum.length - 1 && cum[seg] < target) seg++;
    const segLen = cum[seg] - cum[seg - 1];
    const f = segLen === 0 ? 0 : (target - cum[seg - 1]) / segLen;
    out.push({
      x: points[seg - 1].x + (points[seg].x - points[seg - 1].x) * f,
      y: points[seg - 1].y + (points[seg].y - points[seg - 1].y) * f,
    });
  }
  return out;
}
