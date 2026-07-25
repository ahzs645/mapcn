/**
 * Network construction — port of transitive.js `lib/core/network.js`.
 *
 * Turns the raw transitive data (stops / routes / patterns / places /
 * journeys) into a graph: which points become vertices, which stretches become
 * edges, which patterns share an edge, and which endpoints are boarding,
 * alighting or transfer points.
 *
 * `build()` reproduces `Network.createGraph`'s ordering, because the steps are
 * order-dependent: cluster → populate → prune → snap → annotate → render
 * segments → geometry → offsets.
 */

import { distance, forward, type Vec } from "./geom";
import {
  Edge,
  Graph,
  joinGeom,
  NetPoint,
  Pattern,
  PathSegment,
  RenderedEdge,
  RenderedSegment,
  resetIdSequences,
  type RouteInfo,
  type SegmentType,
  type Vertex,
} from "./graph";
import type { TransitiveData } from "../types";

export type RegimeOptions = {
  /** degrees; 45 ⇒ octolinear schematic, small values ⇒ near-geographic */
  angleConstraint: number;
  /** mercator metres; vertices are snapped to this grid (0 disables) */
  gridCellSize: number;
  /** mercator metres; stops closer than this merge into one marker (0 disables) */
  mergeVertexThreshold: number;
  /**
   * mercator metres of run per promoted pass-through vertex. An edge spanning
   * `wlen` metres gets `floor(wlen / internalVertexFactor)` of its intermediate
   * stops promoted to real graph vertices, so a long corridor bends through the
   * stops that carry its shape instead of collapsing to a single elbow.
   *
   * Matches transitive's zoom factor of the same name: a huge value (its
   * low-zoom default is 1e6) promotes none, and **0 promotes every intermediate
   * stop** — `floor(wlen / 0)` is `Infinity`, which drains the queue. Defaults
   * to 1e6 (promote none) when unset.
   */
  internalVertexFactor?: number;
  /**
   * mercator metres; a WALK edge shorter than this collapses its two endpoints
   * into one interchange marker (0 disables — the transitive.js @HEAD default,
   * where `collapseTransfers` is commented out). The 2014 demo build runs this
   * at `gridCellSize / 2`.
   */
  collapseTransferThreshold?: number;
};

export type Path = {
  journeyId: string | null;
  journeyName: string;
  segments: PathSegment[];
};

export class Network {
  data: TransitiveData;
  options: RegimeOptions;

  routes = new Map<string, RouteInfo>();
  stops = new Map<string, NetPoint>();
  places = new Map<string, NetPoint>();
  patterns = new Map<string, Pattern>();
  paths: Path[] = [];

  graph!: Graph;
  renderedEdges: RenderedEdge[] = [];
  renderedSegments: RenderedSegment[] = [];

  private baseVertexPoints: NetPoint[] = [];
  private adjacentStops = new Map<string, Set<string>>();

  constructor(data: TransitiveData, options: RegimeOptions) {
    this.data = data;
    this.options = options;
    resetIdSequences();
    this.load();
    this.build();
  }

  // ── data → objects ─────────────────────────────────────────────────────────

  private load() {
    for (const route of this.data.routes) this.routes.set(route.route_id, route);

    for (const stop of this.data.stops) {
      this.stops.set(
        stop.stop_id,
        new NetPoint(stop.stop_id, "STOP", stop.stop_name, [stop.stop_lon, stop.stop_lat]),
      );
    }
    for (const place of this.data.places) {
      const point = new NetPoint(
        place.place_id,
        "PLACE",
        place.place_name,
        [place.place_lon, place.place_lat],
      );
      this.places.set(place.place_id, point);
      this.addVertexPoint(point);
    }

    for (const patternData of this.data.patterns) {
      const route = this.routes.get(patternData.route_id);
      if (!route) continue;
      const pattern = new Pattern(patternData.pattern_id, route);
      for (const entry of patternData.stops) {
        const stop = this.stops.get(entry.stop_id);
        if (!stop) continue;
        pattern.stops.push(stop);
        if (entry.geometry) {
          pattern.interStopGeometry.push(entry.geometry.map(forward));
        }
      }
      this.patterns.set(pattern.id, pattern);
    }

    for (const journey of this.data.journeys) {
      const path: Path = {
        journeyId: journey.journey_id,
        journeyName: journey.journey_name,
        segments: [],
      };
      for (const segmentInfo of journey.segments) {
        if (segmentInfo.type === "TRANSIT") {
          const pattern = this.patterns.get(segmentInfo.pattern_id);
          if (!pattern) continue;
          const segment = new PathSegment("TRANSIT", journey.journey_id);
          segment.addPattern(
            pattern,
            segmentInfo.from_stop_index,
            segmentInfo.to_stop_index,
          );
          path.segments.push(segment);
        } else {
          const from = this.endPoint(segmentInfo.from);
          const to = this.endPoint(segmentInfo.to);
          if (!from || !to || from === to) continue;
          const segment = new PathSegment("WALK", journey.journey_id);
          segment.points.push(from, to);
          path.segments.push(segment);
        }
      }
      this.paths.push(path);
    }

    for (const path of this.paths) {
      for (const segment of path.segments) this.processSegment(segment);
    }
  }

  private endPoint(ref: { type: "PLACE" | "STOP"; place_id?: string; stop_id?: string }) {
    if (ref.type === "PLACE") return this.places.get(ref.place_id!);
    return this.stops.get(ref.stop_id!);
  }

  private addVertexPoint(point: NetPoint) {
    if (!this.baseVertexPoints.includes(point)) this.baseVertexPoints.push(point);
  }

  private addStopAdjacency(a: string, b: string) {
    let set = this.adjacentStops.get(a);
    if (!set) {
      set = new Set();
      this.adjacentStops.set(a, set);
    }
    set.add(b);
  }

  /** Port of `Network.processSegment`. */
  private processSegment(segment: PathSegment) {
    let previousStop: NetPoint | null = null;
    for (const point of segment.points) {
      point.used = true;
      if (previousStop && point.type === "STOP") {
        this.addStopAdjacency(point.id, previousStop.id);
        this.addStopAdjacency(previousStop.id, point.id);
      }
      previousStop = point.type === "STOP" ? point : null;
    }
    const start = segment.points[0];
    const end = segment.points[segment.points.length - 1];
    if (start) {
      this.addVertexPoint(start);
      start.isSegmentEndPoint = true;
    }
    if (end) {
      this.addVertexPoint(end);
      end.isSegmentEndPoint = true;
    }
  }

  // ── graph ──────────────────────────────────────────────────────────────────

  private build() {
    const vertexPoints = this.clusterPoints();

    this.graph = new Graph(vertexPoints);
    this.populateGraphEdges();
    this.graph.collapseTransfers(this.options.collapseTransferThreshold ?? 0);
    this.graph.pruneVertices();
    this.createInternalVertexPoints();
    this.graph.snapToGrid(this.options.gridCellSize);
    this.graph.sortVertices();

    this.annotateTransitPoints();
    this.createRenderedSegments();

    this.graph.calculateGeometry(this.options.angleConstraint);
    this.graph.apply2DOffsets();
  }

  /**
   * Port of `PointClusterMap`: fold stops that sit on top of each other into a
   * single MULTI point so a zoomed-out map does not draw five markers in the
   * same place.
   *
   * Two properties of upstream's algorithm matter and are easy to get wrong:
   *
   *   - only *neighbouring* pairs are candidates. Upstream takes them off a
   *     Voronoi diagram; the Gabriel graph used here is a subgraph of the same
   *     Delaunay triangulation, and unlike d3's link order it does not depend on
   *     the order the points arrive in, so the result is stable between the
   *     server and the client render.
   *   - clusters never chain. If both ends of a short link are already
   *     clustered, upstream does nothing: two clusters are never fused. An
   *     all-pairs union-find instead collapses A–B–C into one marker whenever
   *     the hops are short, even though A and C are far apart — which is how
   *     Farragut North, Farragut West and K St NW ended up as one station.
   *
   * Deviation: upstream hard-codes the distance at 100 world metres and ignores
   * the `mergeVertexThreshold` it is handed (the constructor takes only the
   * network). Here the threshold is honoured, so a zoomed-out band can cluster
   * more aggressively; pass 100 to reproduce transitive exactly.
   */
  private clusterPoints(): NetPoint[] {
    const threshold = this.options.mergeVertexThreshold;
    if (!threshold) return this.baseVertexPoints;

    const candidates = [...this.stops.values()].filter((s) => s.used);

    // candidate links: closer than the threshold, and Gabriel-adjacent
    const links: Array<{ a: NetPoint; b: NetPoint; d: number }> = [];
    for (let i = 0; i < candidates.length; i++) {
      for (let j = i + 1; j < candidates.length; j++) {
        const a = candidates[i];
        const b = candidates[j];
        const d = distance(a.world.x, a.world.y, b.world.x, b.world.y);
        if (d >= threshold) continue;
        if (isGabrielPair(a, b, candidates)) links.push({ a, b, d });
      }
    }
    // closest first, so the tightest pair claims a point before a looser one
    links.sort((l, r) => l.d - r.d || (l.a.id < r.a.id ? -1 : 1));

    const clusterOf = new Map<NetPoint, NetPoint[]>();
    const clusters: NetPoint[][] = [];
    for (const { a, b } of links) {
      const ca = clusterOf.get(a);
      const cb = clusterOf.get(b);
      if (ca && cb) continue; // never fuse two clusters
      if (ca) {
        ca.push(b);
        clusterOf.set(b, ca);
      } else if (cb) {
        cb.push(a);
        clusterOf.set(a, cb);
      } else {
        const cluster = [a, b];
        clusters.push(cluster);
        clusterOf.set(a, cluster);
        clusterOf.set(b, cluster);
      }
    }

    const multipoints: NetPoint[] = [];
    for (const members of clusters) {
      const multi = new NetPoint(
        `multi-${members.map((m) => m.id).join("-")}`,
        "MULTI",
        "",
        members[0].lngLat,
        members,
      );
      for (const member of members) member.multipoint = multi;
      multipoints.push(multi);
    }

    return [
      ...multipoints,
      ...this.baseVertexPoints.filter((p) => !p.multipoint),
    ];
  }

  /** Port of `Network.populateGraphEdges`. */
  private populateGraphEdges() {
    for (const path of this.paths) {
      for (const segment of path.segments) {
        let lastVertex: Vertex | null = null;
        let internalPoints: NetPoint[] = [];
        let pointGeom: Vec[][] = [];

        // a pattern whose inter-stop geometry covers the whole run
        let representative: Pattern | null = null;
        if (segment.type === "TRANSIT") {
          for (const pattern of segment.getPatterns()) {
            if (pattern.interStopGeometry.length === pattern.stops.length - 1) {
              representative = pattern;
              break;
            }
          }
        }
        const fromIndex = representative ? segment.getFromIndex(representative) : 0;

        segment.points.forEach((rawPoint, index) => {
          if (representative && index > 0) {
            const geom = representative.interStopGeometry[fromIndex + index - 1];
            if (geom) pointGeom.push(geom);
          }

          const point = rawPoint.multipoint ?? rawPoint;
          if (!point.graphVertex) {
            internalPoints.push(point);
            return;
          }

          if (lastVertex !== null) {
            if (lastVertex.point === point) return;
            const fromVertex = lastVertex;
            const toVertex = point.graphVertex;
            let edge = this.graph.getEquivalentEdge(internalPoints, fromVertex, toVertex);
            if (!edge) {
              edge = this.graph.addEdge(
                internalPoints,
                fromVertex,
                toVertex,
                segment.type,
              );
              if (edge && pointGeom.length > 0) {
                // keep the per-stop geometry so createInternalVertexPoints can
                // hand each sub-edge its own share; joinGeom is the whole-run
                // fallback for edges that never get split
                edge.pointGeom = pointGeom;
                edge.geomCoords = joinGeom(pointGeom);
              }
            }
            if (edge) {
              segment.addEdge(edge, fromVertex);
              edge.addPathSegment(segment);
            }
            pointGeom = [];
          }

          lastVertex = point.graphVertex;
          internalPoints = [];
        });
      }
    }
  }

  /**
   * Port of `Network.createInternalVertexPoints` — the stage that gives a
   * transitive schematic its shape.
   *
   * Without it the whole run between two segment endpoints is one graph edge,
   * so `calculateGeometry` has exactly one elbow to spend on it and a corridor
   * that turns twice comes out as a straight line with a single kink. Each edge
   * group gets `floor(worldLength / internalVertexFactor)` of its pass-through
   * stops promoted to real vertices — chosen by the group's weighting, highest
   * first — and every edge in the group is split at the same points, so the
   * lanes keep bending together.
   */
  private createInternalVertexPoints() {
    const factor = this.options.internalVertexFactor ?? 1e6;

    for (const edgeGroup of [...this.graph.edgeGroups.values()]) {
      const splitPoints: NetPoint[] = [];

      if (edgeGroup.hasTransit()) {
        // `factor === 0` ⇒ Infinity ⇒ promote every intermediate stop, which is
        // exactly what transitive's high-zoom regime asks for
        const newVertexCount = Math.floor(edgeGroup.getWorldLength() / factor);
        for (const point of edgeGroup.internalVertexQueue()) {
          if (splitPoints.length >= newVertexCount) break;
          splitPoints.push(point);
        }
      }

      if (splitPoints.length > 0) {
        for (const edge of [...edgeGroup.edges]) {
          this.graph.splitEdgeAtInternalPoints(edge, splitPoints);
        }
      }
    }
  }

  /** Port of `Network.annotateTransitPoints` — drives marker shape. */
  private annotateTransitPoints() {
    for (const path of this.paths) {
      const transitSegments = path.segments.filter((s) => s.type === "TRANSIT");
      for (const segment of path.segments) {
        if (segment.type !== "TRANSIT") continue;
        const last = segment.points[segment.points.length - 1];
        const first = segment.points[0];
        if (!first || !last) continue;
        const index = transitSegments.indexOf(segment);
        if (index === 0) {
          first.isBoardPoint = true;
          if (transitSegments.length > 1) last.isTransferPoint = true;
        } else if (index === transitSegments.length - 1) {
          last.isAlightPoint = true;
          if (transitSegments.length > 1) first.isTransferPoint = true;
        } else if (transitSegments.length > 2) {
          first.isTransferPoint = true;
          last.isTransferPoint = true;
        }
      }
    }
  }

  /** Port of `Network.createRenderedSegments` / `createRenderedEdge`. */
  private createRenderedSegments() {
    const lookup = new Map<string, RenderedEdge>();
    this.renderedEdges = [];
    this.renderedSegments = [];
    for (const pattern of this.patterns.values()) pattern.renderedEdges = [];

    const createRenderedEdge = (
      pathSegment: PathSegment,
      gEdge: Edge,
      forwardDir: boolean,
      patterns?: Pattern[],
    ): RenderedEdge => {
      const type = pathSegment.type;
      let key = `${gEdge.id}${forwardDir ? "F" : "R"}_${type}`;
      // non-bus transit keeps one rendered edge per pattern; buses collapse
      if (patterns && patterns[0].route.route_type !== 3) key += `_${patterns[0].id}`;

      const existing = lookup.get(key);
      if (existing) {
        existing.addPathSegment(pathSegment);
        return existing;
      }
      const rEdge = new RenderedEdge(gEdge, forwardDir, type);
      if (patterns) {
        for (const pattern of patterns) {
          pattern.addRenderedEdge(rEdge);
          rEdge.addPattern(pattern);
        }
        rEdge.mode = patterns[0].route.route_type;
      }
      gEdge.addRenderedEdge(rEdge);
      rEdge.addPathSegment(pathSegment);
      this.renderedEdges.push(rEdge);
      lookup.set(key, rEdge);
      return rEdge;
    };

    const createRenderedSegment = (pathSegment: PathSegment, patterns?: Pattern[]) => {
      const rSegment = new RenderedSegment(pathSegment);
      for (const { graphEdge, forward: fwd } of pathSegment.edges) {
        rSegment.renderedEdges.push(
          createRenderedEdge(pathSegment, graphEdge, fwd, patterns),
        );
      }
      if (patterns) {
        rSegment.patterns = patterns;
        rSegment.mode = patterns[0].route.route_type;
      }
      pathSegment.renderedSegments.push(rSegment);
      this.renderedSegments.push(rSegment);
    };

    for (const path of this.paths) {
      for (const pathSegment of path.segments) {
        pathSegment.renderedSegments = [];
        if (pathSegment.type === "TRANSIT") {
          const busPatterns: Pattern[] = [];
          for (const pattern of pathSegment.getPatterns()) {
            if (pattern.route.route_type === 3) busPatterns.push(pattern);
            else createRenderedSegment(pathSegment, [pattern]);
          }
          if (busPatterns.length > 0) createRenderedSegment(pathSegment, busPatterns);
        } else {
          createRenderedSegment(pathSegment);
        }
      }
    }

    // walks render behind transit
    this.renderedEdges.sort((a, b) => (a.type === "WALK" ? 1 : 0) - (b.type === "WALK" ? 1 : 0));
  }

  /** Every point that ended up as a graph vertex, for markers and labels. */
  vertexPoints(): NetPoint[] {
    return this.graph.vertices.map((v) => v.point);
  }
}

/**
 * Is `a`–`b` an edge of the Gabriel graph — i.e. is the circle having `ab` as
 * its diameter empty of other points? Gabriel edges are a subset of the
 * Delaunay edges upstream reads off its Voronoi diagram, so this keeps
 * clustering to genuine neighbours without pulling in a triangulation.
 */
function isGabrielPair(a: NetPoint, b: NetPoint, points: NetPoint[]): boolean {
  const cx = (a.world.x + b.world.x) / 2;
  const cy = (a.world.y + b.world.y) / 2;
  const r = distance(a.world.x, a.world.y, b.world.x, b.world.y) / 2;
  for (const p of points) {
    if (p === a || p === b) continue;
    if (distance(p.world.x, p.world.y, cx, cy) < r) return false;
  }
  return true;
}

export type { SegmentType };
