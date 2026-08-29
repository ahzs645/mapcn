/**
 * Stage 5: ORDER — line ordering (LOOM-lite).
 *
 * Each edge is a ribbon of slots; which colour rides which slot decides how many
 * lines cross each other at the junctions. Minimising that is LOOM's core
 * problem (Bast, Brosi & Storandt) and is NP-hard in general, so portolan ships
 * a LOOM-lite: seed by angular destination at each node, then hill-climb with an
 * exhaustive permutation search per edge — every edge on a colour-trunked system
 * carries a handful of groups, so its permutations are cheap to enumerate.
 *
 * Two invariants carried over from the upstream stage:
 *   - the objective is counted in each edge's **travel frame**; storage order
 *     mirrors when an edge is walked against its orientation, and the mirror is
 *     applied through `travelPos`, never re-derived at the call site;
 *   - slot order must stay stable along a chain — which falls out of the same
 *     objective, since a degree-2 node counts an inversion like any other.
 */

import { cross, dot, sub, tangentAtLength, unit, type Pt } from "./geo";
import type { SupportGraph } from "./support";
import type { MatchedPath } from "./match";

/** One colour continuing through one node, from one edge to another. */
export type Continuation = {
  node: number;
  key: string;
  inEdge: number;
  outEdge: number;
};

export type Ordering = {
  /** edge id → trunk keys, left→right in the edge's STORAGE (from → to) frame */
  slots: Map<number, string[]>;
  continuations: Continuation[];
  crossings: number;
};

function commonNode(
  graph: SupportGraph,
  a: number,
  b: number,
  forwardA: boolean,
): number | null {
  const ea = graph.edges.get(a);
  const eb = graph.edges.get(b);
  if (!ea || !eb) return null;
  const exit = forwardA ? ea.to : ea.from;
  return exit === eb.from || exit === eb.to ? exit : null;
}

export function continuationsOf(
  graph: SupportGraph,
  matched: MatchedPath[],
): Continuation[] {
  const seen = new Set<string>();
  const out: Continuation[] = [];
  for (const { path, steps } of matched) {
    for (let i = 0; i + 1 < steps.length; i++) {
      const node = commonNode(graph, steps[i].edge, steps[i + 1].edge, steps[i].forward);
      if (node === null) continue;
      const id = `${node}|${path.key}|${steps[i].edge}|${steps[i + 1].edge}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ node, key: path.key, inEdge: steps[i].edge, outEdge: steps[i + 1].edge });
    }
  }
  return out;
}

/** Outward unit tangent of an edge standing at `node`, sampled `window` out. */
function outwardTangent(
  graph: SupportGraph,
  edgeId: number,
  node: number,
  window = 40,
): Pt {
  const edge = graph.edges.get(edgeId);
  if (!edge || edge.pts.length < 2) return { x: 1, y: 0 };
  const pts = edge.from === node ? edge.pts : [...edge.pts].reverse();
  return tangentAtLength(pts, Math.min(window, 1e9));
}

/** Signed turn from `from` to `to`; positive is a left turn in a north-up frame. */
function signedTurn(from: Pt, to: Pt): number {
  return Math.atan2(cross(from, to), dot(from, to));
}

/**
 * A colour's position across the ribbon in the TRAVEL frame — larger is further
 * right. `storage` is true when travel runs with the edge's stored orientation.
 */
function travelPos(order: string[], key: string, storage: boolean): number {
  const i = order.indexOf(key);
  if (i < 0) return -1;
  return storage ? i : order.length - 1 - i;
}

function pairCost(
  graph: SupportGraph,
  slots: Map<number, string[]>,
  node: number,
  a: Continuation,
  b: Continuation,
): number {
  if (a.key === b.key) return 0;

  if (a.inEdge === b.inEdge && a.outEdge === b.outEdge) {
    // both colours run the same way through the node: their order must hold
    const into = slots.get(a.inEdge);
    const outOf = slots.get(a.outEdge);
    if (!into || !outOf) return 0;
    const inStorage = graph.edges.get(a.inEdge)!.to === node;
    const outStorage = graph.edges.get(a.outEdge)!.from === node;
    const da = travelPos(into, a.key, inStorage) - travelPos(into, b.key, inStorage);
    const db = travelPos(outOf, a.key, outStorage) - travelPos(outOf, b.key, outStorage);
    return da * db < 0 ? 1 : 0;
  }

  if (a.inEdge === b.inEdge) {
    // a split: the colour taking the more-leftward branch belongs on the left
    const into = slots.get(a.inEdge);
    if (!into) return 0;
    const inStorage = graph.edges.get(a.inEdge)!.to === node;
    const travel = unit(sub({ x: 0, y: 0 }, outwardTangent(graph, a.inEdge, node)));
    const turnA = signedTurn(travel, outwardTangent(graph, a.outEdge, node));
    const turnB = signedTurn(travel, outwardTangent(graph, b.outEdge, node));
    if (Math.abs(turnA - turnB) < 1e-6) return 0;
    const order = travelPos(into, a.key, inStorage) - travelPos(into, b.key, inStorage);
    // more left (larger turn) must sit at the smaller travel position
    return (turnA - turnB) * order > 0 ? 1 : 0;
  }

  if (a.outEdge === b.outEdge) {
    // a merge: the mirror of a split, seen travelling backwards out of the node
    const outOf = slots.get(a.outEdge);
    if (!outOf) return 0;
    const outStorage = graph.edges.get(a.outEdge)!.from === node;
    const travel = unit(sub({ x: 0, y: 0 }, outwardTangent(graph, a.outEdge, node)));
    const turnA = signedTurn(travel, outwardTangent(graph, a.inEdge, node));
    const turnB = signedTurn(travel, outwardTangent(graph, b.inEdge, node));
    if (Math.abs(turnA - turnB) < 1e-6) return 0;
    // reversed travel mirrors the frame, so compare with the storage sense flipped
    const order =
      travelPos(outOf, a.key, !outStorage) - travelPos(outOf, b.key, !outStorage);
    return (turnA - turnB) * order > 0 ? 1 : 0;
  }

  return 0;
}

function nodeCost(
  graph: SupportGraph,
  slots: Map<number, string[]>,
  byNode: Map<number, Continuation[]>,
  node: number,
): number {
  const list = byNode.get(node);
  if (!list || list.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      total += pairCost(graph, slots, node, list[i], list[j]);
    }
  }
  return total;
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const tail of permutations(rest)) out.push([items[i], ...tail]);
  }
  return out;
}

const EXHAUSTIVE_MAX = 6; // 720 permutations — well inside a frame budget

/**
 * Restarts. Descending one edge at a time gets stuck wherever the fix needs two
 * edges to move together — a trunk that wants its middle and outer colours
 * swapped only pays off once the branch it feeds swaps too, and either move
 * alone costs exactly as much as it saves. Restarting from shuffled orders
 * walks out of those plateaus; the shuffle is seeded, so a feed always produces
 * the same map.
 */
const RESTARTS = 24;

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function orderNetwork(
  graph: SupportGraph,
  matched: MatchedPath[],
  maxPasses = 12,
): Ordering {
  const continuations = continuationsOf(graph, matched);
  const byNode = new Map<number, Continuation[]>();
  for (const c of continuations) {
    const list = byNode.get(c.node);
    if (list) list.push(c);
    else byNode.set(c.node, [c]);
  }

  // seed: angular destination at the far node, so a colour that leaves to the
  // left starts on the left. Ties break on the key itself, for determinism.
  const seed = new Map<number, string[]>();
  for (const edge of graph.edges.values()) {
    const departure = new Map<string, number>();
    for (const c of continuations) {
      if (c.inEdge !== edge.id || c.node !== edge.to) continue;
      const travel = unit(
        sub({ x: 0, y: 0 }, outwardTangent(graph, edge.id, edge.to)),
      );
      departure.set(c.key, signedTurn(travel, outwardTangent(graph, c.outEdge, edge.to)));
    }
    const keys = [...edge.keys].sort((a, b) => {
      const ta = departure.get(a) ?? 0;
      const tb = departure.get(b) ?? 0;
      return ta === tb ? a.localeCompare(b) : tb - ta;
    });
    seed.set(edge.id, keys);
  }

  const total = (slots: Map<number, string[]>): number => {
    let sum = 0;
    for (const node of byNode.keys()) sum += nodeCost(graph, slots, byNode, node);
    return sum;
  };

  /** Hill climb: each edge's own permutations, scored on the nodes it touches. */
  const descend = (start: Map<number, string[]>): Map<number, string[]> => {
    const slots = new Map(start);
    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false;
      for (const edge of graph.edges.values()) {
        const current = slots.get(edge.id)!;
        if (current.length < 2) continue;
        const local = () =>
          nodeCost(graph, slots, byNode, edge.from) +
          nodeCost(graph, slots, byNode, edge.to);
        let best = current;
        let bestCost = local();

        const candidates =
          current.length <= EXHAUSTIVE_MAX
            ? permutations(current)
            : swapNeighbours(current);
        for (const candidate of candidates) {
          slots.set(edge.id, candidate);
          const cost = local();
          if (cost < bestCost) {
            bestCost = cost;
            best = candidate;
          }
        }
        slots.set(edge.id, best);
        if (best !== current) improved = true;
      }
      if (!improved) break;
    }
    return slots;
  };

  let slots = descend(seed);
  let crossings = total(slots);
  const random = mulberry32(0x706f7274);
  for (let restart = 0; restart < RESTARTS && crossings > 0; restart++) {
    const shuffled = new Map<number, string[]>();
    for (const [id, keys] of seed) shuffled.set(id, shuffle(keys, random));
    const candidate = descend(shuffled);
    const cost = total(candidate);
    if (cost < crossings) {
      slots = candidate;
      crossings = cost;
    }
  }

  return { slots, continuations, crossings };
}

function shuffle(items: string[], random: () => number): string[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function swapNeighbours(order: string[]): string[][] {
  const out: string[][] = [];
  for (let i = 0; i + 1 < order.length; i++) {
    const next = [...order];
    [next[i], next[i + 1]] = [next[i + 1], next[i]];
    out.push(next);
  }
  return out;
}
