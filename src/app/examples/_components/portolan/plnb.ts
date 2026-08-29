/**
 * Reading a real portolan build.
 *
 * Upstream emits its `transit_line_segments` contract in two interchangeable
 * forms, and this reads both into `NetworkSegment[]`:
 *
 *   - **GeoJSON** — what `portolan chart --format geojson` writes and what the
 *     npm client's `plnb.toGeoJSON()` produces;
 *   - **decoded PLNB** — the binary form, via `@alexwohlbruck/portolan/plnb`,
 *     whose `decodePlnb` is Node-free by construction.
 *
 * Neither adapter imports that package: the shapes below are structural, so a
 * caller who has it passes `[...plnb.features()]` and a caller who does not
 * passes a parsed `.geojson` file. mapcn stays dependency-free either way — the
 * engine binary needs Node, so producing a build is a build step or a desktop
 * host, never something the browser does.
 *
 * ```ts
 * import { decodePlnb } from "@alexwohlbruck/portolan/plnb";
 * const segments = fromPlnbFeatures(decodePlnb(bytes).features());
 * const frame = frameFromSegments(segments, map.getZoom());
 * ```
 *
 * Gate on the decoder's `SUPPORTED_PLNB`, not on the package version: upstream
 * keeps the layout number separate from the semver precisely so a consumer can
 * ask whether it can still read the bytes.
 */

import type { NetworkSegment, SegmentKind } from "./contract";
import { normalizeColor, type LngLat } from "./types";

/** The subset of `PlnbFeature` a renderer needs. Structural on purpose. */
export type PlnbFeatureLike = {
  kind: string;
  /** 0xRRGGBB, as the decoder reports it */
  color: number;
  offsetPx: number;
  offFromPx: number;
  offToPx: number;
  slot: number;
  nslots: number;
  bandMin: number;
  bandMax: number;
  routeType: number;
  label: string;
  mode: string;
  routes: string[];
  coordinates: Array<[number, number]>;
};

const KINDS: SegmentKind[] = ["steady", "transition", "bridge"];

function kindOf(value: unknown): SegmentKind {
  const kind = String(value ?? "");
  // an unknown kind still draws; only a transition is treated as easing
  return (KINDS as string[]).includes(kind) ? (kind as SegmentKind) : "steady";
}

function hexOf(color: number): string {
  return `#${(color & 0xffffff).toString(16).padStart(6, "0").toUpperCase()}`;
}

export function fromPlnbFeatures(
  features: Iterable<PlnbFeatureLike>,
): NetworkSegment[] {
  const out: NetworkSegment[] = [];
  for (const f of features) {
    if (!f.coordinates || f.coordinates.length < 2) continue;
    out.push({
      kind: kindOf(f.kind),
      coords: f.coordinates.map(([lon, lat]) => [lon, lat] as LngLat),
      color: hexOf(f.color),
      offsetPx: f.offsetPx,
      offFromPx: f.offFromPx,
      offToPx: f.offToPx,
      slot: f.slot,
      nslots: f.nslots,
      bandMin: f.bandMin,
      bandMax: f.bandMax,
      routeType: f.routeType,
      label: f.label,
      mode: f.mode,
      routes: f.routes ?? [],
    });
  }
  return out;
}

type SegmentProperties = {
  kind?: string;
  color?: string;
  route_color?: string;
  routes?: string;
  label?: string;
  route_type?: number;
  mode?: string;
  slot?: number;
  nslots?: number;
  offset_px?: number;
  off_from_px?: number;
  off_to_px?: number;
  band_min?: number;
  band_max?: number;
};

/**
 * Read the GeoJSON form. Property names are upstream's, and the colour arrives
 * as bare hex (`"EE352E"`) from the engine and from `toGeoJSON()` alike, so it
 * is normalised rather than trusted.
 */
export function fromPortolanGeoJSON(
  collection: GeoJSON.FeatureCollection,
): NetworkSegment[] {
  const out: NetworkSegment[] = [];
  for (const feature of collection.features) {
    if (feature.geometry?.type !== "LineString") continue;
    const coords = feature.geometry.coordinates;
    if (coords.length < 2) continue;
    const props = (feature.properties ?? {}) as SegmentProperties;

    const offsetPx = props.offset_px ?? 0;
    out.push({
      kind: kindOf(props.kind),
      coords: coords.map(([lon, lat]) => [lon, lat] as LngLat),
      color: normalizeColor(props.color ?? props.route_color) || "#6B7280",
      offsetPx,
      offFromPx: props.off_from_px ?? offsetPx,
      offToPx: props.off_to_px ?? offsetPx,
      slot: props.slot ?? 0,
      nslots: props.nslots ?? 1,
      // half-open, and an absent band means "valid wherever it is drawn"
      bandMin: props.band_min ?? -Infinity,
      bandMax: props.band_max ?? Infinity,
      routeType: props.route_type ?? 0,
      label: props.label ?? "",
      mode: props.mode ?? "",
      routes: props.routes ? props.routes.split(",").filter(Boolean) : [],
    });
  }
  return out;
}

/** The GeoJSON form of our own segments — the round trip upstream relies on. */
export function toPortolanGeoJSON(
  segments: NetworkSegment[],
): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  return {
    type: "FeatureCollection",
    features: segments.map((segment) => ({
      type: "Feature",
      properties: {
        kind: segment.kind,
        color: segment.color.replace(/^#/, ""),
        routes: segment.routes.join(","),
        label: segment.label,
        route_type: segment.routeType,
        mode: segment.mode,
        slot: segment.slot,
        nslots: segment.nslots,
        offset_px: segment.offsetPx,
        off_from_px: segment.offFromPx,
        off_to_px: segment.offToPx,
        // a finite band only; upstream's are integers and ours is unbanded
        ...(Number.isFinite(segment.bandMin) ? { band_min: segment.bandMin } : {}),
        ...(Number.isFinite(segment.bandMax) ? { band_max: segment.bandMax } : {}),
      },
      geometry: { type: "LineString", coordinates: segment.coords },
    })),
  };
}
