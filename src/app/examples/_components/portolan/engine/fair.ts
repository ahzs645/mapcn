/**
 * Stage 6: FAIR — junction fairing, and the geometry that actually gets drawn.
 *
 * Every edge is cut back from its junctions by a node front; the body between
 * the cuts is emitted once per colour as a steady ribbon at that colour's slot
 * offset; and each node reconnects every continuing colour between its two slot
 * positions with a G1 transition. A colour that *terminates* at a node keeps its
 * offset all the way to the node — a steady stub, never a collapse onto the
 * centreline.
 *
 * What this stage emits is portolan's own contract (see `../contract.ts`):
 * every segment is a centreline **without** its offset, plus that offset in
 * pixels. Resolving it into coordinates is the renderer's job, and the one
 * place upstream needs its MapLibre fork.
 *
 * Where this deviates from upstream: portolan emits one copy of the network per
 * zoom band, four bands wide. Because the renderer here bakes rather than eases
 * in a shader it has to rebuild on a zoom change anyway, so the node front, the
 * slot pitch and the fillet radius are denominated in pixels and scaled
 * continuously — the same schedule as `fairBands`, without the steps.
 */

import {
  add,
  angleBetween,
  cubicBezier,
  dist,
  len,
  mul,
  polylineLength,
  sliceByLength,
  sub,
  tangentAtLength,
  unit,
  type Pt,
} from "./geo";
import type { Continuation, Ordering } from "./order";
import type { SupportGraph } from "./support";

export type FairParams = {
  /** slot pitch in px at reference zoom (portolan: fair_gap_px = 4) */
  gapPx: number;
  /** drawn stroke width in px */
  widthPx: number;
  /** node-front half-size in px (portolan: fair_cut_base = 60 m at z15 ≈ 32 px) */
  cutPx: number;
  /** never cut below this (portolan: MinShortCut = 12 m ≈ 6.5 px) */
  minCutPx: number;
  /** approach turn beyond which the cut shrinks (portolan: fair_max_turn = 30°) */
  maxTurnDeg: number;
  /** a cut never eats more than this share of its edge */
  maxCutFraction: number;
};

export const DEFAULT_FAIR: FairParams = {
  gapPx: 5,
  widthPx: 4,
  cutPx: 32,
  minCutPx: 6.5,
  maxTurnDeg: 30,
  maxCutFraction: 0.38,
};

/**
 * A contract segment before it leaves the metric frame: `pts` is the centreline
 * in frame metres, and the offsets are in pixels, exactly as emitted.
 */
export type RibbonSegment = {
  id: string;
  kind: "steady" | "transition";
  key: string;
  edge: number | null;
  node: number | null;
  slot: number;
  slotCount: number;
  offsetPx: number;
  offFromPx: number;
  offToPx: number;
  pts: Pt[];
};

/**
 * Zoom scaling. Portolan's four bands ({15+, 1×}, {14–15, 0.8×}, {13–14, 0.65×},
 * {<13, 0.5×}) exist to keep a shrinking map legible; because we rebuild per
 * zoom rather than per band, the same schedule is interpolated instead of
 * stepped, which removes the visible pop at each band edge.
 */
export function zoomScale(zoom: number): number {
  const stops: Array<[number, number]> = [
    [12.5, 0.5],
    [13.5, 0.65],
    [14.5, 0.8],
    [15.5, 1],
  ];
  if (zoom <= stops[0][0]) return stops[0][1];
  if (zoom >= stops[stops.length - 1][0]) return stops[stops.length - 1][1];
  for (let i = 1; i < stops.length; i++) {
    if (zoom <= stops[i][0]) {
      const [z0, s0] = stops[i - 1];
      const [z1, s1] = stops[i];
      return s0 + ((s1 - s0) * (zoom - z0)) / (z1 - z0);
    }
  }
  return 1;
}

type BodyEnd = { at: Pt; dir: Pt };

type Body = {
  key: string;
  slot: number;
  slotCount: number;
  /** storage-frame offset in px */
  offsetPx: number;
  pts: Pt[];
  /** endpoints with their storage-frame tangents, for the transitions */
  start: BodyEnd;
  end: BodyEnd;
};

/** Signed storage-frame offset of a slot, in whatever unit `gap` is given in. */
export function slotOffset(slot: number, count: number, gap: number): number {
  return (slot - (count - 1) / 2) * gap;
}

/**
 * The node front on one side of an edge. A fillet may only replace a
 * near-straight approach, so an approach that already turns more than
 * `maxTurnDeg` shrinks its cut proportionally — never synthesize across a real
 * curve.
 */
function cutLength(outward: Pt[], nominal: number, params: FairParams, mpp: number): number {
  const total = polylineLength(outward);
  let cut = Math.min(nominal, total * params.maxCutFraction);
  const turn = angleBetween(tangentAtLength(outward, 0), tangentAtLength(outward, cut));
  const maxTurn = (params.maxTurnDeg * Math.PI) / 180;
  if (turn > maxTurn) cut *= maxTurn / turn;
  return Math.max(Math.min(params.minCutPx * mpp, total * params.maxCutFraction), cut);
}

export type FairResult = {
  segments: RibbonSegment[];
  /** slot pitch at this zoom, in px and in metres — stations span the bundle */
  gapPx: number;
  gapM: number;
  widthPx: number;
};

export function fair(
  graph: SupportGraph,
  ordering: Ordering,
  metresPerPixel: number,
  zoom: number,
  params: FairParams = DEFAULT_FAIR,
): FairResult {
  const scale = zoomScale(zoom);
  const gapPx = params.gapPx * scale;
  const gapM = gapPx * metresPerPixel;
  const nominalCut = params.cutPx * scale * metresPerPixel;
  const fillet = Math.max(gapM, nominalCut * 0.5);

  // which colours continue through which node, so a cut is made only where a
  // transition will actually be drawn
  const continues = new Map<string, Continuation[]>();
  const flag = (edge: number, node: number, key: string, c: Continuation) => {
    const id = `${edge}|${node}|${key}`;
    const list = continues.get(id);
    if (list) list.push(c);
    else continues.set(id, [c]);
  };
  for (const c of ordering.continuations) {
    flag(c.inEdge, c.node, c.key, c);
    flag(c.outEdge, c.node, c.key, c);
  }

  const segments: RibbonSegment[] = [];
  const bodies = new Map<string, Body>();

  for (const edge of graph.edges.values()) {
    const order = ordering.slots.get(edge.id) ?? [...edge.keys].sort();
    if (order.length === 0 || edge.pts.length < 2) continue;
    const total = polylineLength(edge.pts);
    const forward = edge.pts;
    const backward = [...edge.pts].reverse();

    order.forEach((key, slot) => {
      const cutFrom = continues.has(`${edge.id}|${edge.from}|${key}`)
        ? cutLength(forward, nominalCut, params, metresPerPixel)
        : 0;
      const cutTo = continues.has(`${edge.id}|${edge.to}|${key}`)
        ? cutLength(backward, nominalCut, params, metresPerPixel)
        : 0;
      if (cutFrom + cutTo >= total) return;

      const core = sliceByLength(forward, cutFrom, total - cutTo);
      if (core.length < 2) return;
      const offsetPx = slotOffset(slot, order.length, gapPx);
      const body: Body = {
        key,
        slot,
        slotCount: order.length,
        offsetPx,
        pts: core,
        start: { at: core[0], dir: tangentAtLength(core, 0) },
        end: {
          at: core[core.length - 1],
          dir: tangentAtLength(core, polylineLength(core)),
        },
      };
      bodies.set(`${edge.id}|${key}`, body);
      segments.push({
        id: `b-${edge.id}-${key}`,
        kind: "steady",
        key,
        edge: edge.id,
        node: null,
        slot,
        slotCount: order.length,
        offsetPx,
        offFromPx: offsetPx,
        offToPx: offsetPx,
        pts: core,
      });
    });
  }

  // transitions: tail → head through the junction, G1 at both seams
  const drawn = new Set<string>();
  for (const c of ordering.continuations) {
    const id = `${c.node}|${c.key}|${c.inEdge}|${c.outEdge}`;
    const mirror = `${c.node}|${c.key}|${c.outEdge}|${c.inEdge}`;
    if (drawn.has(id) || drawn.has(mirror)) continue;
    const from = bodies.get(`${c.inEdge}|${c.key}`);
    const to = bodies.get(`${c.outEdge}|${c.key}`);
    const inEdge = graph.edges.get(c.inEdge);
    const outEdge = graph.edges.get(c.outEdge);
    if (!from || !to || !inEdge || !outEdge) continue;
    drawn.add(id);

    // A transition runs in TRAVEL order, and an offset is measured to the right
    // of the geometry it belongs to. Where travel runs against an edge's stored
    // orientation the sides swap, so the offset carried into the transition
    // flips sign — which is what puts its seam exactly on the body's endpoint.
    const leaveForward = inEdge.to === c.node;
    const enterForward = outEdge.from === c.node;
    const leave = leaveForward
      ? { at: from.end.at, dir: from.end.dir }
      : { at: from.start.at, dir: mul(from.start.dir, -1) };
    const enter = enterForward
      ? { at: to.start.at, dir: to.start.dir }
      : { at: to.end.at, dir: mul(to.end.dir, -1) };

    const pts = transition(leave, enter, fillet);
    if (pts.length < 2) continue;
    const offFromPx = (leaveForward ? 1 : -1) * from.offsetPx;
    const offToPx = (enterForward ? 1 : -1) * to.offsetPx;
    segments.push({
      id: `t-${c.node}-${c.key}-${c.inEdge}-${c.outEdge}`,
      kind: "transition",
      key: c.key,
      edge: null,
      node: c.node,
      slot: from.slot,
      slotCount: from.slotCount,
      offsetPx: offFromPx,
      offFromPx,
      offToPx,
      pts,
    });
  }

  return { segments, gapPx, gapM, widthPx: params.widthPx * scale };
}

/**
 * One junction connection. The control arms follow each side's tangent, so the
 * seams are G1 — the ribbon leaves and rejoins its edge with no visible kink —
 * and each arm is **alignment-clamped**: an arm whose tangent opposes the chord
 * loops the curve into a hook, which is the failure the upstream stage names
 * explicitly, so it is shortened instead.
 */
function transition(leave: BodyEnd, enter: BodyEnd, fillet: number): Pt[] {
  const chord = sub(enter.at, leave.at);
  const span = len(chord);
  if (span < 1e-6) return [leave.at, enter.at];
  const direction = unit(chord);

  const arm = (tangent: Pt, towards: Pt): number => {
    const alignment = tangent.x * towards.x + tangent.y * towards.y;
    const nominal = Math.min(span * 0.45, Math.max(fillet, span * 0.2));
    // opposing tangent ⇒ collapse the arm rather than loop the curve
    return alignment <= 0 ? span * 0.12 : nominal * (0.35 + 0.65 * alignment);
  };

  const p1 = add(leave.at, mul(leave.dir, arm(leave.dir, direction)));
  const p2 = sub(enter.at, mul(enter.dir, arm(enter.dir, mul(direction, -1))));
  const steps = Math.max(6, Math.min(24, Math.round(span / 4)));
  return cubicBezier(leave.at, p1, p2, enter.at, steps);
}

/** Diagnostic: the sharpest turn anywhere in a set of polylines, in degrees. */
export function maxTurnDegrees(segments: Array<{ pts: Pt[] }>): number {
  let worst = 0;
  for (const segment of segments) {
    for (let i = 1; i + 1 < segment.pts.length; i++) {
      const a = sub(segment.pts[i], segment.pts[i - 1]);
      const b = sub(segment.pts[i + 1], segment.pts[i]);
      if (dist(segment.pts[i], segment.pts[i - 1]) < 0.5) continue;
      worst = Math.max(worst, (angleBetween(a, b) * 180) / Math.PI);
    }
  }
  return worst;
}
