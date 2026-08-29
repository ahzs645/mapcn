/**
 * The pipeline, assembled: feed → drawable frame.
 *
 * CHART and the graph stages run **once** (`buildNetwork`) and are cached; FAIR
 * and EMIT run per zoom (`buildFrame`), because the offsets are baked into the
 * geometry rather than eased by the renderer. That split is the same one
 * portolan makes between a build and its per-band emit — it is only the band
 * boundaries that become continuous here.
 */

import {
  frameFor,
  pointAtLength,
  polylineLength,
  projectOnPolyline,
  simplify,
  tangentAtLength,
  type Frame,
  type Pt,
} from "./geo";
import { DEFAULT_FAIR, fair, slotOffset, zoomScale, type FairParams } from "./fair";
import {
  bake,
  frameForSegments,
  selectBand,
  type NetworkSegment,
  type SegmentKind,
} from "../contract";
import { attribute, respine, type MatchedPath } from "./match";
import { orderNetwork, type Ordering } from "./order";
import { DEFAULT_REFINE, refineGraph, type RefineParams } from "./refine";
import {
  DEFAULT_SUPPORT,
  buildSupportGraph,
  contractGraph,
  type LinePath,
  type SupportGraph,
  type SupportParams,
} from "./support";
import {
  normalizeColor,
  trunkKey,
  type LngLat,
  type PortolanFeed,
  type PortolanRoute,
} from "../types";

/** What a segment with no usable colour is drawn in. */
const FALLBACK_COLOR = "#6B7280";

export type NetworkOptions = {
  support?: Partial<SupportParams>;
  refine?: Partial<RefineParams>;
  fair?: Partial<FairParams>;
  /** stop this many rounds in — the dev page shows what one pass leaves behind */
  rounds?: number;
  /** skip the median-strand refinement, for the same reason */
  skipRefine?: boolean;
  /**
   * A stop binds to every corridor within this many metres that carries a
   * colour serving it. It has to clear the distance from a station's single
   * coordinate to the platforms of the lines crossing there.
   */
  stationReachM?: number;
};

/** A station's attachment to one corridor: where on it, and which slots. */
export type StationTick = { edge: number; along: number; keys: string[] };

export type Station = {
  stopId: string;
  name: string;
  at: Pt;
  keys: string[];
  ticks: StationTick[];
  interchange: boolean;
};

export type PortolanNetwork = {
  frame: Frame;
  graph: SupportGraph;
  paths: LinePath[];
  matched: MatchedPath[];
  ordering: Ordering;
  stations: Station[];
  /** trunk key → display colour */
  colors: Map<string, string>;
  /** trunk key → the routes riding it */
  routes: Map<string, PortolanRoute[]>;
  params: { support: SupportParams; fair: FairParams };
  stats: {
    nodes: number;
    edges: number;
    trunks: number;
    crossings: number;
    /** mean fraction of each pattern the map-match walked */
    coverage: number;
  };
};

export function buildNetwork(
  feed: PortolanFeed,
  options: NetworkOptions = {},
): PortolanNetwork {
  const support = { ...DEFAULT_SUPPORT, ...options.support };
  const refine = { ...DEFAULT_REFINE, ...options.refine };
  const fairParams = { ...DEFAULT_FAIR, ...options.fair };

  const frame = frameFor(feed.patterns.flatMap((p) => p.shape));
  const routeById = new Map(feed.routes.map((r) => [r.route_id, r]));

  const paths: LinePath[] = [];
  const colors = new Map<string, string>();
  const routes = new Map<string, PortolanRoute[]>();
  for (const pattern of feed.patterns) {
    const route = routeById.get(pattern.route_id);
    if (!route || pattern.shape.length < 2) continue;
    const key = trunkKey(route);
    paths.push({
      id: pattern.pattern_id,
      key,
      routeId: route.route_id,
      pts: pattern.shape.map((ll) => frame.toXY(ll)),
    });
    colors.set(key, normalizeColor(route.route_color) || FALLBACK_COLOR);
    const list = routes.get(key);
    if (!list) routes.set(key, [route]);
    else if (!list.some((r) => r.route_id === route.route_id)) list.push(route);
  }

  const graph = buildSupportGraph(
    paths,
    support,
    options.rounds ?? support.maxRounds,
    (g, input) => respine(g, input, support),
  );
  const matched = attribute(graph, paths, support, (g) => contractGraph(g, support));
  if (!options.skipRefine) refineGraph(graph, paths, support, refine);
  const ordering = orderNetwork(graph, matched);
  const stations = bindStations(feed, frame, graph, paths, options.stationReachM ?? 60);

  const coverage =
    matched.length === 0
      ? 0
      : matched.reduce((sum, m) => sum + m.coverage, 0) / matched.length;

  return {
    frame,
    graph,
    paths,
    matched,
    ordering,
    stations,
    colors,
    routes,
    params: { support, fair: fairParams },
    stats: {
      nodes: graph.nodes.size,
      edges: graph.edges.size,
      trunks: colors.size,
      crossings: ordering.crossings,
      coverage,
    },
  };
}

/**
 * Bind stops to corridors. Portolan has a whole stations pipeline
 * (`internal/pipeline/stations.go`); this is the part of it a demo needs — a
 * stop ticks every corridor within reach that carries one of the colours
 * serving it, so an interchange draws one tick per corridor rather than one
 * blob floating between them.
 */
function bindStations(
  feed: PortolanFeed,
  frame: Frame,
  graph: SupportGraph,
  paths: LinePath[],
  reach: number,
): Station[] {
  const keysByPattern = new Map(paths.map((p) => [p.id, p.key]));
  const servingKeys = new Map<string, Set<string>>();
  for (const pattern of feed.patterns) {
    const key = keysByPattern.get(pattern.pattern_id);
    if (!key) continue;
    for (const stopId of pattern.stops) {
      const set = servingKeys.get(stopId);
      if (set) set.add(key);
      else servingKeys.set(stopId, new Set([key]));
    }
  }

  const stations: Station[] = [];
  for (const stop of feed.stops) {
    const keys = servingKeys.get(stop.stop_id);
    if (!keys || keys.size === 0) continue;
    const at = frame.toXY([stop.stop_lon, stop.stop_lat]);

    // one tick per corridor within reach that carries a colour serving the stop
    const best = new Map<number, StationTick>();
    for (const edge of graph.edges.values()) {
      const shared = [...edge.keys].filter((k) => keys.has(k)).sort();
      if (shared.length === 0 || edge.pts.length < 2) continue;
      const hit = projectOnPolyline(edge.pts, at);
      if (hit.distance > reach) continue;
      const existing = best.get(edge.id);
      if (!existing || shared.length > existing.keys.length) {
        best.set(edge.id, { edge: edge.id, along: hit.along, keys: shared });
      }
    }
    if (best.size === 0) continue;

    stations.push({
      stopId: stop.stop_id,
      name: stop.stop_name,
      at,
      keys: [...keys].sort(),
      ticks: [...best.values()],
      interchange: keys.size > 1,
    });
  }
  return stations;
}

// ── per-zoom emit ────────────────────────────────────────────────────────────

/**
 * The contract, for a zoom. Geometry carries no offset — see `../contract.ts`.
 *
 * These segments are what a portolan build emits too, so anything downstream of
 * here works on either.
 */
export function buildSegments(network: PortolanNetwork, zoom: number): NetworkSegment[] {
  const mpp = network.frame.metresPerPixel(zoom);
  const { segments } = fair(
    network.graph,
    network.ordering,
    mpp,
    zoom,
    network.params.fair,
  );
  const toLL = (p: Pt): LngLat => network.frame.toLL(p) as LngLat;

  return segments.map((segment) => {
    const routes = network.routes.get(segment.key) ?? [];
    return {
      kind: segment.kind,
      // sub-pixel tolerance: these vertices are already at map scale
      coords: simplify(segment.pts, mpp * 0.4).map(toLL),
      color: network.colors.get(segment.key) ?? FALLBACK_COLOR,
      offsetPx: segment.offsetPx,
      offFromPx: segment.offFromPx,
      offToPx: segment.offToPx,
      slot: segment.slot,
      nslots: segment.slotCount,
      // rebuilt on every zoom change rather than banded, so: valid where drawn
      bandMin: -Infinity,
      bandMax: Infinity,
      routeType: routes[0]?.route_type ?? 0,
      label: routes.map((r) => r.route_short_name).join("/"),
      mode: "",
      routes: routes.map((r) => r.route_id),
    };
  });
}

export type FrameLine = {
  id: string;
  kind: SegmentKind;
  /** slot identity — the display colour, which is also portolan's trunk key */
  key: string;
  color: string;
  label: string;
  routes: string[];
  slot: number;
  slotCount: number;
  coords: LngLat[];
};

/** One tick drawn across one corridor's bundle at a station. */
export type FrameStation = {
  id: string;
  name: string;
  interchange: boolean;
  keys: string[];
  span: [LngLat, LngLat];
};

/** One label per stop, however many corridors it ticks. */
export type FrameLabel = {
  id: string;
  name: string;
  interchange: boolean;
  keys: string[];
  at: LngLat;
};

export type PortolanFrame = {
  zoom: number;
  metresPerPx: number;
  widthPx: number;
  /** slot pitch actually used at this zoom, in px */
  gapPx: number;
  lines: FrameLine[];
  stations: FrameStation[];
  labels: FrameLabel[];
};

/**
 * Draw a set of contract segments: pick the band, resolve the offsets.
 *
 * This is the entry point for a build that did not come from `engine/` — decode
 * a PLNB build or read portolan's segment GeoJSON (`../plnb.ts`), hand the
 * segments here, and the result renders through the same layers.
 */
export function frameFromSegments(
  segments: NetworkSegment[],
  zoom: number,
  options: { frame?: Frame; widthPx?: number } = {},
): PortolanFrame {
  const frame = options.frame ?? frameForSegments(segments);
  const mpp = frame.metresPerPixel(zoom);
  const banded = selectBand(segments, zoom);

  const lines: FrameLine[] = banded.map((segment, i) => ({
    id: `s-${i}`,
    kind: segment.kind,
    key: normalizeColor(segment.color) || segment.color,
    color: normalizeColor(segment.color) || FALLBACK_COLOR,
    label: segment.label,
    routes: segment.routes,
    slot: segment.slot,
    slotCount: segment.nslots,
    coords: bake(segment, mpp, frame),
  }));

  // the widest bundle sets a sensible stroke when the caller does not say
  const pitch = banded.reduce(
    (widest, s) => Math.max(widest, Math.abs(s.offsetPx), Math.abs(s.offToPx)),
    0,
  );
  return {
    zoom,
    metresPerPx: mpp,
    widthPx: options.widthPx ?? DEFAULT_FAIR.widthPx * zoomScale(zoom),
    gapPx: banded.length > 1 && pitch > 0 ? pitch : DEFAULT_FAIR.gapPx,
    lines,
    stations: [],
    labels: [],
  };
}

/** The bundled engine's own frame: build the contract, then draw it. */
export function buildFrame(network: PortolanNetwork, zoom: number): PortolanFrame {
  const mpp = network.frame.metresPerPixel(zoom);
  const { gapM, gapPx, widthPx } = fair(
    network.graph,
    network.ordering,
    mpp,
    zoom,
    network.params.fair,
  );
  const frame = frameFromSegments(buildSegments(network, zoom), zoom, {
    frame: network.frame,
    widthPx,
  });
  frame.gapPx = gapPx;
  return { ...frame, ...stationGeometry(network, zoom, gapM, widthPx, mpp) };
}

/**
 * Station ticks and labels.
 *
 * Not part of portolan's segment contract — upstream emits stations separately
 * (`internal/pipeline/stations.go`) — so this rides alongside it and an
 * imported build simply has none until that contract is read too.
 */
function stationGeometry(
  network: PortolanNetwork,
  zoom: number,
  gapM: number,
  widthPx: number,
  mpp: number,
): { stations: FrameStation[]; labels: FrameLabel[] } {
  const toLL = (p: Pt): LngLat => network.frame.toLL(p) as LngLat;
  const colorOf = (key: string) => network.colors.get(key) ?? FALLBACK_COLOR;
  const minSpan = widthPx * 0.5 * mpp;

  const stations: FrameStation[] = [];
  const labels: FrameLabel[] = [];

  for (const station of network.stations) {
    labels.push({
      id: station.stopId,
      name: station.name,
      interchange: station.interchange,
      keys: station.keys.map(colorOf),
      at: toLL(station.at),
    });

    for (const tick of station.ticks) {
      const edge = network.graph.edges.get(tick.edge);
      if (!edge) continue;
      const order = network.ordering.slots.get(edge.id) ?? [...edge.keys].sort();
      const offsets = tick.keys
        .map((key) => order.indexOf(key))
        .filter((i) => i >= 0)
        .map((i) => slotOffset(i, order.length, gapM));
      if (offsets.length === 0) continue;

      const at = pointAtLength(edge.pts, tick.along);
      const direction = tangentAtLength(edge.pts, tick.along);
      // right normal, matching the offset convention in fair.ts
      const across = { x: direction.y, y: -direction.x };
      const lo = Math.min(...offsets) - minSpan;
      const hi = Math.max(...offsets) + minSpan;
      stations.push({
        id: `${station.stopId}-${edge.id}`,
        name: station.name,
        interchange: station.interchange || tick.keys.length > 1,
        keys: tick.keys.map(colorOf),
        span: [
          toLL({ x: at.x + across.x * lo, y: at.y + across.y * lo }),
          toLL({ x: at.x + across.x * hi, y: at.y + across.y * hi }),
        ],
      });
    }
  }
  void zoom;
  return { stations, labels };
}

/** Diagnostic used by the dev page: drawn metres per trunk. */
export function trunkLengths(network: PortolanNetwork): Map<string, number> {
  const out = new Map<string, number>();
  for (const edge of network.graph.edges.values()) {
    const length = polylineLength(edge.pts);
    for (const key of edge.keys) out.set(key, (out.get(key) ?? 0) + length);
  }
  return out;
}

/** The input shapes, for the "what the pipeline was given" underlay. */
export function inputShapes(network: PortolanNetwork): Array<{ id: string; coords: LngLat[] }> {
  return network.paths.map((path) => ({
    id: path.id,
    coords: path.pts.map((p) => network.frame.toLL(p) as LngLat),
  }));
}
