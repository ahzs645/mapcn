"use client";

/**
 * Engine scenario explorer — shared by the `/examples/transitive` sidebar and
 * the internal `/dev/transitive-engine` page.
 *
 * Each scenario runs the REAL dataset through the REAL engine with one layout
 * stage turned on or off, and draws the result as a static SVG (no map, no
 * morph), so the contribution of each stage is visible as a before → after:
 *
 *   - schematic → `Edge.calculateGeometry` angle constraint + elbow
 *   - bundle    → `Graph.apply2DOffsets` alignment bundling + lane ordering
 *   - cluster   → `PointClusterMap` nearby-stop merging
 */

import { useMemo, useState } from "react";

import { conveyalProfileData } from "./conveyal-profile";
import { transitiveData } from "./data";
import { distance, type Vec } from "./engine/geom";
import { Network, type RegimeOptions } from "./engine/network";
import { constructMergedMarker, renderSchematic } from "./engine/render";
import type { TransitiveData } from "./types";

/** The default canvas: the live MapLibre network, not a static demo. */
export const LIVE_SCENARIO_ID = "live";

export type Scenario = {
  id: string;
  name: string;
  gaps: string[];
  blurb: string;
  toggleLabel: string;
  /** engine options with the feature enabled / disabled */
  on: RegimeOptions;
  off: RegimeOptions;
  /** when true the scenario is driven by the threshold slider instead */
  slider?: boolean;
  /** dataset to run; defaults to the bundled example */
  data?: TransitiveData;
};

const BASE: RegimeOptions = {
  angleConstraint: 45,
  gridCellSize: 25,
  mergeVertexThreshold: 0,
  internalVertexFactor: 0,
};

export const SCENARIOS: Scenario[] = [
  {
    id: "schematic",
    name: "Derived schematic",
    gaps: ["G1"],
    blurb:
      "The octolinear layout is computed, not authored. Each edge's two endpoint angles are snapped to a multiple of the angle constraint and joined by a single elbow. Turn the constraint off and you get the raw vertex-to-vertex geometry the data actually contains.",
    toggleLabel: "45° angle constraint (vs unconstrained)",
    on: BASE,
    off: { ...BASE, angleConstraint: 1 },
  },
  {
    id: "bundle",
    name: "Alignment bundling",
    gaps: ["G2", "G3", "G4"],
    blurb:
      "Blue and Orange share one graph edge into Metro Center, so they bundle into two lanes ordered by the topological comparison. Red touches the same corner but lies on a different alignment, so it is not pulled into their bundle. Switch bundling off and the two lines draw on top of each other.",
    toggleLabel: "apply2DOffsets (lane bundling)",
    on: BASE,
    off: BASE,
  },
  {
    id: "cluster",
    name: "Nearby stops (clustering)",
    gaps: ["G6"],
    blurb:
      "Farragut North and K St NW sit 94 m apart. Drag the threshold up (= zooming out) and PointClusterMap folds them into one MULTI marker, and the walk transfer between them disappears with them; drop it and they split apart again.",
    toggleLabel: "(use the threshold slider)",
    on: BASE,
    off: BASE,
    slider: true,
  },
  {
    id: "conveyal",
    name: "Conveyal profile dataset",
    gaps: ["G1", "G5"],
    blurb:
      "The 106-stop DC dataset that ships with transitive.js, rendered by the same engine — long runs with pass-through stops, and a three-lane trunk into Metro Center. Because that bundle is wider than a station marker, the interchange stretches into a pill; toggle collapseTransfers to fold the K St NW walk transfer into Farragut North the way conveyal's demo does.",
    toggleLabel: "collapseTransfers (fold short walk transfers)",
    data: conveyalProfileData,
    on: {
      angleConstraint: 45,
      gridCellSize: 300,
      mergeVertexThreshold: 100,
      internalVertexFactor: 1e6,
      collapseTransferThreshold: 150,
    },
    off: {
      angleConstraint: 45,
      gridCellSize: 300,
      mergeVertexThreshold: 100,
      internalVertexFactor: 1e6,
    },
  },
  {
    id: "internal",
    name: "Internal vertices",
    gaps: ["G1"],
    blurb:
      "transitive.js promotes pass-through stops to real graph vertices before it constrains the angles, so a long run bends through the stations that carry the corridor's shape. Turn it off and the whole run between two segment endpoints is a single edge with a single elbow — the schematic stops tracking the geography. These are transitive's own settings for this dataset (its ProfileWith45DegreeAngles story).",
    toggleLabel: "createInternalVertexPoints",
    data: conveyalProfileData,
    on: {
      angleConstraint: 45,
      gridCellSize: 200,
      mergeVertexThreshold: 0,
      internalVertexFactor: 0,
    },
    off: {
      angleConstraint: 45,
      gridCellSize: 200,
      mergeVertexThreshold: 0,
      internalVertexFactor: 1e6,
    },
  },
];

export function getScenario(id: string): Scenario | undefined {
  return SCENARIOS.find((s) => s.id === id);
}

export type ScenarioLine = {
  id: string;
  color: string;
  width: number;
  points: Array<[number, number]>;
};

export type ScenarioMarker = {
  x: number;
  y: number;
  w: number;
  h: number;
  rx: number;
  name: string;
  count: number;
};

export type ScenarioView = {
  lines: ScenarioLine[];
  markers: ScenarioMarker[];
  W: number;
  H: number;
  edgeCount: number;
  vertexCount: number;
};

const W = 820;
const H = 380;
const PAD = 70;

/** Run a scenario through the engine and project it into SVG space. Pure. */
export function computeScenarioView(
  scenario: Scenario,
  feature: boolean,
  threshold: number,
): ScenarioView {
  const options: RegimeOptions = scenario.slider
    ? { ...BASE, mergeVertexThreshold: threshold }
    : feature
      ? scenario.on
      : scenario.off;

  const network = new Network(scenario.data ?? transitiveData, options);
  if (scenario.id === "bundle" && !feature) {
    for (const rEdge of network.renderedEdges) rEdge.clearOffsets();
  }

  // fit the graph to the canvas, then derive metres-per-pixel from that fit so
  // the pixel-denominated offsets and corner radius come out at their true size
  const [min, max] = network.graph.bounds();
  const spanX = Math.max(max.x - min.x, 1);
  const spanY = Math.max(max.y - min.y, 1);
  const metresPerPx = Math.max(spanX / (W - 2 * PAD), spanY / (H - 2 * PAD));
  const cx = (min.x + max.x) / 2;
  const cy = (min.y + max.y) / 2;
  const project = (p: Vec): [number, number] => [
    round(W / 2 + (p.x - cx) / metresPerPx),
    round(H / 2 - (p.y - cy) / metresPerPx),
  ];

  const lines: ScenarioLine[] = [];
  for (const rEdge of network.renderedEdges) {
    const route = rEdge.patterns[0]?.route;
    const width = rEdge.type === "WALK" ? 4 : route?.route_type === 3 ? 7 : 10;
    const coords = renderSchematic(
      rEdge.graphEdge,
      rEdge.fromOffset * (width - 2),
      rEdge.toOffset * (width - 2),
      metresPerPx,
      rEdge.forward,
    );
    lines.push({
      id: `re-${rEdge.id}`,
      color: route ? route.route_color : "#86cdf9",
      width,
      points: coords.map(project),
    });
  }
  lines.sort((a, b) => a.width - b.width);

  const markers: ScenarioMarker[] = [];
  for (const vertex of network.graph.vertices) {
    const point = vertex.point;
    if (point.type === "PLACE") continue;
    if (!point.containsSegmentEndPoint()) continue;
    const endpoints: Vec[] = [];
    for (const edge of vertex.edges) {
      for (const rEdge of edge.renderedEdges) {
        const coords = renderSchematic(
          edge,
          rEdge.fromOffset * 8,
          rEdge.toOffset * 8,
          metresPerPx,
          rEdge.forward,
        );
        const atStart =
          (edge.fromVertex === vertex && rEdge.forward) ||
          (edge.toVertex === vertex && !rEdge.forward);
        endpoints.push(atStart ? coords[0] : coords[coords.length - 1]);
      }
    }
    const widest = Math.max(
      ...vertex.edges.flatMap((edge) =>
        edge.renderedEdges.map((r) =>
          r.type === "WALK" ? 4 : r.patterns[0]?.route.route_type === 3 ? 7 : 10,
        ),
      ),
      0,
    );
    const marker = constructMergedMarker(
      endpoints,
      point,
      2,
      3,
      9,
      metresPerPx,
      "floored",
      widest,
    );
    if (!marker) continue;
    const c = project(marker.center);
    const w = marker.width / metresPerPx;
    const h = marker.height / metresPerPx;
    markers.push({
      x: round(c[0] - w / 2),
      y: round(c[1] - h / 2),
      w: round(w),
      h: round(h),
      rx: round(marker.radius / metresPerPx),
      name: point.displayName(),
      count: point.type === "MULTI" ? point.members.length : 1,
    });
  }

  return {
    lines,
    markers,
    W,
    H,
    edgeCount: network.graph.edges.length,
    vertexCount: network.graph.vertices.length,
  };
}

/** round for deterministic SSR/CSR markup */
function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Presentational SVG for a computed scenario view. */
export function ScenarioCanvas({
  view,
  className,
}: {
  view: ScenarioView;
  className?: string;
}) {
  return (
    <svg
      viewBox={`0 0 ${view.W} ${view.H}`}
      className={className}
      style={{ background: "#fafafa" }}
    >
      {Array.from({ length: 9 }).map((_, i) => (
        <line
          key={`v${i}`}
          x1={(i * view.W) / 8}
          y1={0}
          x2={(i * view.W) / 8}
          y2={view.H}
          stroke="#eee"
        />
      ))}
      {view.lines.map((line) => (
        <polyline
          key={line.id}
          points={line.points.map((p) => p.join(",")).join(" ")}
          fill="none"
          stroke={line.color}
          strokeWidth={line.width}
          strokeLinecap="butt"
          strokeLinejoin="round"
          opacity={0.95}
        />
      ))}
      {view.markers.map((m, i) => (
        <g key={i}>
          <rect
            x={m.x}
            y={m.y}
            width={m.w}
            height={m.h}
            rx={m.rx}
            ry={m.rx}
            fill="#fff"
            stroke={m.count > 1 ? "#0b1f4d" : "#333"}
            strokeWidth={m.count > 1 ? 3 : 2}
          />
          <text x={m.x + m.w + 6} y={m.y + m.h / 2 + 4} fontSize={11} fill="#333">
            {m.name}
            {m.count > 1 ? ` +${m.count - 1}` : ""}
          </text>
        </g>
      ))}
    </svg>
  );
}

/**
 * Self-contained scenario demo: the SVG canvas plus a floating before/after
 * control and a graph-size readout. Mount with `key={scenarioId}` so the
 * control state resets when the scenario changes.
 */
export function ScenarioExplorer({ scenarioId }: { scenarioId: string }) {
  const scenario = getScenario(scenarioId);
  const [feature, setFeature] = useState(true);
  const [threshold, setThreshold] = useState(60);

  const view = useMemo(
    () => (scenario ? computeScenarioView(scenario, feature, threshold) : null),
    [scenario, feature, threshold],
  );

  if (!scenario || !view) return null;

  return (
    <div className="relative flex h-full w-full items-center justify-center bg-[#fafafa] p-4">
      <ScenarioCanvas view={view} className="h-auto w-full max-w-[820px]" />

      <div className="absolute left-4 top-4 z-10 max-w-[min(20rem,calc(100%-2rem))] rounded-lg border border-border/60 bg-background/90 p-3 shadow-sm backdrop-blur">
        <div className="text-xs font-semibold text-foreground">
          {scenario.name}{" "}
          <span className="font-normal text-muted-foreground">
            {scenario.gaps.join(" ")}
          </span>
        </div>
        {scenario.slider ? (
          <label className="mt-2 block text-xs">
            <span className="font-medium text-foreground">
              Cluster threshold (zoom out →): {threshold} m
            </span>
            <input
              type="range"
              min={0}
              max={900}
              step={10}
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))}
              className="mt-1 w-full accent-primary"
            />
          </label>
        ) : (
          <label className="mt-2 flex items-center gap-2 text-xs font-medium text-foreground">
            <input
              type="checkbox"
              checked={feature}
              onChange={(e) => setFeature(e.target.checked)}
              className="size-3.5 accent-primary"
            />
            {scenario.toggleLabel}
          </label>
        )}
      </div>

      <div className="absolute bottom-4 right-4 z-10 rounded-md bg-background/90 px-2.5 py-1 text-[11px] text-muted-foreground shadow-sm backdrop-blur">
        graph: <b className="text-foreground">{view.vertexCount}</b> vertices ·{" "}
        <b className="text-foreground">{view.edgeCount}</b> edges
      </div>
    </div>
  );
}

export { distance };
