/**
 * Frame builder — turns the engine's graph into everything the React layer
 * needs for one zoom level: line geometry in lng/lat, marker boxes in pixels,
 * pass-through stop dots, and route-label anchors.
 *
 * The network is rebuilt only when the *clustering band* changes (transitive
 * rebuilds on every zoomFactor change); within a band the graph is fixed and
 * only the pixel-denominated quantities — lane offsets, corner radius, marker
 * padding — are recomputed, which is what keeps them constant on screen.
 */

import { transitiveData } from "./data";
import { inverse, metresPerPixel, type Vec } from "./engine/geom";
import type { NetPoint, RenderedEdge } from "./engine/graph";
import { Network, type RegimeOptions } from "./engine/network";
import {
  constructMergedMarker,
  intersectAdjacent,
  morphEdge,
  pointAlongPolyline,
} from "./engine/render";
import {
  MARKER_PADDING,
  MARKER_STYLE,
  MERGED_RADIUS,
  PATTERN_RADIUS,
  PLACE_RADIUS,
  WALK_COLOR,
  offsetBasePx,
  strokeWidthPx,
  zoomToProgress,
  zoomToScale,
} from "./styler";
import type { LngLat, TransitiveData } from "./types";

/** GTFS route types that get a route badge. transitive's default is buses only. */
export const LABELED_MODES = [3];

export type FrameEdge = {
  id: string;
  type: "TRANSIT" | "WALK";
  routeId: string | null;
  color: string;
  widthPx: number;
  dashArray?: [number, number];
  patternIds: string[];
  journeyIds: string[];
  coords: LngLat[];
  /** draw order: walks under transit, focused above unfocused */
  sortKey: number;
};

export type FrameMarker = {
  id: string;
  kind: "stop" | "place";
  name: string;
  center: LngLat;
  widthPx: number;
  heightPx: number;
  radiusPx: number;
  shape: "circle" | "roundedrect";
  journeyIds: string[];
  isTransfer: boolean;
};

export type FrameDot = {
  id: string;
  center: LngLat;
  radiusPx: number;
  journeyIds: string[];
};

export type FrameLabel = {
  id: string;
  text: string;
  color: string;
  patternIds: string[];
  journeyIds: string[];
  /** candidate anchors along the run, best first */
  anchors: LngLat[];
};

export type Frame = {
  zoom: number;
  scale: number;
  progress: number;
  metresPerPx: number;
  edges: FrameEdge[];
  markers: FrameMarker[];
  dots: FrameDot[];
  labels: FrameLabel[];
};

// ── clustering bands ─────────────────────────────────────────────────────────
// Discrete so the graph is stable while panning; the network is rebuilt only on
// a band change, mirroring transitive's zoomFactor switch.

export type Band = { maxZoom: number; options: RegimeOptions };

/**
 * Walk transfers shorter than this collapse into one interchange marker. 150
 * world metres is what conveyal's demo uses (it passes `gridCellSize / 2`).
 * transitive @HEAD has this step commented out; set to 0 to match it.
 */
const COLLAPSE = 150;

/**
 * `mergeVertexThreshold` in the working band is transitive's own
 * PointClusterMap constant (100 world metres) — anything larger starts merging
 * genuinely distinct stations and distorts the topology, not just the marker
 * count. The two low-zoom bands loosen it to declutter when the whole network
 * is only a few hundred pixels wide, the same trade transitive makes across its
 * zoomFactor regimes.
 */
export const DEFAULT_BANDS: Band[] = [
  {
    maxZoom: 11.5,
    options: {
      angleConstraint: 45,
      gridCellSize: 25,
      mergeVertexThreshold: 900,
      internalVertexFactor: 1e6,
      collapseTransferThreshold: COLLAPSE,
    },
  },
  {
    maxZoom: 12.5,
    options: {
      angleConstraint: 45,
      gridCellSize: 25,
      mergeVertexThreshold: 400,
      internalVertexFactor: 1e6,
      collapseTransferThreshold: COLLAPSE,
    },
  },
  {
    maxZoom: Infinity,
    options: {
      angleConstraint: 45,
      gridCellSize: 25,
      mergeVertexThreshold: 100,
      // 0 ⇒ every pass-through stop becomes a graph vertex, so the schematic
      // bends through the corridor's stations instead of collapsing each run to
      // a single elbow. This is what transitive's own 45° profile story uses,
      // and the two low-zoom bands keep its 1e6 (promote none) to stay legible
      // when the whole network is only a few hundred pixels wide.
      internalVertexFactor: 0,
      collapseTransferThreshold: COLLAPSE,
    },
  },
];

export type Layout = {
  networkForZoom: (zoom: number) => Network;
  buildFrame: (zoom: number, progressOverride?: number) => Frame;
  journeys: Array<{ id: string; name: string }>;
};

/**
 * Bind the engine to a dataset. Nothing about the pipeline is specific to the
 * bundled example — any transitive.js `TransitiveData` works, which is the whole
 * point of deriving the schematic rather than authoring it.
 */
export function createLayout(
  data: TransitiveData,
  bands: Band[] = DEFAULT_BANDS,
): Layout {
  const cache = new Map<number, Network>();

  const bandIndex = (zoom: number) => {
    const index = bands.findIndex((b) => zoom < b.maxZoom);
    return index === -1 ? bands.length - 1 : index;
  };

  const networkForZoom = (zoom: number): Network => {
    const index = bandIndex(zoom);
    let network = cache.get(index);
    if (!network) {
      network = new Network(data, bands[index].options);
      cache.set(index, network);
    }
    return network;
  };

  return {
    networkForZoom,
    buildFrame: (zoom, progressOverride) =>
      resolveFrame(networkForZoom(zoom), zoom, progressOverride),
    journeys: data.journeys.map((j) => ({ id: j.journey_id, name: j.journey_name })),
  };
}

/** The bundled DC example. */
const defaultLayout = createLayout(transitiveData);

export const networkForZoom = defaultLayout.networkForZoom;
export const journeys = defaultLayout.journeys;

// ── frame ────────────────────────────────────────────────────────────────────

function ll(p: Vec): LngLat {
  return inverse(p);
}

function journeyIdsOf(rEdge: RenderedEdge): string[] {
  const ids = new Set<string>();
  for (const segment of rEdge.pathSegments) {
    if (segment.journeyId) ids.add(segment.journeyId);
  }
  return [...ids];
}

/** Resolve one frame for the bundled example dataset. */
export function buildFrame(zoom: number, progressOverride?: number): Frame {
  return resolveFrame(networkForZoom(zoom), zoom, progressOverride);
}

/**
 * Resolve one frame. `progressOverride` pins the schematic↔geographic morph
 * (0 or 1) while keeping every pixel-denominated quantity at the given zoom —
 * used by the scenario views and the side-by-side comparison renders.
 */
function resolveFrame(
  network: Network,
  zoom: number,
  progressOverride?: number,
): Frame {
  const scale = zoomToScale(zoom);
  const progress = progressOverride ?? zoomToProgress(zoom);
  const mpp = metresPerPixel(zoom);

  // 1. geometry for every rendered edge, in mercator metres
  const rendered = new Map<RenderedEdge, Vec[]>();
  for (const rEdge of network.renderedEdges) {
    const width = strokeWidthPx(scale, rEdge.mode, rEdge.type);
    rendered.set(rEdge, morphEdge(rEdge, offsetBasePx(width), mpp, progress));
  }

  // 2. join adjacent offset edges of the same bundle at pass-through vertices
  for (const rSegment of network.renderedSegments) {
    for (let i = 0; i < rSegment.renderedEdges.length - 1; i++) {
      const a = rSegment.renderedEdges[i];
      const b = rSegment.renderedEdges[i + 1];
      const ca = rendered.get(a);
      const cb = rendered.get(b);
      if (ca && cb) intersectAdjacent(a, ca, b, cb);
    }
  }

  // 3. endpoint render data per point (keyed like upstream's patternRenderData
  //    so a shared bundle contributes one coordinate, not one per pattern)
  const endpoints = new Map<NetPoint, Map<string, Vec>>();
  const pointJourneys = new Map<NetPoint, Set<string>>();
  const record = (point: NetPoint, key: string, coord: Vec, journeys: string[]) => {
    let map = endpoints.get(point);
    if (!map) {
      map = new Map();
      endpoints.set(point, map);
    }
    map.set(key, coord);
    let set = pointJourneys.get(point);
    if (!set) {
      set = new Set();
      pointJourneys.set(point, set);
    }
    for (const j of journeys) set.add(j);
  };

  for (const [rEdge, coords] of rendered) {
    if (coords.length === 0) continue;
    const first = coords[0];
    const last = coords[coords.length - 1];
    const ids = journeyIdsOf(rEdge);
    const key = rEdge.bundlerId() || `re-${rEdge.id}`;
    record(rEdge.graphEdge.fromVertex.point, key, rEdge.forward ? first : last, ids);
    record(rEdge.graphEdge.toVertex.point, key, rEdge.forward ? last : first, ids);
  }

  // 4. frame edges
  const edges: FrameEdge[] = [];
  for (const [rEdge, coords] of rendered) {
    const width = strokeWidthPx(scale, rEdge.mode, rEdge.type);
    const route = rEdge.patterns[0]?.route ?? null;
    edges.push({
      id: `re-${rEdge.id}`,
      type: rEdge.type,
      routeId: route?.route_id ?? null,
      color: route ? route.route_color : WALK_COLOR,
      widthPx: width,
      dashArray: rEdge.type === "WALK" ? [0.1, 1.6] : undefined,
      patternIds: rEdge.patterns.map((p) => p.id),
      journeyIds: journeyIdsOf(rEdge),
      coords: coords.map(ll),
      // widest first so thinner modes stay visible on shared corridors
      sortKey: rEdge.type === "WALK" ? 0 : route?.route_type === 3 ? 2 : 1,
    });
  }

  // 5. markers
  const markers: FrameMarker[] = [];
  const patternRadius = PATTERN_RADIUS(scale);
  const mergedRadius = MERGED_RADIUS(scale);

  for (const vertex of network.graph.vertices) {
    const point = vertex.point;
    const ids = [...(pointJourneys.get(point) ?? [])];

    if (point.type === "PLACE") {
      const centre = {
        x: vertex.x + (point.world.x - vertex.x) * progress,
        y: vertex.y + (point.world.y - vertex.y) * progress,
      };
      const r = PLACE_RADIUS(scale);
      markers.push({
        id: point.id,
        kind: "place",
        name: point.name,
        center: ll(centre),
        widthPx: r * 2,
        heightPx: r * 2,
        radiusPx: r,
        shape: "circle",
        journeyIds: ids,
        isTransfer: false,
      });
      continue;
    }

    // transitive hides the merged marker unless the point terminates a segment
    if (!point.containsSegmentEndPoint()) continue;
    const coords = [...(endpoints.get(point)?.values() ?? [])];
    if (coords.length === 0) continue;

    // widest stroke meeting this point, so a fitted marker always covers it
    let lineWidthPx = 0;
    for (const edge of vertex.edges) {
      for (const rEdge of edge.renderedEdges) {
        lineWidthPx = Math.max(lineWidthPx, strokeWidthPx(scale, rEdge.mode, rEdge.type));
      }
    }

    const marker = constructMergedMarker(
      coords,
      point,
      patternRadius,
      MARKER_PADDING,
      mergedRadius,
      mpp,
      MARKER_STYLE,
      lineWidthPx,
    );
    if (!marker) continue;

    markers.push({
      id: point.id,
      kind: "stop",
      name: point.displayName(),
      center: ll(marker.center),
      widthPx: marker.width / mpp,
      heightPx: marker.height / mpp,
      radiusPx: marker.radius / mpp,
      shape: marker.type,
      journeyIds: ids,
      isTransfer: point.containsTransferPoint(),
    });
  }

  // 6. pass-through stop dots (transitive's `stops_pattern`, hidden below 1.5).
  //    A pass-through stop is either still an internal point of an edge, or —
  //    once `createInternalVertexPoints` has promoted it — a graph vertex that
  //    terminates no segment. Both draw the same dot.
  const dots: FrameDot[] = [];
  if (scale >= 1.5) {
    const seen = new Set<string>();
    for (const [rEdge, coords] of rendered) {
      if (rEdge.type !== "TRANSIT") continue;
      const points = rEdge.graphEdge.pointArray;
      points.forEach((point, i) => {
        if (point.containsSegmentEndPoint()) return;
        const key = `${point.id}-${rEdge.bundlerId()}`;
        if (seen.has(key)) return;
        seen.add(key);
        const t = (i + 1) / (points.length + 1);
        dots.push({
          id: key,
          center: ll(pointAlongPolyline(coords, rEdge.forward ? t : 1 - t)),
          radiusPx: patternRadius * 2,
          journeyIds: journeyIdsOf(rEdge),
        });
      });
    }

    for (const vertex of network.graph.vertices) {
      const point = vertex.point;
      if (point.type === "PLACE" || point.containsSegmentEndPoint()) continue;
      const coords = [...(endpoints.get(point)?.values() ?? [])];
      if (coords.length === 0) continue;
      // the lanes converge here, so the centre of their endpoints is the stop
      const centre = {
        x: coords.reduce((a, c) => a + c.x, 0) / coords.length,
        y: coords.reduce((a, c) => a + c.y, 0) / coords.length,
      };
      dots.push({
        id: `v-${point.id}`,
        center: ll(centre),
        radiusPx: patternRadius * 2,
        journeyIds: [...(pointJourneys.get(point) ?? [])],
      });
    }
  }

  // 7. route badges — one per rendered segment of a labelled mode
  const labels: FrameLabel[] = [];
  const labelSeen = new Set<string>();
  for (const rSegment of network.renderedSegments) {
    if (rSegment.type !== "TRANSIT" || rSegment.mode === null) continue;
    if (!LABELED_MODES.includes(rSegment.mode)) continue;
    const pattern = rSegment.patterns[0];
    if (!pattern) continue;
    const text = pattern.route.route_short_name;
    const key = `${rSegment.renderedEdges.map((e) => e.id).join(",")}_${text}`;
    if (labelSeen.has(key)) continue;
    labelSeen.add(key);

    const path = rSegment.renderedEdges.flatMap((e) => rendered.get(e) ?? []);
    if (path.length < 2) continue;
    // candidates fan out from the middle, like `getLabelAnchors`
    const anchors = [0.5, 0.62, 0.38, 0.74, 0.26, 0.86, 0.14].map((t) =>
      ll(pointAlongPolyline(path, t)),
    );
    labels.push({
      id: key,
      text,
      color: pattern.route.route_color,
      patternIds: rSegment.patterns.map((p) => p.id),
      journeyIds: rSegment.pathSegment.journeyId
        ? [rSegment.pathSegment.journeyId]
        : [],
      anchors,
    });
  }

  edges.sort((a, b) => a.sortKey - b.sortKey);

  return { zoom, scale, progress, metresPerPx: mpp, edges, markers, dots, labels };
}
