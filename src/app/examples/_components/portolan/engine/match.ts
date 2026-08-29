/**
 * Stage 4: BERTH — route attribution.
 *
 * Line labels already ride along during support-graph construction, but what
 * they accumulate is a union: a round re-inserts edges rather than patterns, and
 * a merge unions whatever met there. So every label is re-derived here by
 * map-matching each original pattern back onto the graph — portolan's greedy
 * walk with lookahead, whose cost is mean shape-to-centreline distance plus
 * heading agreement. (pfaedle solves the same problem with an HMM; greedy is
 * enough once the candidate graph is a clean bundle graph rather than raw OSM.)
 *
 * The walk is also what makes ORDER possible: a pattern's path through a node
 * *is* the turn restriction — the pair of edges its colour actually continues
 * between, rather than every pair that happens to meet there.
 */

import {
  PolylineIndex,
  angleBetween,
  dist,
  polylineLength,
  resampleByStep,
  sliceByLength,
  sub,
  tangentAtLength,
  type Pt,
} from "./geo";
import type { LinePath, SupportEdge, SupportGraph, SupportParams } from "./support";

export type MatchStep = {
  edge: number;
  /** true when the pattern travels the edge along its storage frame (from → to) */
  forward: boolean;
};

export type MatchedPath = {
  path: LinePath;
  steps: MatchStep[];
  /** fraction of the pattern's length the walk covered */
  coverage: number;
};

const MAX_STEPS = 4000;

/**
 * How far ahead a step is scored. Portolan walks with ~100 m of lookahead, and
 * the reason is exactly this: a junction leaves short edges behind, and a 7 m
 * shard sitting on the route scores a near-zero mean distance whatever it leads
 * to. Scored over a fixed 100 m of walk instead, a shard is judged by where it
 * goes.
 */
const LOOKAHEAD_M = 100;

function orientedFrom(edge: SupportEdge, nodeId: number): Pt[] {
  return edge.from === nodeId ? edge.pts : [...edge.pts].reverse();
}

function otherEnd(edge: SupportEdge, nodeId: number): number {
  return edge.from === nodeId ? edge.to : edge.from;
}

function nearestNode(g: SupportGraph, p: Pt, within: number): number | null {
  let best: number | null = null;
  let bestD = within;
  for (const node of g.nodes.values()) {
    const d = dist(node.p, p);
    if (d < bestD) {
      best = node.id;
      bestD = d;
    }
  }
  return best;
}

/** Greedy walk of one pattern across the support graph. */
export function matchPath(
  g: SupportGraph,
  path: LinePath,
  params: SupportParams,
  index = new PolylineIndex(path.pts),
): MatchedPath {
  const total = polylineLength(path.pts);
  const tolerance = params.mergeM * 2.5;
  const start = nearestNode(g, path.pts[0], params.mergeM * 4);
  if (start === null || total === 0) return { path, steps: [], coverage: 0 };

  const steps: MatchStep[] = [];
  const visited = new Set<string>();
  let node = start;
  let progress = 0;
  let previousEdge = -1;

  for (let n = 0; n < MAX_STEPS; n++) {
    if (progress >= total - params.mergeM) break;
    const current = g.nodes.get(node);
    if (!current) break;

    let bestEdge: SupportEdge | null = null;
    let bestCost = Infinity;
    let bestAlong = progress;
    const probeStep = Math.max(params.sampleM, 20);

    /** Mean/worst distance from a run of probes to the pattern, and how far along it reaches. */
    const score = (probes: Pt[]): { mean: number; worst: number; along: number } | null => {
      if (probes.length === 0) return null;
      let sum = 0;
      let worst = 0;
      let along = progress;
      for (const probe of probes) {
        const hit = index.project(probe, tolerance * 2);
        if (!hit) return null;
        sum += hit.distance;
        worst = Math.max(worst, hit.distance);
        along = Math.max(along, hit.along);
      }
      return { mean: sum / probes.length, worst, along };
    };

    for (const eid of current.edges) {
      if (eid === previousEdge) continue;
      const edge = g.edges.get(eid);
      if (!edge || edge.pts.length < 2) continue;
      if (visited.has(`${eid}|${node}`)) continue;

      const outward = orientedFrom(edge, node);
      const own = score(resampleByStep(outward, probeStep));
      if (!own) continue;
      if (own.mean > tolerance || own.worst > tolerance * 2) continue;
      if (own.along <= progress + 1) continue;

      // extend the score through the next edge until the lookahead is spent
      const ownLength = polylineLength(outward);
      let mean = own.mean;
      if (ownLength < LOOKAHEAD_M && total - progress > LOOKAHEAD_M) {
        const far = otherEnd(edge, node);
        let bestNext: number | null = null;
        for (const nextId of g.nodes.get(far)?.edges ?? []) {
          if (nextId === eid) continue;
          const next = g.edges.get(nextId);
          if (!next || next.pts.length < 2) continue;
          const ahead = orientedFrom(next, far);
          const budget = Math.min(LOOKAHEAD_M - ownLength, polylineLength(ahead));
          const beyond = score(resampleByStep(sliceByLength(ahead, 0, budget), probeStep));
          if (beyond && (bestNext === null || beyond.mean < bestNext)) bestNext = beyond.mean;
        }
        // nowhere to go, or nowhere that follows the pattern: the rest of the
        // lookahead scores as a miss, so a shard into a dead end cannot win
        const share = ownLength / LOOKAHEAD_M;
        mean = own.mean * share + (bestNext ?? tolerance) * (1 - share);
      }

      const edgeHeading = sub(outward[1], outward[0]);
      const pathHeading = tangentAtLength(path.pts, Math.min(progress + 1, total));
      const turn = angleBetween(edgeHeading, pathHeading);
      // heading agreement in metres, so it trades against the distance term
      const cost = mean + params.mergeM * (1 - Math.cos(turn));
      if (cost < bestCost) {
        bestCost = cost;
        bestEdge = edge;
        bestAlong = own.along;
      }
    }

    if (!bestEdge) break;
    steps.push({ edge: bestEdge.id, forward: bestEdge.from === node });
    visited.add(`${bestEdge.id}|${node}`);
    previousEdge = bestEdge.id;
    node = otherEnd(bestEdge, node);
    progress = bestAlong;
  }

  return { path, steps, coverage: total === 0 ? 0 : Math.min(1, progress / total) };
}

/** Drop everything no pattern actually rides, then re-contract what is left. */
function prune(
  g: SupportGraph,
  matched: MatchedPath[],
  contract: (g: SupportGraph) => void,
): void {
  for (const edge of g.edges.values()) {
    edge.keys = new Set();
    edge.patterns = new Set();
  }
  for (const { path, steps } of matched) {
    for (const step of steps) {
      const edge = g.edges.get(step.edge);
      if (!edge) continue;
      edge.keys.add(path.key);
      edge.patterns.add(path.id);
    }
  }
  for (const edge of [...g.edges.values()]) {
    if (edge.patterns.size > 0) continue;
    g.nodes.get(edge.from)?.edges.delete(edge.id);
    g.nodes.get(edge.to)?.edges.delete(edge.id);
    g.edges.delete(edge.id);
  }
  for (const node of [...g.nodes.values()]) {
    if (node.edges.size === 0) g.nodes.delete(node.id);
  }
  contract(g);
}

/**
 * Attribute, prune, re-contract, then attribute again — the second walk is the
 * one whose steps are returned, because contraction rewrites edge ids.
 */
export function attribute(
  g: SupportGraph,
  paths: LinePath[],
  params: SupportParams,
  contract: (g: SupportGraph) => void,
): MatchedPath[] {
  const indexes = new Map(paths.map((path) => [path.id, new PolylineIndex(path.pts)]));
  const first = paths.map((path) => matchPath(g, path, params, indexes.get(path.id)));
  prune(g, first, contract);
  const second = paths.map((path) => matchPath(g, path, params, indexes.get(path.id)));
  // labels once more: contraction unioned the key sets of everything it joined
  for (const edge of g.edges.values()) {
    edge.keys = new Set();
    edge.patterns = new Set();
  }
  for (const { path, steps } of second) {
    for (const step of steps) {
      const edge = g.edges.get(step.edge);
      if (!edge) continue;
      edge.keys.add(path.key);
      edge.patterns.add(path.id);
    }
  }
  return second;
}

/**
 * The next construction round's input: every line, re-cut to the walk it takes
 * across the graph just built. A line whose walk did not cover it keeps its
 * original shape — a partial walk would delete the part that was not matched.
 */
export function respine(
  graph: SupportGraph,
  paths: LinePath[],
  params: SupportParams,
): LinePath[] {
  return paths.map((path) => {
    const walk = matchPath(graph, path, params);

    if (walk.coverage < 0.9 || walk.steps.length === 0) return path;
    const pts: Pt[] = [];
    for (const step of walk.steps) {
      const edge = graph.edges.get(step.edge);
      if (!edge) continue;
      const segment = step.forward ? edge.pts : [...edge.pts].reverse();
      for (const p of segment) {
        const last = pts[pts.length - 1];
        if (!last || dist(last, p) > 1e-6) pts.push(p);
      }
    }
    return pts.length < 2 ? path : { ...path, pts };
  });
}
