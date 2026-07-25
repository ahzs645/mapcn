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
    this.graph.snapToGrid(this.options.gridCellSize);
    this.graph.sortVertices();

    this.annotateTransitPoints();
    this.createRenderedSegments();

    this.graph.calculateGeometry(this.options.angleConstraint);
    this.graph.apply2DOffsets();
  }

  /**
   * Port of `PointClusterMap`: fold stops closer than `mergeVertexThreshold`
   * into a single MULTI point so a zoomed-out map does not draw five markers on
   * top of each other. Upstream picks candidate pairs off a Voronoi diagram and
   * hard-codes 100 world-metres; with the small point counts here an all-pairs
   * union-find over the configured threshold is equivalent and deterministic.
   */
  private clusterPoints(): NetPoint[] {
    const threshold = this.options.mergeVertexThreshold;
    if (!threshold) return this.baseVertexPoints;

    const candidates = [...this.stops.values()].filter((s) => s.used);
    const parent = new Map<string, string>(candidates.map((s) => [s.id, s.id]));
    const find = (id: string): string => {
      const p = parent.get(id)!;
      if (p === id) return id;
      const root = find(p);
      parent.set(id, root);
      return root;
    };
    for (let i = 0; i < candidates.length; i++) {
      for (let j = i + 1; j < candidates.length; j++) {
        const a = candidates[i];
        const b = candidates[j];
        if (distance(a.world.x, a.world.y, b.world.x, b.world.y) < threshold) {
          parent.set(find(a.id), find(b.id));
        }
      }
    }

    const groups = new Map<string, NetPoint[]>();
    for (const stop of candidates) {
      const root = find(stop.id);
      const arr = groups.get(root);
      if (arr) arr.push(stop);
      else groups.set(root, [stop]);
    }

    const multipoints: NetPoint[] = [];
    for (const [root, members] of groups) {
      if (members.length < 2) continue;
      const multi = new NetPoint(`multi-${root}`, "MULTI", "", members[0].lngLat, members);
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
              if (edge && pointGeom.length > 0) edge.geomCoords = joinGeom(pointGeom);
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
 * Concatenate consecutive inter-stop geometries into one polyline, dropping the
 * duplicated junction coordinate. Upstream keeps only the first sub-geometry
 * when an edge spans several stops (`createInternalVertexPoints`), which loses
 * real-world shape on merged edges; joining is strictly better and matters for
 * the geographic end of the morph.
 */
function joinGeom(pointGeom: Vec[][]): Vec[] {
  const out: Vec[] = [];
  for (const geom of pointGeom) {
    if (geom.length === 0) continue;
    out.push(...(out.length > 0 ? geom.slice(1) : geom));
  }
  return out;
}

export type { SegmentType };
