/**
 * The demo feed: the core of the Washington Metro.
 *
 * Coordinates are the real station positions (rounded to ~10 m) and the real
 * line orderings; the alignments *between* stations are a centripetal
 * Catmull–Rom spline through them rather than surveyed track, because the point
 * of the demo is the pipeline, not the survey. Every trunk in the network is
 * real, and they are what make it a useful test:
 *
 *   - Rosslyn → Stadium–Armory carries Blue, Orange and Silver — a three-slot
 *     ribbon that forks twice at each end;
 *   - L'Enfant Plaza → Fort Totten carries Yellow and Green, which arrive from
 *     two different directions and leave as one;
 *   - King St → Pentagon carries Blue and Yellow, which split at the Pentagon;
 *   - Red crosses both trunks — at Metro Center on very nearly the same heading
 *     — and must not bundle with either. That is the case the kiss rule exists
 *     for, and it is why the shared-corridor test is a sustained run rather
 *     than a proximity test.
 *
 * Each pattern's shape then gets a **seeded lateral wobble** of a few metres.
 * Real GTFS shapes for two routes sharing a track are never identical — they
 * are separately map-matched, and they disagree by metres — so handing the
 * pipeline byte-identical geometry would let it bundle by coincidence rather
 * than by construction. The wobble is deterministic: the same feed builds the
 * same map on every render.
 */

import {
  frameFor,
  polylineLength,
  resampleByStep,
  roundCorners,
  sub,
  unit,
  type Pt,
} from "./engine/geo";
import type {
  LngLat,
  PortolanFeed,
  PortolanPattern,
  PortolanRoute,
  PortolanStop,
} from "./types";
import type { TransitiveData } from "../transitive/types";

type StationSpec = [id: string, name: string, lon: number, lat: number];

const STATIONS: StationSpec[] = [
  // Orange / Silver, Arlington
  ["ballston", "Ballston–MU", -77.1114, 38.882],
  ["virginia-sq", "Virginia Square–GMU", -77.1035, 38.8834],
  ["clarendon", "Clarendon", -77.0965, 38.8867],
  ["court-house", "Court House", -77.0855, 38.8912],
  // the Blue/Orange/Silver trunk
  ["rosslyn", "Rosslyn", -77.0719, 38.8955],
  ["foggy-bottom", "Foggy Bottom–GWU", -77.0502, 38.901],
  ["farragut-west", "Farragut West", -77.0397, 38.9013],
  ["mcpherson", "McPherson Square", -77.0338, 38.9013],
  ["metro-center", "Metro Center", -77.0281, 38.8983],
  ["federal-triangle", "Federal Triangle", -77.028, 38.8937],
  ["smithsonian", "Smithsonian", -77.0281, 38.8877],
  ["lenfant", "L'Enfant Plaza", -77.0219, 38.8846],
  ["federal-center", "Federal Center SW", -77.0159, 38.8848],
  ["capitol-south", "Capitol South", -77.0058, 38.885],
  ["eastern-market", "Eastern Market", -76.9958, 38.8842],
  ["potomac-ave", "Potomac Avenue", -76.9856, 38.881],
  ["stadium-armory", "Stadium–Armory", -76.9776, 38.8899],
  // east of the fork
  ["minnesota-ave", "Minnesota Avenue", -76.9481, 38.8986],
  ["deanwood", "Deanwood", -76.9366, 38.9078],
  ["benning-road", "Benning Road", -76.9382, 38.8905],
  ["capitol-heights", "Capitol Heights", -76.9119, 38.8894],
  // Blue / Yellow, Virginia
  ["arlington-cemetery", "Arlington Cemetery", -77.0632, 38.8845],
  ["pentagon", "Pentagon", -77.054, 38.8694],
  ["pentagon-city", "Pentagon City", -77.0592, 38.8626],
  ["crystal-city", "Crystal City", -77.0506, 38.8578],
  ["national-airport", "Reagan National Airport", -77.0437, 38.8531],
  ["braddock-road", "Braddock Road", -77.0538, 38.8138],
  ["king-street", "King St–Old Town", -77.0613, 38.8062],
  // Yellow / Green trunk
  ["archives", "Archives–Navy Memorial", -77.0219, 38.8938],
  ["gallery-place", "Gallery Place–Chinatown", -77.0219, 38.8983],
  ["mt-vernon-sq", "Mt Vernon Sq", -77.0222, 38.9057],
  ["shaw", "Shaw–Howard U", -77.0221, 38.9128],
  ["u-street", "U Street", -77.028, 38.917],
  ["columbia-heights", "Columbia Heights", -77.0325, 38.9282],
  ["georgia-ave", "Georgia Ave–Petworth", -77.0243, 38.9364],
  ["fort-totten", "Fort Totten", -77.0021, 38.9518],
  ["west-hyattsville", "West Hyattsville", -76.9697, 38.9542],
  // Green, southeast
  ["waterfront", "Waterfront", -77.0173, 38.8765],
  ["navy-yard", "Navy Yard–Ballpark", -77.0051, 38.8765],
  ["anacostia", "Anacostia", -76.9954, 38.8626],
  ["congress-heights", "Congress Heights", -76.9877, 38.8453],
  // Red
  ["van-ness", "Van Ness–UDC", -77.0634, 38.9436],
  ["cleveland-park", "Cleveland Park", -77.058, 38.9349],
  ["woodley-park", "Woodley Park", -77.0525, 38.925],
  ["dupont", "Dupont Circle", -77.0434, 38.9096],
  ["farragut-north", "Farragut North", -77.0395, 38.9033],
  ["judiciary-sq", "Judiciary Square", -77.0166, 38.8961],
  ["union-station", "Union Station", -77.0064, 38.8978],
  ["noma", "NoMa–Gallaudet U", -77.0031, 38.9072],
  ["rhode-island", "Rhode Island Ave", -76.9958, 38.9209],
  ["brookland", "Brookland–CUA", -76.9946, 38.9333],
  ["takoma", "Takoma", -77.018, 38.9757],
];

type LineSpec = {
  id: string;
  short: string;
  long: string;
  color: string;
  stops: string[];
  /**
   * Shape points substituted for a station's own position — see `PLATFORMS`.
   * A list stands for the run *into* that station, so a line can be routed
   * along the street its track actually follows rather than straight from the
   * previous platform.
   */
  via?: Record<string, [number, number] | Array<[number, number]>>;
};

/**
 * Platform positions at the four crossing complexes.
 *
 * A station is one point; the *track* through it is not. At Metro Center the
 * Red platform is under G Street and the Blue/Orange/Silver platform is under
 * 12th, some 80 m apart and on different levels — and GTFS says exactly this:
 * `stops.txt` gives one stop, `shapes.txt` follows each line's own track. Both
 * corridors approach Metro Center from the northwest on nearly the same
 * heading, so collapsing them onto the single stop coordinate would have them
 * share a hundred metres of corridor and bundle into one four-slot ribbon —
 * which is precisely the kind of near-miss the pipeline is supposed to see
 * through, but it cannot see through geometry that is genuinely coincident.
 */
type Via = NonNullable<LineSpec["via"]>;

const RED_PLATFORMS: Via = {
  // Farragut North → Metro Center runs a couple of blocks north of the
  // Blue/Orange/Silver approach before turning down to the G Street platform;
  // routed straight from platform to platform it would instead brush that
  // approach for a hundred metres at three degrees, which is a bundle by any
  // honest definition of one. The intermediate point is the street, not a fix.
  "metro-center": [
    [-77.031, 38.9022],
    [-77.0281, 38.89866],
  ],
  "gallery-place": [-77.0219, 38.89866],
  "fort-totten": [-77.0021, 38.95212],
};

const TRUNK_PLATFORMS: Via = {
  "metro-center": [-77.0281, 38.89794],
  lenfant: [-77.0219, 38.88424],
};

const YLGR_PLATFORMS: Via = {
  "gallery-place": [-77.02145, 38.8983],
  lenfant: [-77.02145, 38.8846],
  "fort-totten": [-77.0021, 38.95148],
};

const LINES: LineSpec[] = [
  {
    id: "RD",
    via: RED_PLATFORMS,
    short: "Red",
    long: "Red Line — Shady Grove ↔ Glenmont",
    color: "#BF0D3E",
    stops: [
      "van-ness", "cleveland-park", "woodley-park", "dupont", "farragut-north",
      "metro-center", "gallery-place", "judiciary-sq", "union-station", "noma",
      "rhode-island", "brookland", "fort-totten", "takoma",
    ],
  },
  {
    id: "BL",
    via: TRUNK_PLATFORMS,
    short: "Blue",
    long: "Blue Line — Franconia ↔ Largo",
    color: "#009CDE",
    stops: [
      "king-street", "braddock-road", "national-airport", "crystal-city",
      "pentagon-city", "pentagon", "arlington-cemetery", "rosslyn",
      "foggy-bottom", "farragut-west", "mcpherson", "metro-center",
      "federal-triangle", "smithsonian", "lenfant", "federal-center",
      "capitol-south", "eastern-market", "potomac-ave", "stadium-armory",
      "benning-road", "capitol-heights",
    ],
  },
  {
    id: "OR",
    via: TRUNK_PLATFORMS,
    short: "Orange",
    long: "Orange Line — Vienna ↔ New Carrollton",
    color: "#ED8B00",
    stops: [
      "ballston", "virginia-sq", "clarendon", "court-house", "rosslyn",
      "foggy-bottom", "farragut-west", "mcpherson", "metro-center",
      "federal-triangle", "smithsonian", "lenfant", "federal-center",
      "capitol-south", "eastern-market", "potomac-ave", "stadium-armory",
      "minnesota-ave", "deanwood",
    ],
  },
  {
    id: "SV",
    via: TRUNK_PLATFORMS,
    short: "Silver",
    long: "Silver Line — Ashburn ↔ Largo",
    color: "#919D9D",
    stops: [
      "ballston", "virginia-sq", "clarendon", "court-house", "rosslyn",
      "foggy-bottom", "farragut-west", "mcpherson", "metro-center",
      "federal-triangle", "smithsonian", "lenfant", "federal-center",
      "capitol-south", "eastern-market", "potomac-ave", "stadium-armory",
      "benning-road", "capitol-heights",
    ],
  },
  {
    id: "YL",
    via: YLGR_PLATFORMS,
    short: "Yellow",
    long: "Yellow Line — Huntington ↔ Mt Vernon Sq",
    color: "#FFD100",
    stops: [
      "king-street", "braddock-road", "national-airport", "crystal-city",
      "pentagon-city", "pentagon", "lenfant", "archives", "gallery-place",
      "mt-vernon-sq", "shaw", "u-street", "columbia-heights", "georgia-ave",
      "fort-totten",
    ],
  },
  {
    id: "GR",
    via: YLGR_PLATFORMS,
    short: "Green",
    long: "Green Line — Branch Ave ↔ Greenbelt",
    color: "#00B140",
    stops: [
      "congress-heights", "anacostia", "navy-yard", "waterfront", "lenfant",
      "archives", "gallery-place", "mt-vernon-sq", "shaw", "u-street",
      "columbia-heights", "georgia-ave", "fort-totten", "west-hyattsville",
    ],
  },
];

// ── shape synthesis ──────────────────────────────────────────────────────────

/** FNV-1a, so a pattern id seeds the same wobble on every render. */
function seedOf(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Amplitude of the shape disagreement between two routes on one track. */
const WOBBLE_M = 5;

/** Curve radius at a direction change, metres. */
const CURVE_RADIUS_M = 220;

function wobble(pts: Pt[], seed: number): Pt[] {
  const random = mulberry32(seed);
  const f1 = 0.8 + random() * 0.8;
  const f2 = 2.5 + random() * 1.5;
  const p1 = random() * Math.PI * 2;
  const p2 = random() * Math.PI * 2;
  const total = polylineLength(pts);
  if (total === 0) return pts;

  let run = 0;
  return pts.map((p, i) => {
    if (i > 0) run += Math.hypot(p.x - pts[i - 1].x, p.y - pts[i - 1].y);
    const t = run / total;
    const lateral =
      WOBBLE_M *
      (0.55 * Math.sin(2 * Math.PI * f1 * t + p1) +
        0.45 * Math.sin(2 * Math.PI * f2 * t + p2));
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const direction = unit(sub(b, a));
    return { x: p.x + direction.y * lateral, y: p.y - direction.x * lateral };
  });
}

function buildFeed(): PortolanFeed {
  const byId = new Map(STATIONS.map((s) => [s[0], s]));
  const stops: PortolanStop[] = STATIONS.map(([stop_id, stop_name, lon, lat]) => ({
    stop_id,
    stop_name,
    stop_lon: lon,
    stop_lat: lat,
  }));
  const frame = frameFor(STATIONS.map(([, , lon, lat]) => [lon, lat] as LngLat));

  const routes: PortolanRoute[] = [];
  const patterns: PortolanPattern[] = [];
  for (const line of LINES) {
    routes.push({
      route_id: line.id,
      route_short_name: line.short,
      route_long_name: line.long,
      route_type: 1,
      route_color: line.color,
    });

    const anchors = line.stops.flatMap((id): Pt[] => {
      const override = line.via?.[id];
      if (override) {
        const points = (
          typeof override[0] === "number" ? [override] : override
        ) as Array<[number, number]>;
        return points.map((point) => frame.toXY(point));
      }
      const station = byId.get(id);
      return station ? [frame.toXY([station[2], station[3]])] : [];
    });
    // tangents between stations, a fixed-radius curve at each direction change,
    // resampled so the wobble lands evenly — a plausible GTFS shape, and one
    // that is identical for two lines wherever their station sequences agree
    const curved = roundCorners(anchors, CURVE_RADIUS_M, 10);
    const even = resampleByStep(curved, 25);
    const shaped = wobble(even, seedOf(line.id));

    patterns.push({
      pattern_id: `${line.id}-1`,
      route_id: line.id,
      shape: shaped.map((p) => frame.toLL(p) as LngLat),
      stops: line.stops,
    });
  }

  return { routes, stops, patterns };
}

export const dcMetroFeed: PortolanFeed = buildFeed();

/**
 * The transitive renderer's own dataset, as a portolan feed — the two engines
 * pointed at one input. Transitive carries its alignment per inter-stop hop
 * (`interStopGeometry`); portolan wants one shape per pattern, so the hops are
 * concatenated.
 */
export function fromTransitiveData(data: TransitiveData): PortolanFeed {
  const patterns: PortolanPattern[] = [];
  for (const pattern of data.patterns) {
    const shape: LngLat[] = [];
    for (const stop of pattern.stops) {
      for (const point of stop.geometry ?? []) {
        const last = shape[shape.length - 1];
        if (!last || last[0] !== point[0] || last[1] !== point[1]) shape.push(point);
      }
    }
    if (shape.length < 2) continue;
    patterns.push({
      pattern_id: pattern.pattern_id,
      route_id: pattern.route_id,
      shape,
      stops: pattern.stops.map((s) => s.stop_id),
    });
  }

  return {
    routes: data.routes.map((route) => ({
      route_id: route.route_id,
      route_short_name: route.route_short_name,
      route_long_name: route.route_long_name,
      route_type: route.route_type,
      route_color: route.route_color,
    })),
    stops: data.stops.map((stop) => ({
      stop_id: stop.stop_id,
      stop_name: stop.stop_name,
      stop_lat: stop.stop_lat,
      stop_lon: stop.stop_lon,
    })),
    patterns,
  };
}
