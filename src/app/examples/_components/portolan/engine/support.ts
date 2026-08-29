/**
 * Stages 1–3: CHART → SUPPORT GRAPH.
 *
 * Portolan's `docs/CENTERLINE.md` records the decision to replace its own
 * corridor-state machinery with the support-graph construction of Brosi & Bast,
 * *"Large-Scale Generation of Transit Maps from OpenStreetMap Data"* (The
 * Cartographic Journal, 2024) — the algorithm behind ad-freiburg/loom's `topo`
 * tool. This module is that construction:
 *
 *   - insert each line's geometry longest-first, densely sampled at `sampleM`;
 *   - each sample merges with the nearest graph node within `mergeM`, and the
 *     node moves to the mean of every pass that merged into it — the centreline
 *     *emerges* from the averaging rather than being fitted;
 *   - a blocking set stops a line merging into its own recent samples, and the
 *     line-creep guard refuses merges whose heading disagrees by more than
 *     `creepAngle` — this is what keeps a crossing from bundling;
 *   - contract degree-2 nodes carrying equal line sets, then contract sub-sample
 *     artefact edges;
 *   - re-run in rounds until total edge length changes by less than `converge`;
 *   - smooth intersections: crop every edge adjacent to a junction back by
 *     `mergeM`, move the node to the mean of the crop points, reconnect.
 *
 * Attribution is free here — line labels ride along during merging — but the
 * labels a round leaves behind are unioned rather than exact, so `match.ts`
 * re-derives them from the original patterns before anything downstream is
 * allowed to see them.
 */

import {
  PointGrid,
  add,
  angleBetween,
  cross,
  cumulative,
  dist,
  mul,
  polylineLength,
  resampleByStep,
  sub,
  unit,
  type Pt,
} from "./geo";

/** One line's real-world alignment, the input to the whole pipeline. */
export type LinePath = {
  /** pattern id — unique per input path */
  id: string;
  /** the slot unit: portolan trunks by route colour, so same-colour lines share a ribbon */
  key: string;
  routeId: string;
  pts: Pt[];
};

export type SupportNode = {
  id: number;
  p: Pt;
  /** how many samples merged here — the weight of the running mean */
  count: number;
  edges: Set<number>;
};

export type SupportEdge = {
  id: number;
  from: number;
  to: number;
  /** geometry oriented from → to; this is the edge's storage (travel) frame */
  pts: Pt[];
  keys: Set<string>;
  patterns: Set<string>;
};

export type SupportGraph = {
  nodes: Map<number, SupportNode>;
  edges: Map<number, SupportEdge>;
};

export type SupportParams = {
  /** dense-sample step, metres (paper: 5 m) */
  sampleM: number;
  /** merge radius d̂, metres (portolan: 17.5 m — half a 4-track bundle plus slack) */
  mergeM: number;
  /** line-creep guard: max heading disagreement for a merge (paper: 45°) */
  creepAngle: number;
  /** stop when a round changes total edge length by less than this fraction */
  converge: number;
  maxRounds: number;
  /** degenerate twin junctions closer than this merge into one node */
  twinM: number;
  /**
   * The kiss rule. Two lines bundle only where they run together for at least
   * this much arc; anything shorter is a crossing that happened to pass close.
   * Portolan promotes this from a downstream "kiss splitter" patch to part of
   * the *definition* of bundling — two lines that pass close for 30 m never
   * bundle, by construction, and no repair pass is needed to undo it later.
   */
  minMateM: number;
  /**
   * Offset stability, portolan's hard-won addition to the same rule
   * (`docs/ALGORITHM.md`, implementation status §2): a neighbour counts only
   * while the *signed* gap to it holds — within `offsetToleranceM` across
   * ±`offsetWindowM` of arc. Sustained closeness alone welds two alignments
   * through any shallow convergence; two lines drawing together into a shared
   * station are close, and are not a corridor.
   */
  offsetToleranceM: number;
  offsetWindowM: number;
};

export const DEFAULT_SUPPORT: SupportParams = {
  sampleM: 5,
  mergeM: 17.5,
  creepAngle: (45 * Math.PI) / 180,
  converge: 0.002,
  maxRounds: 4,
  twinM: 12,
  minMateM: 60,
  offsetToleranceM: 3.5,
  offsetWindowM: 30,
};

// ── construction ─────────────────────────────────────────────────────────────

class Builder {
  nodes = new Map<number, SupportNode>();
  edges = new Map<number, SupportEdge>();
  private pairs = new Map<string, number>();
  private nextNode = 0;
  private nextEdge = 0;
  private grid: PointGrid<number>;

  constructor(private params: SupportParams) {
    this.grid = new PointGrid<number>(params.mergeM);
  }

  private pairKey(a: number, b: number): string {
    return a < b ? `${a}|${b}` : `${b}|${a}`;
  }

  addNode(p: Pt): SupportNode {
    const node: SupportNode = { id: this.nextNode++, p, count: 1, edges: new Set() };
    this.nodes.set(node.id, node);
    this.grid.insert(p, node.id);
    return node;
  }

  /**
   * Move a node onto the running mean of the samples that merged into it.
   *
   * The grid is not updated: a node's mean stays inside the hull of the samples
   * that merged into it, so it can never drift further than `mergeM` from where
   * it was indexed, and `findNode` over-queries by exactly that much. Re-indexing
   * instead would put one grid entry per merge in the buckets along every shared
   * corridor, which is most of the cost of a build on a network that bundles.
   */
  absorb(node: SupportNode, sample: Pt): void {
    const n = node.count;
    node.p = { x: (node.p.x * n + sample.x) / (n + 1), y: (node.p.y * n + sample.y) / (n + 1) };
    node.count = n + 1;
  }

  /**
   * The node this sample would merge into: the nearest within `mergeM` that the
   * blocking set allows and whose corridor runs the same way. Read-only — the
   * kiss rule needs to ask this question before committing to an answer.
   */
  findNode(sample: Pt, heading: Pt, blocked: Set<number>): SupportNode | null {
    // the grid indexes stale positions, so over-query and filter on live ones
    const candidates = this.grid.near(sample, this.params.mergeM * 2);
    let best: SupportNode | null = null;
    let bestD = this.params.mergeM;
    const seen = new Set<number>();
    for (const id of candidates) {
      if (seen.has(id) || blocked.has(id)) continue;
      seen.add(id);
      const node = this.nodes.get(id);
      if (!node) continue;
      const d = dist(node.p, sample);
      if (d > bestD) continue;
      if (!this.headingAgrees(node, heading)) continue;
      best = node;
      bestD = d;
    }
    return best;
  }

  /**
   * Line-creep guard. A node already carrying a corridor only accepts a sample
   * travelling roughly along that corridor; two lines that merely cross keep
   * their own nodes and simply overlap on the map, which is what a crossing
   * should look like. Undirected, because a line may run the corridor either way.
   */
  private headingAgrees(node: SupportNode, heading: Pt): boolean {
    if (node.edges.size === 0) return true;
    for (const eid of node.edges) {
      const edge = this.edges.get(eid);
      if (!edge) continue;
      const other = this.nodes.get(edge.from === node.id ? edge.to : edge.from);
      if (!other) continue;
      const along = sub(other.p, node.p);
      if (Math.hypot(along.x, along.y) < 1e-9) continue;
      const angle = angleBetween(along, heading);
      if (Math.min(angle, Math.PI - angle) <= this.params.creepAngle) return true;
    }
    return false;
  }

  connect(a: SupportNode, b: SupportNode, path: LinePath): void {
    if (a.id === b.id) return;
    const key = this.pairKey(a.id, b.id);
    const existing = this.pairs.get(key);
    if (existing !== undefined) {
      const edge = this.edges.get(existing)!;
      edge.keys.add(path.key);
      edge.patterns.add(path.id);
      return;
    }
    const edge: SupportEdge = {
      id: this.nextEdge++,
      from: a.id,
      to: b.id,
      pts: [],
      keys: new Set([path.key]),
      patterns: new Set([path.id]),
    };
    this.edges.set(edge.id, edge);
    this.pairs.set(key, edge.id);
    a.edges.add(edge.id);
    b.edges.add(edge.id);
  }

  /** Sample-level edges carry no geometry of their own — it is their two nodes. */
  materialize(): void {
    for (const edge of this.edges.values()) {
      edge.pts = [this.nodes.get(edge.from)!.p, this.nodes.get(edge.to)!.p];
    }
  }

  graph(): SupportGraph {
    return { nodes: this.nodes, edges: this.edges };
  }
}

function insertPaths(paths: LinePath[], params: SupportParams): SupportGraph {
  const builder = new Builder(params);
  // longest first: the longest line lays down the corridor everything else
  // averages into, which is the paper's insertion order
  const ordered = [...paths].sort((a, b) => polylineLength(b.pts) - polylineLength(a.pts));
  const blockSpan = Math.max(2, Math.ceil((2 * params.mergeM) / params.sampleM));
  const mateSpan = Math.max(1, Math.round(params.minMateM / params.sampleM));
  const offsetSpan = Math.max(1, Math.round(params.offsetWindowM / params.sampleM));

  for (const path of ordered) {
    const samples = resampleByStep(path.pts, params.sampleM);
    if (samples.length < 2) continue;
    const headings = samples.map((_, i) =>
      unit(
        sub(samples[Math.min(samples.length - 1, i + 1)], samples[Math.max(0, i - 1)]),
      ),
    );

    // The kiss rule, applied before anything is committed. Every sample is
    // asked which existing node it *would* merge into — every node in the graph
    // belongs to an earlier path, so a hit is always a foreign merge — and it
    // is allowed to take it only inside a run that is both long enough and
    // steady enough. A line that merely brushes another for 30 m, or draws
    // gradually into it on the way to a shared station, keeps its own nodes and
    // simply crosses on the map, which is what a crossing should look like.
    const offsets = samples.map((sample, i) => {
      const candidate = builder.findNode(sample, headings[i], EMPTY);
      if (!candidate) return null;
      // signed lateral gap, so a crossing reads as a sign change and not as a
      // pair of equal distances
      return cross(headings[i], sub(candidate.p, sample));
    });
    const allowMerge = sustainedRuns(
      steadyOffsets(offsets, params.offsetToleranceM, offsetSpan),
      mateSpan,
    );

    const blocked = new Set<number>();
    const recent: number[] = [];
    let previous: SupportNode | null = null;

    for (let i = 0; i < samples.length; i++) {
      const candidate = allowMerge[i]
        ? builder.findNode(samples[i], headings[i], blocked)
        : null;
      const node = candidate ?? builder.addNode(samples[i]);
      if (candidate) builder.absorb(node, samples[i]);
      if (previous) builder.connect(previous, node, path);
      previous = node;

      recent.push(node.id);
      blocked.add(node.id);
      if (recent.length > blockSpan) {
        const dropped = recent.shift()!;
        if (!recent.includes(dropped)) blocked.delete(dropped);
      }
    }
  }

  builder.materialize();
  return builder.graph();
}

const EMPTY: Set<number> = new Set();

/**
 * Keep only the samples whose signed offset holds across the window either
 * side of them. This is what separates riding a shared corridor from
 * converging on one.
 */
function steadyOffsets(
  offsets: Array<number | null>,
  tolerance: number,
  span: number,
): boolean[] {
  return offsets.map((offset, i) => {
    if (offset === null) return false;
    for (let j = Math.max(0, i - span); j <= Math.min(offsets.length - 1, i + span); j++) {
      const other = offsets[j];
      if (other !== null && Math.abs(other - offset) > tolerance) return false;
    }
    return true;
  });
}

/**
 * Keep only the members of maximal true-runs at least `minRun` long. Runs
 * separated by a gap of one or two samples are treated as one run: a strand
 * that wanders a metre wide of its mate for 10 m has not stopped being its mate.
 */
function sustainedRuns(hits: boolean[], minRun: number, bridge = 2): boolean[] {
  const filled = hits.slice();
  for (let i = 0; i < filled.length; i++) {
    if (filled[i]) continue;
    let j = i;
    while (j < filled.length && !filled[j]) j++;
    const before = i > 0 && hits[i - 1];
    const after = j < filled.length && hits[j];
    if (before && after && j - i <= bridge) {
      for (let k = i; k < j; k++) filled[k] = true;
    }
    i = j - 1;
  }

  const out = new Array<boolean>(filled.length).fill(false);
  let start = -1;
  for (let i = 0; i <= filled.length; i++) {
    if (i < filled.length && filled[i]) {
      if (start < 0) start = i;
      continue;
    }
    if (start >= 0 && i - start >= minRun) {
      for (let k = start; k < i; k++) out[k] = true;
    }
    start = -1;
  }
  return out;
}

// ── simplification ───────────────────────────────────────────────────────────

const setKey = (s: Set<string>): string => [...s].sort().join(",");

function otherEnd(edge: SupportEdge, nodeId: number): number {
  return edge.from === nodeId ? edge.to : edge.from;
}

/** Edge geometry walked from `nodeId` outward. */
function orientedFrom(edge: SupportEdge, nodeId: number): Pt[] {
  return edge.from === nodeId ? edge.pts : [...edge.pts].reverse();
}

function removeEdge(g: SupportGraph, edge: SupportEdge): void {
  g.nodes.get(edge.from)?.edges.delete(edge.id);
  g.nodes.get(edge.to)?.edges.delete(edge.id);
  g.edges.delete(edge.id);
}

function edgeBetween(g: SupportGraph, a: number, b: number): SupportEdge | null {
  const node = g.nodes.get(a);
  if (!node) return null;
  for (const eid of node.edges) {
    const edge = g.edges.get(eid);
    if (edge && otherEnd(edge, a) === b) return edge;
  }
  return null;
}

/**
 * Contract every degree-2 node whose two edges carry the same line set: nothing
 * happens there, so it is not a junction and its two edges are one corridor.
 *
 * Done as one walk per chain rather than one contraction per node — insertion
 * leaves chains thousands of sample-nodes long, and joining them a node at a
 * time re-copies the geometry every step, which is quadratic in the chain and
 * was most of the build.
 */
function contractChains(g: SupportGraph): void {
  const through = (node: SupportNode): boolean => {
    if (node.edges.size !== 2) return false;
    const [a, b] = [...node.edges].map((id) => g.edges.get(id));
    if (!a || !b) return false;
    if (setKey(a.keys) !== setKey(b.keys)) return false;
    // a chain runs *through* a node; a node both edges return to is a junction
    return otherEnd(a, node.id) !== node.id && otherEnd(b, node.id) !== node.id;
  };

  const walked = new Set<number>();
  const built: SupportEdge[] = [];

  const walk = (startNode: number, startEdge: SupportEdge): void => {
    walked.add(startEdge.id);
    const pts = orientedFrom(startEdge, startNode);
    const keys = new Set(startEdge.keys);
    const patterns = new Set(startEdge.patterns);
    let far = otherEnd(startEdge, startNode);

    for (;;) {
      const node = g.nodes.get(far);
      if (!node || !through(node)) break;
      const next = [...node.edges]
        .map((id) => g.edges.get(id))
        .find((edge): edge is SupportEdge => Boolean(edge) && !walked.has(edge!.id));
      if (!next) break;
      walked.add(next.id);
      const segment = orientedFrom(next, far);
      for (let i = 1; i < segment.length; i++) pts.push(segment[i]);
      for (const k of next.keys) keys.add(k);
      for (const p of next.patterns) patterns.add(p);
      far = otherEnd(next, far);
    }

    built.push({ id: startEdge.id, from: startNode, to: far, pts, keys, patterns });
  };

  for (const node of g.nodes.values()) {
    if (through(node)) continue;
    for (const id of node.edges) {
      const edge = g.edges.get(id);
      if (edge && !walked.has(id)) walk(node.id, edge);
    }
  }
  // whatever is left is a ring of through-nodes: cut it at an arbitrary vertex
  for (const edge of g.edges.values()) {
    if (!walked.has(edge.id)) walk(edge.from, edge);
  }

  g.edges.clear();
  for (const node of g.nodes.values()) node.edges.clear();
  for (const edge of built) {
    g.edges.set(edge.id, edge);
    g.nodes.get(edge.from)?.edges.add(edge.id);
    g.nodes.get(edge.to)?.edges.add(edge.id);
  }
  for (const node of [...g.nodes.values()]) {
    if (node.edges.size === 0) g.nodes.delete(node.id);
  }
}

/** Fuse two nodes into one, re-hanging every edge and unioning duplicates. */
function mergeNodes(g: SupportGraph, keepId: number, dropId: number): void {
  const keep = g.nodes.get(keepId);
  const drop = g.nodes.get(dropId);
  if (!keep || !drop || keepId === dropId) return;

  const total = keep.count + drop.count;
  keep.p = {
    x: (keep.p.x * keep.count + drop.p.x * drop.count) / total,
    y: (keep.p.y * keep.count + drop.p.y * drop.count) / total,
  };
  keep.count = total;

  for (const eid of [...drop.edges]) {
    const edge = g.edges.get(eid);
    if (!edge) continue;
    const far = otherEnd(edge, dropId);
    if (far === keepId) {
      removeEdge(g, edge);
      continue;
    }
    const duplicate = edgeBetween(g, keepId, far);
    if (duplicate) {
      for (const k of edge.keys) duplicate.keys.add(k);
      for (const p of edge.patterns) duplicate.patterns.add(p);
      // the longer geometry is the better-supported one
      if (polylineLength(edge.pts) > polylineLength(duplicate.pts)) {
        duplicate.pts = orientedFrom(edge, far).reverse();
        if (duplicate.from !== far) duplicate.pts = [...duplicate.pts].reverse();
      }
      removeEdge(g, edge);
      continue;
    }
    if (edge.from === dropId) edge.from = keepId;
    else edge.to = keepId;
    drop.edges.delete(eid);
    keep.edges.add(eid);
  }
  g.nodes.delete(dropId);
  snapEnds(g, keep);
}

/** Re-pin an edge's terminal vertices onto its (possibly moved) nodes. */
function snapEnds(g: SupportGraph, node: SupportNode): void {
  for (const eid of node.edges) {
    const edge = g.edges.get(eid);
    if (!edge || edge.pts.length < 2) continue;
    if (edge.from === node.id) edge.pts[0] = node.p;
    if (edge.to === node.id) edge.pts[edge.pts.length - 1] = node.p;
  }
}

/**
 * Contract edges shorter than the sample step (construction artefacts) and
 * degenerate twin junctions — two nodes a few metres apart because a three-line
 * trunk forked at three slightly different samples.
 */
function contractShort(g: SupportGraph, params: SupportParams): void {
  let changed = true;
  while (changed) {
    changed = false;
    // re-fetch by id: a contraction earlier in this pass replaces edge objects,
    // and acting on a stale one corrupts the graph it came from
    for (const id of [...g.edges.keys()]) {
      const edge = g.edges.get(id);
      if (!edge) continue;
      const length = polylineLength(edge.pts);
      // a shard between two junctions is a twin; a short terminal stub is not
      const junction =
        (g.nodes.get(edge.from)?.edges.size ?? 0) >= 2 &&
        (g.nodes.get(edge.to)?.edges.size ?? 0) >= 2;
      const limit = junction ? params.twinM : params.sampleM;
      if (length >= limit) continue;
      const from = g.nodes.get(edge.from);
      const to = g.nodes.get(edge.to);
      if (!from || !to) continue;
      // keep the better-supported node; the other is folded into it
      const [keep, drop] = from.count >= to.count ? [from, to] : [to, from];
      mergeNodes(g, keep.id, drop.id);
      changed = true;
    }
    if (changed) contractChains(g);
  }
}

/**
 * Intersection smoothing (the paper's documented fix for a centreline thrown at
 * junctions): crop every edge adjacent to a node back by `mergeM`, move the node
 * to the mean of the crop points, and reconnect. Junction geometry stops being
 * a function of whichever sample happened to land closest.
 */
function smoothIntersections(g: SupportGraph, params: SupportParams): void {
  for (const node of g.nodes.values()) {
    if (node.edges.size < 3) continue;
    const crops: Array<{ edge: SupportEdge; at: Pt; cut: number }> = [];
    for (const eid of node.edges) {
      const edge = g.edges.get(eid);
      if (!edge || edge.pts.length < 2) continue;
      const outward = orientedFrom(edge, node.id);
      const total = polylineLength(outward);
      // never crop more than a third of an edge away
      const cut = Math.min(params.mergeM, total / 3);
      if (cut <= 0) continue;
      crops.push({ edge, at: pointAt(outward, cut), cut });
    }
    if (crops.length < 3) continue;

    const centre = crops.reduce((acc, c) => add(acc, c.at), { x: 0, y: 0 });
    node.p = mul(centre, 1 / crops.length);

    for (const crop of crops) {
      const outward = orientedFrom(crop.edge, node.id);
      const trimmed = [node.p, ...dropUntil(outward, crop.cut)];
      crop.edge.pts = crop.edge.from === node.id ? trimmed : [...trimmed].reverse();
    }
  }
}

function pointAt(pts: Pt[], s: number): Pt {
  const cum = cumulative(pts);
  for (let i = 1; i < pts.length; i++) {
    if (cum[i] >= s) {
      const segment = cum[i] - cum[i - 1];
      const t = segment === 0 ? 0 : (s - cum[i - 1]) / segment;
      return add(pts[i - 1], mul(sub(pts[i], pts[i - 1]), t));
    }
  }
  return pts[pts.length - 1];
}

function dropUntil(pts: Pt[], s: number): Pt[] {
  const cum = cumulative(pts);
  const out: Pt[] = [];
  for (let i = 0; i < pts.length; i++) if (cum[i] > s) out.push(pts[i]);
  return out.length ? out : [pts[pts.length - 1]];
}

// ── rounds ───────────────────────────────────────────────────────────────────

function totalLength(g: SupportGraph): number {
  let total = 0;
  for (const edge of g.edges.values()) total += polylineLength(edge.pts);
  return total;
}

function simplifyGraph(g: SupportGraph, params: SupportParams): SupportGraph {
  contractChains(g);
  contractShort(g, params);
  smoothIntersections(g, params);
  // smoothing moves junction nodes onto the mean of their crop points, which
  // can leave a metres-long shard between two junctions that were a node apart
  contractShort(g, params);
  return g;
}

/** One construction round: insert every path, then simplify what came out. */
export function constructGraph(paths: LinePath[], params: SupportParams): SupportGraph {
  return simplifyGraph(insertPaths(paths, params), params);
}

/**
 * Re-derive the input for the next round: each line's geometry becomes the walk
 * it takes across the graph just built.
 *
 * This has to be the *line's* path and not the graph's edges. Insertion merges
 * on sustained parallelism (the kiss rule), and two edges meeting at a junction
 * are parallel for exactly one sample — re-inserting edges individually would
 * refuse every join and shatter the graph into disconnected corridors.
 */
export type Respine = (graph: SupportGraph, paths: LinePath[]) => LinePath[];

/**
 * Build the support graph. `rounds` caps the re-construction loop: the paper
 * repeats until the total edge length settles, because the first round keeps the
 * longest line's geometry verbatim and averages everything else onto it. Passing
 * 1 (or omitting `respine`) stops after that first pass, which is what the dev
 * page uses to show what a single round leaves behind.
 */
export function buildSupportGraph(
  paths: LinePath[],
  params: SupportParams = DEFAULT_SUPPORT,
  rounds = params.maxRounds,
  respine?: Respine,
): SupportGraph {
  let graph = constructGraph(paths, params);
  if (!respine) return graph;
  let length = totalLength(graph);

  for (let round = 1; round < rounds; round++) {
    const next = constructGraph(respine(graph, paths), params);
    const nextLength = totalLength(next);
    graph = next;
    const settled = length > 0 && Math.abs(nextLength - length) / length < params.converge;
    length = nextLength;
    if (settled) break;
  }
  return graph;
}

/**
 * Re-contract a graph after its labels changed. `match.ts` prunes every edge no
 * pattern actually rides, which can leave a junction that is no longer a
 * junction; this puts the graph back in the shape the rest of the pipeline
 * expects.
 */
export function contractGraph(g: SupportGraph, params: SupportParams = DEFAULT_SUPPORT): void {
  contractChains(g);
  contractShort(g, params);
}
