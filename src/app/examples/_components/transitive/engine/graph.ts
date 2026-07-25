/**
 * The network graph — a port of transitive.js `lib/graph/*` and the parts of
 * `lib/renderer/renderededge.js` that participate in layout.
 *
 * This is the piece the previous implementation did not have. Instead of
 * reading hand-authored schematic coordinates out of a data file, the schematic
 * is *derived*:
 *
 *   1. `pruneVertices` fuses degree-2 chains (Graph.pruneVertices/mergeEdges)
 *   2. `snapToGrid` snaps vertices to a grid and merges coincident ones
 *   3. `calculateGeometry` constrains every edge's two endpoint angles to a
 *      multiple of `angleConstraint` (45° ⇒ octolinear) and places ONE elbow at
 *      the intersection of the two constrained rays, rotating an endpoint angle
 *      in `angleConstraint` steps until the rays actually meet (Edge.adjustTo/
 *      FromAngle)
 *   4. `apply2DOffsets` bundles collinear edge-ends by an EXACT alignment id
 *      (`angleDeg + '_y' + yIntercept`, exact because step 3 quantised the
 *      angles), splits bundles that do not overlap along the alignment, and
 *      orders the lanes topologically via `initComparisons`
 *
 * Coordinates are spherical-mercator metres throughout (see ./geom).
 */

import {
  angleFromThreePoints,
  ccw,
  distance,
  forward,
  fuzzyEquals,
  getVectorAngle,
  isOutwardVector,
  normalizeVector,
  rayIntersection,
  type LngLat,
  type Vec,
} from "./geom";

// ── points ────────────────────────────────────────────────────────────────────

export type PointType = "STOP" | "PLACE" | "MULTI";

export type RouteInfo = {
  route_id: string;
  route_short_name: string;
  route_long_name: string;
  route_type: number;
  route_color: string;
};

/** A stop, a place, or a cluster of stops merged into one marker. */
export class NetPoint {
  id: string;
  type: PointType;
  name: string;
  lngLat: LngLat;
  /** geographic position in mercator metres (never moved by layout) */
  world: Vec;
  /** members of a MULTI point */
  members: NetPoint[] = [];
  /** set on a STOP that was folded into a MULTI by point clustering */
  multipoint: NetPoint | null = null;

  graphVertex: Vertex | null = null;
  used = false;
  isSegmentEndPoint = false;
  isBoardPoint = false;
  isAlightPoint = false;
  isTransferPoint = false;

  /** endpoint coordinates contributed by each rendered edge, keyed like
   * upstream's `patternRenderData` so a shared bundle counts once */
  renderData = new Map<string, Vec>();

  constructor(
    id: string,
    type: PointType,
    name: string,
    lngLat: LngLat,
    members: NetPoint[] = [],
  ) {
    this.id = id;
    this.type = type;
    this.name = name;
    this.lngLat = lngLat;
    this.members = members;
    if (type === "MULTI" && members.length > 0) {
      const x = members.reduce((a, p) => a + p.world.x, 0) / members.length;
      const y = members.reduce((a, p) => a + p.world.y, 0) / members.length;
      this.world = { x, y };
      this.lngLat = members[0].lngLat;
    } else {
      this.world = forward(lngLat);
    }
  }

  private any(fn: (p: NetPoint) => boolean): boolean {
    if (this.type === "MULTI") return this.members.some(fn);
    return false;
  }

  containsSegmentEndPoint(): boolean {
    return this.isSegmentEndPoint || this.any((p) => p.isSegmentEndPoint);
  }
  /** the journey origin / destination place (never collapsed into a transfer) */
  containsFromPoint(): boolean {
    return (this.type === "PLACE" && this.id === "from") || this.any((p) => p.id === "from");
  }
  containsToPoint(): boolean {
    return (this.type === "PLACE" && this.id === "to") || this.any((p) => p.id === "to");
  }
  containsBoardPoint(): boolean {
    return this.isBoardPoint || this.any((p) => p.isBoardPoint);
  }
  containsAlightPoint(): boolean {
    return this.isAlightPoint || this.any((p) => p.isAlightPoint);
  }
  containsTransferPoint(): boolean {
    return this.isTransferPoint || this.any((p) => p.isTransferPoint);
  }
  /** the name shown on the map — shortest member name for a cluster */
  displayName(): string {
    if (this.type !== "MULTI") return this.name;
    return this.members.reduce(
      (best, p) => (best === "" || p.name.length < best.length ? p.name : best),
      "",
    );
  }
}

// ── patterns & path segments ─────────────────────────────────────────────────

export class Pattern {
  id: string;
  route: RouteInfo;
  stops: NetPoint[] = [];
  /** geometry between stops i and i+1, in mercator metres */
  interStopGeometry: Vec[][] = [];
  renderedEdges: RenderedEdge[] = [];

  constructor(id: string, route: RouteInfo) {
    this.id = id;
    this.route = route;
  }

  addRenderedEdge(rEdge: RenderedEdge) {
    if (!this.renderedEdges.includes(rEdge)) this.renderedEdges.push(rEdge);
  }

  /** Port of `RoutePattern.offsetAlignment` — offsets the whole pattern. */
  offsetAlignment(alignmentId: string, offset: number) {
    for (const rEdge of this.renderedEdges) rEdge.offsetAlignment(alignmentId, offset);
  }
}

export type SegmentType = "TRANSIT" | "WALK";

let segmentSeq = 0;
let rEdgeSeq = 0;
let vertexSeq = 0;
let edgeSeq = 0;

/**
 * Reset the id sequences. Ids are not just diagnostics: `bundleSorter` breaks
 * ties on the joined pattern/path-segment id string, so a network built with
 * the counters at 40 can order its lanes differently from the same network
 * built with them at 0. Left global they leak across networks — which shows up
 * as a React hydration mismatch, because the server has built more networks
 * than the freshly-loaded client. `Network` resets them before it builds, and
 * construction is synchronous, so every network numbers itself from zero.
 */
export function resetIdSequences(): void {
  segmentSeq = 0;
  rEdgeSeq = 0;
  vertexSeq = 0;
  edgeSeq = 0;
}

export class PathSegment {
  id = segmentSeq++;
  type: SegmentType;
  points: NetPoint[] = [];
  edges: Array<{ forward: boolean; graphEdge: Edge }> = [];
  patterns: Array<{ pattern: Pattern; fromIndex: number; toIndex: number }> = [];
  renderedSegments: RenderedSegment[] = [];
  /** the journey this segment belongs to (drives focus) */
  journeyId: string | null = null;

  constructor(type: SegmentType, journeyId: string | null) {
    this.type = type;
    this.journeyId = journeyId;
  }

  addPattern(pattern: Pattern, fromIndex: number, toIndex: number) {
    if (toIndex - fromIndex + 1 > this.points.length) {
      this.points = [];
      let last: NetPoint | null = null;
      for (let i = fromIndex; i <= toIndex; i++) {
        const stop = pattern.stops[i];
        if (last !== stop) this.points.push(stop);
        last = stop;
      }
    }
    this.patterns.push({ pattern, fromIndex, toIndex });
  }

  getPatterns(): Pattern[] {
    return this.patterns.map((p) => p.pattern);
  }

  getFromIndex(pattern: Pattern): number {
    return this.patterns.find((p) => p.pattern === pattern)?.fromIndex ?? 0;
  }

  addEdge(graphEdge: Edge, originVertex: Vertex) {
    this.edges.push({ forward: originVertex === graphEdge.fromVertex, graphEdge });
  }

  getEdgeIndex(graphEdge: Edge): number {
    return this.edges.findIndex((e) => e.graphEdge === graphEdge);
  }

  insertEdgeAt(index: number, graphEdge: Edge, originVertex: Vertex) {
    this.edges.splice(index, 0, {
      forward: originVertex === graphEdge.fromVertex,
      graphEdge,
    });
  }

  removeEdge(graphEdge: Edge) {
    const i = this.getEdgeIndex(graphEdge);
    if (i !== -1) this.edges.splice(i, 1);
  }
}

// ── rendered edges / segments ────────────────────────────────────────────────

export class RenderedEdge {
  id = rEdgeSeq++;
  graphEdge: Edge;
  forward: boolean;
  type: SegmentType;
  patterns: Pattern[] = [];
  pathSegments: PathSegment[] = [];
  patternIds = "";
  pathSegmentIds = "";
  mode: number | null = null;
  /** bundle offsets, in line-width units (see apply2DOffsets) */
  fromOffset = 0;
  toOffset = 0;

  constructor(graphEdge: Edge, forward: boolean, type: SegmentType) {
    this.graphEdge = graphEdge;
    this.forward = forward;
    this.type = type;
  }

  getType() {
    return this.type;
  }

  bundlerId(): string {
    return this.patternIds || this.pathSegmentIds;
  }

  addPattern(pattern: Pattern) {
    if (this.patterns.includes(pattern)) return;
    this.patterns.push(pattern);
    this.patternIds = this.patterns
      .map((p) => p.id)
      .sort()
      .join(",");
  }

  addPathSegment(segment: PathSegment) {
    if (this.pathSegments.includes(segment)) return;
    this.pathSegments.push(segment);
    this.pathSegmentIds = this.pathSegments
      .map((s) => s.id)
      .sort((a, b) => a - b)
      .join(",");
  }

  clearOffsets() {
    this.fromOffset = 0;
    this.toOffset = 0;
  }

  getAlignmentVector(alignmentId: string): Vec | null {
    if (this.graphEdge.fromAlignmentId === alignmentId) return this.graphEdge.fromVector;
    if (this.graphEdge.toAlignmentId === alignmentId) return this.graphEdge.toVector;
    return null;
  }

  /** Port of `RenderedEdge.offsetAlignment`. */
  offsetAlignment(alignmentId: string, offset: number) {
    if (this.graphEdge.fromAlignmentId === alignmentId) {
      this.fromOffset = isOutwardVector(this.graphEdge.fromVector) ? offset : -offset;
    }
    if (this.graphEdge.toAlignmentId === alignmentId) {
      this.toOffset = isOutwardVector(this.graphEdge.toVector) ? offset : -offset;
    }
  }

  /** Port of `RenderedEdge.findExtension` — the continuation of this bundle. */
  findExtension(vertex: Vertex): RenderedEdge | undefined {
    const incident = vertex.incidentEdges(this.graphEdge);
    for (const edge of incident) {
      for (const rEdge of edge.renderedEdges) {
        if (rEdge.bundlerId() === this.bundlerId()) return rEdge;
      }
    }
    return undefined;
  }
}

export class RenderedSegment {
  pathSegment: PathSegment;
  renderedEdges: RenderedEdge[] = [];
  patterns: Pattern[] = [];
  type: SegmentType;
  mode: number | null = null;

  constructor(pathSegment: PathSegment) {
    this.pathSegment = pathSegment;
    this.type = pathSegment.type;
  }
}

// ── vertices & edges ─────────────────────────────────────────────────────────

export class Vertex {
  id = vertexSeq++;
  point: NetPoint;
  x: number;
  y: number;
  edges: Edge[] = [];
  isInternal = false;

  constructor(point: NetPoint, x: number, y: number) {
    this.point = point;
    point.graphVertex = this;
    this.x = x;
    this.y = y;
  }

  incidentEdges(exclude?: Edge): Edge[] {
    return this.edges.filter((e) => e !== exclude);
  }

  addEdge(edge: Edge) {
    if (!this.edges.includes(edge)) this.edges.push(edge);
  }

  removeEdge(edge: Edge) {
    const i = this.edges.indexOf(edge);
    if (i !== -1) this.edges.splice(i, 1);
  }
}

export class Edge {
  id = edgeSeq++;
  pointArray: NetPoint[];
  fromVertex: Vertex;
  toVertex: Vertex;
  segmentType: SegmentType;
  pathSegments: PathSegment[] = [];
  renderedEdges: RenderedEdge[] = [];
  /** the group of edges sharing these two vertices (see EdgeGroup) */
  edgeGroup: EdgeGroup | null = null;
  /** true for sub-edges produced by `splitEdgeAtInternalPoints` */
  isInternal = false;

  /** real-world geometry from → to, mercator metres (undefined ⇒ straight) */
  geomCoords: Vec[] | null = null;
  /** per-stop geometry captured while populating, converted to geomCoords */
  pointGeom: Vec[][] | null = null;

  // computed by calculateGeometry
  fromAngle = 0;
  toAngle = 0;
  fromVector: Vec = { x: 1, y: 0 };
  toVector: Vec = { x: -1, y: 0 };
  fromRightVector: Vec = { x: 0, y: -1 };
  toRightVector: Vec = { x: 0, y: 1 };
  elbow: Vec | null = null;
  fromAlignmentId = "";
  toAlignmentId = "";

  private worldLength: number | null = null;
  private worldMidpoint: Vec | null = null;
  private pointsBeforeMidpoint = 0;
  private pointsAfterMidpoint = 0;
  private angleConstraintR = Math.PI / 4;
  private constrainedFromAngle = 0;
  private constrainedToAngle = 0;
  private fx = 0;
  private fy = 0;
  private tx = 0;
  private ty = 0;
  private fvx = 1;
  private fvy = 0;
  private tvx = -1;
  private tvy = 0;

  constructor(
    pointArray: NetPoint[],
    fromVertex: Vertex,
    toVertex: Vertex,
    segmentType: SegmentType,
  ) {
    this.pointArray = pointArray;
    this.fromVertex = fromVertex;
    this.toVertex = toVertex;
    this.segmentType = segmentType;
  }

  addPathSegment(segment: PathSegment) {
    this.pathSegments.push(segment);
  }

  copyPathSegments(base: Edge) {
    for (const s of base.pathSegments) this.addPathSegment(s);
  }

  getPathSegmentIds(): string {
    return this.pathSegments
      .map((s) => s.id)
      .sort((a, b) => a - b)
      .join(",");
  }

  addRenderedEdge(rEdge: RenderedEdge) {
    if (!this.renderedEdges.includes(rEdge)) this.renderedEdges.push(rEdge);
  }

  /** straight-line vertex-to-vertex length, in mercator metres */
  getLength(): number {
    return distance(
      this.fromVertex.x,
      this.fromVertex.y,
      this.toVertex.x,
      this.toVertex.y,
    );
  }

  hasTransit(): boolean {
    return this.pathSegments.some((s) => s.type === "TRANSIT");
  }

  oppositeVertex(vertex: Vertex): Vertex | null {
    if (vertex === this.toVertex) return this.fromVertex;
    if (vertex === this.fromVertex) return this.toVertex;
    return null;
  }

  commonVertex(edge: Edge): Vertex | null {
    if (this.fromVertex === edge.fromVertex || this.fromVertex === edge.toVertex) {
      return this.fromVertex;
    }
    if (this.toVertex === edge.fromVertex || this.toVertex === edge.toVertex) {
      return this.toVertex;
    }
    return null;
  }

  getVector(vertex: Vertex): Vec | null {
    if (vertex === this.fromVertex) return this.fromVector;
    if (vertex === this.toVertex) return this.toVector;
    return null;
  }

  replaceVertex(oldVertex: Vertex, newVertex: Vertex) {
    if (oldVertex === this.fromVertex) this.fromVertex = newVertex;
    if (oldVertex === this.toVertex) this.toVertex = newVertex;
  }

  private calculateWorldLengthAndMidpoint() {
    const all = [this.fromVertex.point, ...this.pointArray, this.toVertex.point];
    this.worldLength = 0;
    for (let i = 0; i < all.length - 1; i++) {
      this.worldLength += distance(
        all[i].world.x,
        all[i].world.y,
        all[i + 1].world.x,
        all[i + 1].world.y,
      );
    }
    if (this.worldLength === 0) {
      this.worldMidpoint = { ...this.fromVertex.point.world };
      return;
    }
    let travelled = 0;
    for (let i = 0; i < all.length - 1; i++) {
      const d = distance(
        all[i].world.x,
        all[i].world.y,
        all[i + 1].world.x,
        all[i + 1].world.y,
      );
      if ((travelled + d) / this.worldLength >= 0.5) {
        const t = (0.5 - travelled / this.worldLength) / (d / this.worldLength);
        this.worldMidpoint = {
          x: all[i].world.x + t * (all[i + 1].world.x - all[i].world.x),
          y: all[i].world.y + t * (all[i + 1].world.y - all[i].world.y),
        };
        this.pointsBeforeMidpoint = i;
        this.pointsAfterMidpoint = this.pointArray.length - i;
        return;
      }
      travelled += d;
    }
    this.worldMidpoint = { ...this.toVertex.point.world };
  }

  getWorldLength(): number {
    if (this.worldLength === null) this.calculateWorldLengthAndMidpoint();
    return this.worldLength!;
  }

  getWorldMidpoint(): Vec {
    if (!this.worldMidpoint) this.calculateWorldLengthAndMidpoint();
    return this.worldMidpoint!;
  }

  /**
   * THE schematic layout step — port of `Edge.calculateGeometry`.
   *
   * Both endpoint angles are snapped to a multiple of `angleConstraint`,
   * pointing roughly at the edge's shape-point midpoint. If the two constrained
   * rays do not intersect ahead of both endpoints, the endpoint with the
   * *smaller* angular error is kept and the other is rotated in whole
   * `angleConstraint` steps until they do. The intersection is the elbow.
   */
  calculateGeometry(angleConstraintDeg: number) {
    const angleConstraint = angleConstraintDeg || 45;
    this.angleConstraintR = (angleConstraint * Math.PI) / 180;
    this.elbow = null;

    this.fx = this.fromVertex.point.world.x;
    this.fy = this.fromVertex.point.world.y;
    this.tx = this.toVertex.point.world.x;
    this.ty = this.toVertex.point.world.y;

    const midpoint = this.getWorldMidpoint();

    const targetFromAngle = getVectorAngle(midpoint.x - this.fx, midpoint.y - this.fy);
    this.constrainedFromAngle =
      Math.round(targetFromAngle / this.angleConstraintR) * this.angleConstraintR;
    const fromAngleDelta = Math.abs(this.constrainedFromAngle - targetFromAngle);
    this.fvx = Math.cos(this.constrainedFromAngle);
    this.fvy = Math.sin(this.constrainedFromAngle);

    const targetToAngle = getVectorAngle(midpoint.x - this.tx, midpoint.y - this.ty);
    this.constrainedToAngle =
      Math.round(targetToAngle / this.angleConstraintR) * this.angleConstraintR;
    const toAngleDelta = Math.abs(this.constrainedToAngle - targetToAngle);
    this.tvx = Math.cos(this.constrainedToAngle);
    this.tvy = Math.sin(this.constrainedToAngle);

    const tol = 0.01;
    const v = normalizeVector({
      x: this.toVertex.x - this.fromVertex.x,
      y: this.toVertex.y - this.fromVertex.y,
    });

    const equalVectors = (x1: number, y1: number, x2: number, y2: number) =>
      Math.abs(x1 - x2) < tol && Math.abs(y1 - y2) < tol;

    if (
      !equalVectors(this.fvx, this.fvy, -this.tvx, -this.tvy) ||
      !equalVectors(this.fvx, this.fvy, v.x, v.y)
    ) {
      const isect = this.computeEndpointIntersection();
      if (isect.intersect) {
        this.elbow = { x: this.fx + isect.u * this.fvx, y: this.fy + isect.u * this.fvy };
      } else if (Math.abs(fromAngleDelta - toAngleDelta) > 0.087) {
        if (fromAngleDelta < toAngleDelta) this.adjustToAngle();
        else this.adjustFromAngle();
      } else if (this.pointsAfterMidpoint < this.pointsBeforeMidpoint) {
        this.adjustToAngle();
      } else {
        this.adjustFromAngle();
      }
    }

    this.fromAngle = this.constrainedFromAngle;
    this.toAngle = this.constrainedToAngle;
    this.calculateVectors();
    this.calculateAlignmentIds();
  }

  private computeEndpointIntersection() {
    return rayIntersection(
      this.fx,
      this.fy,
      this.fvx,
      this.fvy,
      this.tx,
      this.ty,
      this.tvx,
      this.tvy,
    );
  }

  private adjustToAngle() {
    const isCcw = ccw(
      this.fx,
      this.fy,
      this.fx + this.fvx,
      this.fy + this.fvy,
      this.tx,
      this.ty,
    );
    const delta = isCcw > 0 ? this.angleConstraintR : -this.angleConstraintR;
    let isect = this.computeEndpointIntersection();
    for (let i = 0; i < 100; i++) {
      this.constrainedToAngle += delta;
      this.tvx = Math.cos(this.constrainedToAngle);
      this.tvy = Math.sin(this.constrainedToAngle);
      isect = this.computeEndpointIntersection();
      if (isect.intersect) break;
    }
    this.elbow = { x: this.fx + isect.u * this.fvx, y: this.fy + isect.u * this.fvy };
  }

  private adjustFromAngle() {
    const isCcw = ccw(
      this.tx,
      this.ty,
      this.tx + this.tvx,
      this.ty + this.tvy,
      this.fx,
      this.fy,
    );
    const delta = isCcw > 0 ? this.angleConstraintR : -this.angleConstraintR;
    let isect = this.computeEndpointIntersection();
    for (let i = 0; i < 100; i++) {
      this.constrainedFromAngle += delta;
      this.fvx = Math.cos(this.constrainedFromAngle);
      this.fvy = Math.sin(this.constrainedFromAngle);
      isect = this.computeEndpointIntersection();
      if (isect.intersect) break;
    }
    this.elbow = { x: this.fx + isect.u * this.fvx, y: this.fy + isect.u * this.fvy };
  }

  private calculateVectors() {
    this.fromVector = { x: Math.cos(this.fromAngle), y: Math.sin(this.fromAngle) };
    this.fromRightVector = { x: this.fromVector.y, y: -this.fromVector.x };
    this.toVector = {
      x: Math.cos(this.toAngle + Math.PI),
      y: Math.sin(this.toAngle + Math.PI),
    };
    this.toRightVector = { x: this.toVector.y, y: -this.toVector.x };
  }

  /**
   * Exact identifier for the infinite line an edge-end lies on. Exact — not
   * tolerance-based — because `calculateGeometry` has already quantised the
   * angle, so two collinear ends produce byte-identical ids.
   */
  static calculateAlignmentId(x: number, y: number, angle: number): string {
    let angleD = Math.round((angle * 180) / Math.PI);
    if (angleD > 90) angleD -= 180;
    if (angleD <= -90) angleD += 180;
    // NB: the vertical case is keyed on the raw x, not a rounded one — upstream
    // rounds only the y-intercept, and rounding x too silently bundles vertical
    // alignments up to a metre apart whenever the grid is not snapping.
    if (angleD === 90) return `90_x${x}`;
    return `${angleD}_y${Math.round(y - x * Math.tan(angle))}`;
  }

  private calculateAlignmentIds() {
    this.fromAlignmentId = Edge.calculateAlignmentId(
      this.fromVertex.x,
      this.fromVertex.y,
      this.fromAngle,
    );
    this.toAlignmentId = Edge.calculateAlignmentId(
      this.toVertex.x,
      this.toVertex.y,
      this.toAngle,
    );
  }

  /**
   * Extent of this edge along one of its alignments. Two edges only share a
   * bundle if their ranges overlap — this is what stops a route that merely
   * *touches* a trunk's infinite line from being drawn as one of its lanes.
   */
  getAlignmentRange(alignmentId: string): { min: number; max: number } | null {
    let p1: { x: number; y: number };
    let p2: { x: number; y: number };
    if (alignmentId === this.fromAlignmentId) {
      p1 = this.fromVertex;
      p2 = this.elbow ?? this.toVertex;
    } else if (alignmentId === this.toAlignmentId) {
      p1 = this.toVertex;
      p2 = this.elbow ?? this.fromVertex;
    } else {
      return null;
    }
    if (alignmentId.substring(0, 2) === "90") {
      return { min: Math.min(p1.y, p2.y), max: Math.max(p1.y, p2.y) };
    }
    return { min: Math.min(p1.x, p2.x), max: Math.max(p1.x, p2.x) };
  }

  isStraight(): boolean {
    const tol = 0.00001;
    return (
      Math.abs(this.fromVector.x - this.toVector.x) < tol &&
      Math.abs(this.fromVector.y - this.toVector.y) < tol
    );
  }

  /** Interior angle swept at the elbow (port of `getElbowAngle`). */
  getElbowAngle(): number {
    const cx = this.fromVector.x - this.toVector.x;
    const cy = this.fromVector.y - this.toVector.y;
    return Math.asin(Math.min(1, Math.sqrt(cx * cx + cy * cy) / 2)) * 2;
  }
}

// ── edge groups ──────────────────────────────────────────────────────────────

/**
 * Port of `lib/graph/edgegroup.js` — the edges that share the same two vertices
 * and segment type. The group is what decides where *internal* vertices go:
 * `Network.createInternalVertexPoints` asks each group for the pass-through
 * points most worth promoting to real vertices, in priority order, and splits
 * every edge in the group at the same set of points so the lanes stay parallel.
 */
export class EdgeGroup {
  fromVertex: Vertex;
  toVertex: Vertex;
  type: SegmentType;
  edges: Edge[] = [];
  /** points present on *every* edge of the group (null until the first add) */
  commonPoints: NetPoint[] | null = null;
  private worldLength = 0;

  constructor(fromVertex: Vertex, toVertex: Vertex, type: SegmentType) {
    this.fromVertex = fromVertex;
    this.toVertex = toVertex;
    this.type = type;
  }

  addEdge(edge: Edge) {
    this.edges.push(edge);
    edge.edgeGroup = this;
    this.worldLength = Math.max(this.worldLength, edge.getWorldLength());
    if (this.commonPoints === null) {
      this.commonPoints = edge.pointArray.slice();
    } else {
      // NOTE: upstream *concatenates* the intersection onto the running array
      // rather than replacing it, so a group of >1 edges accumulates duplicate
      // points and enqueues each of them twice. Intersecting is what the
      // comment there describes and what the split actually wants.
      this.commonPoints = this.commonPoints.filter((pt) =>
        edge.pointArray.includes(pt),
      );
    }
  }

  getWorldLength(): number {
    return this.worldLength;
  }

  hasTransit(): boolean {
    return this.edges.some((edge) => edge.hasTransit());
  }

  /**
   * Port of `getInternalVertexPQ` — the group's pass-through points ordered
   * best-first. The weight favours points that are far from their neighbours
   * (relative to the run) and that sit on a sharp bend, which is what makes the
   * promoted vertices the ones that carry the corridor's shape.
   *
   * Upstream pulls these off a binary heap, whose order among equal weights is
   * unspecified; sorting with an index tiebreak keeps the result deterministic
   * (and therefore keeps server and client renders identical).
   */
  internalVertexQueue(): NetPoint[] {
    const all = [this.fromVertex.point, ...(this.commonPoints ?? []), this.toVertex.point];
    const scored: Array<{ point: NetPoint; weight: number; index: number }> = [];
    for (let i = 1; i < all.length - 1; i++) {
      scored.push({ point: all[i], weight: this.internalVertexWeight(all, i), index: i });
    }
    scored.sort((a, b) => b.weight - a.weight || a.index - b.index);
    return scored.map((s) => s.point);
  }

  private internalVertexWeight(points: NetPoint[], index: number): number {
    const { x: x1, y: y1 } = points[index - 1].world;
    const { x: x2, y: y2 } = points[index].world;
    const { x: x3, y: y3 } = points[index + 1].world;
    const inDist = distance(x1, y1, x2, y2);
    const outDist = distance(x2, y2, x3, y3);
    const theta = angleFromThreePoints(x1, y1, x2, y2, x3, y3);
    const edgeLen = this.getWorldLength();
    return inDist / edgeLen + outDist / edgeLen + Math.abs(Math.PI - theta) / Math.PI;
  }
}

// ── alignment bundles ────────────────────────────────────────────────────────

class AlignmentBundle {
  items: RenderedEdge[] = [];
  min = Number.MAX_VALUE;
  max = -Number.MAX_VALUE;

  addEdge(rEdge: RenderedEdge, min: number, max: number) {
    if (!this.items.includes(rEdge)) this.items.push(rEdge);
    this.min = Math.min(this.min, min);
    this.max = Math.max(this.max, max);
  }

  rangeOverlaps(min: number, max: number): boolean {
    return this.min < max && min < this.max;
  }
}

// ── the graph ────────────────────────────────────────────────────────────────

export class Graph {
  vertices: Vertex[] = [];
  edges: Edge[] = [];
  /** edges sharing the same two vertices and segment type */
  edgeGroups = new Map<string, EdgeGroup>();
  private bundleComparisons = new Map<string, number>();
  private currentAlignmentId = "";

  constructor(vertexPoints: NetPoint[]) {
    for (const point of vertexPoints) this.addVertex(point);
  }

  addVertex(point: NetPoint, x?: number, y?: number): Vertex {
    const vertex = new Vertex(point, x ?? point.world.x, y ?? point.world.y);
    this.vertices.push(vertex);
    return vertex;
  }

  private edgeGroupKey(edge: Edge, segmentType: SegmentType): string {
    const a = edge.fromVertex.id;
    const b = edge.toVertex.id;
    return a < b ? `${segmentType}_${a}_${b}` : `${segmentType}_${b}_${a}`;
  }

  addEdge(
    points: NetPoint[],
    from: Vertex,
    to: Vertex,
    segmentType: SegmentType,
  ): Edge | undefined {
    if (!this.vertices.includes(from) || !this.vertices.includes(to)) return undefined;
    const edge = new Edge(points, from, to, segmentType);
    this.edges.push(edge);
    from.addEdge(edge);
    to.addEdge(edge);
    const key = this.edgeGroupKey(edge, segmentType);
    let group = this.edgeGroups.get(key);
    if (!group) {
      group = new EdgeGroup(from, to, segmentType);
      this.edgeGroups.set(key, group);
    }
    group.addEdge(edge);
    return edge;
  }

  removeEdge(edge: Edge) {
    const i = this.edges.indexOf(edge);
    if (i !== -1) this.edges.splice(i, 1);
    for (const segment of edge.pathSegments) segment.removeEdge(edge);
    edge.fromVertex.removeEdge(edge);
    edge.toVertex.removeEdge(edge);
    // Upstream leaves the edge in its group, so a group emptied by pruning is
    // still walked by createInternalVertexPoints and can graft sub-edges of a
    // deleted edge back into the graph. Detaching keeps the groups in step with
    // `this.edges`.
    const group = edge.edgeGroup;
    if (group) {
      const g = group.edges.indexOf(edge);
      if (g !== -1) group.edges.splice(g, 1);
      if (group.edges.length === 0) {
        for (const [key, value] of this.edgeGroups) {
          if (value === group) this.edgeGroups.delete(key);
        }
      }
    }
  }

  /**
   * Port of `Graph.splitEdgeAtInternalPoints` — promote a set of the edge's
   * internal points to real vertices, replacing the edge by the N+1 sub-edges
   * between them. Each sub-edge gets its own share of the parent's per-stop
   * geometry, and the containing path segments have the sub-edge sequence
   * spliced in where the parent used to be.
   */
  splitEdgeAtInternalPoints(edge: Edge, points: NetPoint[]) {
    let subEdgePoints: NetPoint[] = [];
    let fromVertex = edge.fromVertex;
    let geom: Vec[][] = [];
    const created: Array<{ fromVertex: Vertex; graphEdge: Edge }> = [];

    const emit = (toVertex: Vertex) => {
      const newEdge = this.addEdge(subEdgePoints, fromVertex, toVertex, edge.segmentType);
      if (!newEdge) return;
      newEdge.isInternal = true;
      newEdge.copyPathSegments(edge);
      if (geom.length > 0) newEdge.geomCoords = joinGeom(geom);
      created.push({ fromVertex, graphEdge: newEdge });
    };

    edge.pointArray.forEach((point, i) => {
      if (edge.pointGeom && i < edge.pointGeom.length) geom.push(edge.pointGeom[i]);
      if (!points.includes(point)) {
        subEdgePoints.push(point);
        return;
      }
      const newVertex = point.graphVertex ?? this.addVertex(point);
      newVertex.isInternal = true;
      emit(newVertex);
      subEdgePoints = [];
      fromVertex = newVertex;
      geom = [];
    });

    if (edge.pointGeom && edge.pointArray.length < edge.pointGeom.length) {
      geom.push(edge.pointGeom[edge.pointArray.length]);
    }
    emit(edge.toVertex);

    for (const segment of edge.pathSegments) {
      const indexInSegment = segment.getEdgeIndex(edge);
      if (indexInSegment === -1) continue;
      const forwardDir = segment.edges[indexInSegment].forward;
      const sequence = forwardDir ? created : [...created].reverse();
      let index = indexInSegment;
      for (const info of sequence) {
        segment.insertEdgeAt(
          index,
          info.graphEdge,
          forwardDir ? info.fromVertex : info.graphEdge.toVertex,
        );
        index++;
      }
    }

    this.removeEdge(edge);
  }

  /**
   * Reuse an existing edge with the same endpoints and internal points, so two
   * patterns running the same stretch share ONE graph edge (and therefore one
   * alignment) — the precondition for a tight parallel bundle.
   */
  getEquivalentEdge(points: NetPoint[], from: Vertex, to: Vertex): Edge | undefined {
    const same = (a: NetPoint[], b: NetPoint[]) =>
      a.length === b.length && a.every((p, i) => p === b[i]);
    for (const edge of this.edges) {
      if (edge.fromVertex === from && edge.toVertex === to && same(points, edge.pointArray)) {
        return edge;
      }
      if (
        edge.fromVertex === to &&
        edge.toVertex === from &&
        same([...points].reverse(), edge.pointArray)
      ) {
        return edge;
      }
    }
    return undefined;
  }

  /**
   * Port of `NetworkGraph.collapseTransfers` — merge the two endpoints of any
   * short WALK edge into one MULTI point, so a street transfer between two
   * adjacent stations reads as a single interchange rather than two markers
   * joined by a stub.
   *
   * This step is live in the 2014 build behind conveyal's public demo (called
   * from `createGraph` with `gridCellSize / 2`) but is commented out in
   * transitive.js @HEAD, which is why the demo shows one "Farragut North Area"
   * node where @HEAD shows two. Off by default to match @HEAD; set
   * `collapseTransferThreshold` to opt in.
   */
  collapseTransfers(threshold: number) {
    if (!threshold) return;
    for (const edge of [...this.edges]) {
      if (
        edge.getLength() > threshold ||
        edge.fromVertex.point.containsFromPoint() ||
        edge.fromVertex.point.containsToPoint() ||
        edge.toVertex.point.containsFromPoint() ||
        edge.toVertex.point.containsToPoint()
      ) {
        continue;
      }
      const allWalk =
        edge.pathSegments.length > 0 &&
        edge.pathSegments.every((segment) => segment.type === "WALK");
      if (allWalk) this.mergeVertices([edge.fromVertex, edge.toVertex]);
    }
  }

  /** Port of `Graph.pruneVertices` — fuse degree-2 pass-through chains. */
  pruneVertices() {
    for (const vertex of [...this.vertices]) {
      if (vertex.point.containsSegmentEndPoint()) continue;

      const opposites: Vertex[] = [];
      const bundles = new Map<string, Edge[]>();
      for (const edge of vertex.edges) {
        const key = edge.getPathSegmentIds();
        const arr = bundles.get(key);
        if (arr) arr.push(edge);
        else bundles.set(key, [edge]);
        const opp = edge.oppositeVertex(vertex);
        if (opp && !opposites.includes(opp)) opposites.push(opp);
      }
      if (opposites.length !== 2) continue;
      for (const arr of bundles.values()) {
        if (arr.length === 2) this.mergeEdges(arr[0], arr[1]);
      }
    }
  }

  private mergeEdges(edge1: Edge, edge2: Edge) {
    if (edge1.fromVertex === edge2.toVertex && edge2.fromVertex === edge1.toVertex) return;
    if (edge1.fromVertex === edge2.toVertex) {
      this.mergeEdges(edge2, edge1);
      return;
    }
    if (edge1.toVertex !== edge2.fromVertex) return;

    const internalPoints = [
      ...edge1.pointArray,
      edge1.toVertex.point,
      ...edge2.pointArray,
    ];
    const newEdge = this.addEdge(
      internalPoints,
      edge1.fromVertex,
      edge2.toVertex,
      edge1.segmentType,
    );
    if (!newEdge) return;
    newEdge.pathSegments = edge1.pathSegments;
    for (const segment of newEdge.pathSegments) {
      const i = segment.getEdgeIndex(edge1);
      if (i !== -1) segment.insertEdgeAt(i, newEdge, newEdge.fromVertex);
    }
    if (edge1.geomCoords && edge2.geomCoords) {
      newEdge.geomCoords = edge1.geomCoords.concat(
        edge2.geomCoords.length > 0 ? edge2.geomCoords.slice(1) : [],
      );
    }
    // upstream drops pointGeom here, which leaves any sub-edge later split out
    // of the merged edge with no real-world geometry at all
    if (edge1.pointGeom && edge2.pointGeom) {
      newEdge.pointGeom = [...edge1.pointGeom, ...edge2.pointGeom];
    }
    this.removeEdge(edge1);
    this.removeEdge(edge2);
  }

  /** Port of `Graph.snapToGrid` — quantise vertex positions, merge collisions. */
  snapToGrid(cellSize: number) {
    if (!cellSize) return;
    const cells = new Map<string, Vertex[]>();
    for (const vertex of this.vertices) {
      vertex.x = Math.round(vertex.x / cellSize) * cellSize;
      vertex.y = Math.round(vertex.y / cellSize) * cellSize;
      const key = `${vertex.x}_${vertex.y}`;
      const arr = cells.get(key);
      if (arr) arr.push(vertex);
      else cells.set(key, [vertex]);
    }
    for (const arr of cells.values()) if (arr.length > 1) this.mergeVertices(arr);
  }

  /** Port of `Graph.mergeVertices`. Stops and places are never merged. */
  mergeVertices(vertexArray: Vertex[]) {
    const groups: Record<string, Vertex[]> = { MULTI: [], PLACE: [], STOP: [] };
    for (const v of vertexArray) groups[v.point.type]?.push(v);
    if (
      (groups.STOP.length > 0 && groups.PLACE.length > 0) ||
      groups.PLACE.length > 1 ||
      groups.MULTI.length > 0
    ) {
      return;
    }

    let mergePoint: NetPoint | null = null;
    if (groups.STOP.length > 1) {
      mergePoint = new NetPoint(
        `multi-${groups.STOP.map((v) => v.point.id).join("-")}`,
        "MULTI",
        "",
        groups.STOP[0].point.lngLat,
        groups.STOP.map((v) => v.point),
      );
      for (const v of groups.STOP) v.point.multipoint = mergePoint;
    }
    if (!mergePoint) return;

    const merged = new Vertex(mergePoint, 0, 0);
    let xTotal = 0;
    let yTotal = 0;
    for (const vertex of vertexArray) {
      xTotal += vertex.x;
      yTotal += vertex.y;
      for (const edge of [...vertex.edges]) {
        if (
          vertexArray.includes(edge.fromVertex) &&
          vertexArray.includes(edge.toVertex)
        ) {
          this.removeEdge(edge);
          continue;
        }
        edge.replaceVertex(vertex, merged);
        merged.addEdge(edge);
      }
      const i = this.vertices.indexOf(vertex);
      if (i !== -1) this.vertices.splice(i, 1);
    }
    merged.x = xTotal / vertexArray.length;
    merged.y = yTotal / vertexArray.length;
    this.vertices.push(merged);
  }

  sortVertices() {
    const rank = (v: Vertex) =>
      v.point.type === "PLACE" ? 0 : v.point.type === "MULTI" ? 1 : 2;
    this.vertices.sort((a, b) => rank(a) - rank(b));
  }

  calculateGeometry(angleConstraint: number) {
    for (const edge of this.edges) edge.calculateGeometry(angleConstraint);
  }

  // ── 2D line bundling & offsetting ──────────────────────────────────────────

  /**
   * Port of `Graph.apply2DOffsets`. Assigns each rendered edge a from/to offset
   * in *line-width units*; the renderer multiplies by the current stroke width,
   * which is what makes lane spacing pixel-constant at every zoom.
   */
  apply2DOffsets() {
    this.initComparisons();
    for (const edge of this.edges) {
      for (const rEdge of edge.renderedEdges) rEdge.clearOffsets();
    }

    const alignmentBundles = new Map<string, AlignmentBundle[]>();

    const addToBundle = (rEdge: RenderedEdge, alignmentId: string) => {
      const range = rEdge.graphEdge.getAlignmentRange(alignmentId);
      if (!range) return;
      const existing = alignmentBundles.get(alignmentId);
      if (!existing) {
        const bundle = new AlignmentBundle();
        bundle.addEdge(rEdge, range.min, range.max);
        alignmentBundles.set(alignmentId, [bundle]);
        return;
      }
      for (const bundle of existing) {
        if (bundle.rangeOverlaps(range.min, range.max)) {
          bundle.addEdge(rEdge, range.min, range.max);
          return;
        }
      }
      const bundle = new AlignmentBundle();
      bundle.addEdge(rEdge, range.min, range.max);
      existing.push(bundle);
    };

    for (const edge of this.edges) {
      for (const rEdge of edge.renderedEdges) {
        addToBundle(rEdge, edge.fromAlignmentId);
        addToBundle(rEdge, edge.toAlignmentId);
      }
    }

    const bundleSorter = (a: RenderedEdge, b: RenderedEdge): number => {
      const aId = a.bundlerId();
      const bId = b.bundlerId();
      const aVector = a.getAlignmentVector(this.currentAlignmentId);
      const bVector = b.getAlignmentVector(this.currentAlignmentId);
      const isOutward =
        aVector && bVector && isOutwardVector(aVector) && isOutwardVector(bVector)
          ? 1
          : -1;

      const ab = this.bundleComparisons.get(`${aId}_${bId}`);
      if (ab !== undefined) return isOutward * ab;
      const ba = this.bundleComparisons.get(`${bId}_${aId}`);
      if (ba !== undefined) return isOutward * ba;

      // NOTE: upstream has a route_type tiebreak here, but it reads `a.route`
      // and a RenderedEdge never carries one (only a Pattern does), so the
      // branch is unreachable and the id fallback below is what actually
      // orders un-compared lanes. Resolving it to `a.patterns[0].route` — the
      // obvious "fix" — groups lanes by mode and moves buses to the outside of
      // a bundle, which visibly disagrees with transitive. Left dead on
      // purpose; re-enable only as a deliberate styling decision.
      const isForward = a.forward && b.forward ? 1 : -1;
      return isForward * isOutward * (aId < bId ? -1 : 1);
    };

    for (const [alignmentId, bundles] of alignmentBundles) {
      for (const bundle of bundles) {
        if (bundle.items.length <= 1) continue;
        const lw = 1.2;
        const bundleWidth = lw * (bundle.items.length - 1);
        this.currentAlignmentId = alignmentId;
        bundle.items.sort(bundleSorter);
        bundle.items.forEach((rEdge, i) => {
          const offset = -bundleWidth / 2 + i * lw;
          if (rEdge.getType() === "TRANSIT") {
            for (const pattern of rEdge.patterns) {
              pattern.offsetAlignment(alignmentId, offset);
            }
          } else {
            rEdge.offsetAlignment(alignmentId, offset);
          }
        });
      }
    }
  }

  /**
   * Port of `Graph.initComparisons` — walks every vertex and records, for each
   * pair of rendered edges leaving it at the same angle, which one is "left" of
   * the other. This is what keeps lanes nested instead of crossing.
   */
  private initComparisons() {
    this.bundleComparisons.clear();

    for (const vertex of this.vertices) {
      const byAngle = new Map<string, RenderedEdge[]>();
      for (const edge of vertex.incidentEdges()) {
        const angle = edge.fromVertex === vertex ? edge.fromAngle : edge.toAngle;
        const key = ((180 * angle) / Math.PI).toFixed(6);
        const arr = byAngle.get(key);
        if (arr) arr.push(...edge.renderedEdges);
        else byAngle.set(key, [...edge.renderedEdges]);
      }

      for (const rEdges of byAngle.values()) {
        if (rEdges.length < 2) continue;
        for (let i = 0; i < rEdges.length - 1; i++) {
          for (let j = i + 1; j < rEdges.length; j++) {
            const re1 = rEdges[i];
            const re2 = rEdges[j];
            let opp1 = re1.graphEdge.oppositeVertex(vertex);
            let opp2 = re2.graphEdge.oppositeVertex(vertex);
            if (!opp1 || !opp2) continue;

            let isCcw = ccw(opp1.x, opp1.y, vertex.x, vertex.y, opp2.x, opp2.y);
            if (isCcw === 0) {
              const ext1 = re1.findExtension(opp1);
              const ext2 = re2.findExtension(opp2);
              if (ext1) opp1 = ext1.graphEdge.oppositeVertex(opp1) ?? opp1;
              if (ext2) opp2 = ext2.graphEdge.oppositeVertex(opp2) ?? opp2;
              isCcw = ccw(opp1.x, opp1.y, vertex.x, vertex.y, opp2.x, opp2.y);
            }
            isCcw = inverseFactor(re1, re2, vertex) * isCcw;
            if (isCcw > 0) this.storeComparison(re1, re2);
            if (isCcw < 0) this.storeComparison(re2, re1);
          }
        }
      }
    }
  }

  private storeComparison(s1: RenderedEdge, s2: RenderedEdge) {
    this.bundleComparisons.set(`${s1.bundlerId()}_${s2.bundlerId()}`, -1);
    this.bundleComparisons.set(`${s2.bundlerId()}_${s1.bundlerId()}`, 1);
  }

  bounds(): [Vec, Vec] {
    let xmin = Infinity;
    let ymin = Infinity;
    let xmax = -Infinity;
    let ymax = -Infinity;
    for (const v of this.vertices) {
      xmin = Math.min(xmin, v.x);
      ymin = Math.min(ymin, v.y);
      xmax = Math.max(xmax, v.x);
      ymax = Math.max(ymax, v.y);
    }
    return [
      { x: xmin, y: ymin },
      { x: xmax, y: ymax },
    ];
  }
}

/**
 * Concatenate consecutive inter-stop geometries into one polyline, dropping the
 * duplicated junction coordinate. (Upstream concatenates them raw, leaving the
 * junction coordinate in twice.)
 */
export function joinGeom(pointGeom: Vec[][]): Vec[] {
  const out: Vec[] = [];
  for (const geom of pointGeom) {
    if (geom.length === 0) continue;
    out.push(...(out.length > 0 ? geom.slice(1) : geom));
  }
  return out;
}

function inverseFactor(s1: RenderedEdge, s2: RenderedEdge, vertex: Vertex): number {
  return (s1.graphEdge.toVertex === vertex && s2.graphEdge.toVertex === vertex) ||
    (s1.graphEdge.toVertex === vertex && s2.graphEdge.fromVertex === vertex)
    ? -1
    : 1;
}

export { fuzzyEquals };
