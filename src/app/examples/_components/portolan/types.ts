/**
 * Input types for the portolan renderer.
 *
 * This is GTFS reduced to what the pipeline actually reads (portolan's CHART
 * stage): routes with a colour, stops, and one *shape* per pattern — the
 * real-world alignment the line follows. There are no schematic coordinates and
 * no journey model: portolan draws a network, not an itinerary. The transitive
 * renderer's dataset converts straight into this shape (see `data.ts`), so both
 * renderers can be pointed at the same feed.
 */

export type LngLat = [number, number];

export type PortolanRoute = {
  route_id: string;
  route_short_name: string;
  route_long_name: string;
  /** GTFS route_type — 1 subway, 2 rail, 3 bus, … */
  route_type: number;
  /** hex, with or without the leading # */
  route_color: string;
};

export type PortolanStop = {
  stop_id: string;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
};

export type PortolanPattern = {
  pattern_id: string;
  route_id: string;
  /** the GTFS shape: the alignment this pattern runs on */
  shape: LngLat[];
  /** stop ids in travel order */
  stops: string[];
};

export type PortolanFeed = {
  routes: PortolanRoute[];
  stops: PortolanStop[];
  patterns: PortolanPattern[];
};

/**
 * The slot unit. Portolan trunks by colour (`internal/mode.TrunkKey`): two
 * routes drawn in the same colour share one ribbon rather than fanning into two
 * identical bands, which is what every published transit map does with its
 * local/express pairs. A route with no colour falls back to its own id, so it
 * never merges with anything by accident.
 */
export function trunkKey(route: PortolanRoute): string {
  const colour = normalizeColor(route.route_color);
  return colour ? `c:${colour}` : `r:${route.route_id}`;
}

export function normalizeColor(value: string | undefined): string {
  if (!value) return "";
  const hex = value.trim().replace(/^#/, "");
  return /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex.toUpperCase()}` : "";
}
