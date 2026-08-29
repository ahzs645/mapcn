"use client";

/**
 * Portolan pipeline explorer (internal dev page).
 *
 * Runs the real feed through the real engine and draws one stage at a time, so
 * each stage can be seen doing its job: the shapes it was given, the support
 * graph those shapes merged into, what the median refinement moved, and the
 * faired ribbons at a chosen zoom. The controls switch stages off — a single
 * construction round instead of the converged one, refinement skipped — which
 * is the fastest way to see what a stage is actually worth.
 */

import { useMemo, useState } from "react";

import { dcMetroFeed } from "@/app/examples/_components/portolan/data";
import {
  buildFrame,
  buildNetwork,
  type PortolanNetwork,
} from "@/app/examples/_components/portolan/engine/network";
import type { Pt } from "@/app/examples/_components/portolan/engine/geo";
import { centerlineDeviation } from "@/app/examples/_components/portolan/engine/refine";
import { maxTurnDegrees } from "@/app/examples/_components/portolan/engine/fair";

type StageId = "input" | "support" | "graph" | "ribbons";

const STAGES: Array<{ id: StageId; name: string; blurb: string }> = [
  {
    id: "input",
    name: "1 · CHART",
    blurb:
      "The feed as given: one shape per pattern, in the local metric frame. Shared corridors arrive as several near-parallel shapes a few metres apart, never as one.",
  },
  {
    id: "support",
    name: "2 · SUPPORT",
    blurb:
      "Every shape inserted longest-first and merged sample by sample. Edge colour is the number of colours riding it — this is where a corridor stops being N shapes and becomes one edge with N labels.",
  },
  {
    id: "graph",
    name: "3 · BERTH + REFINE",
    blurb:
      "Attribution re-derived by map-matching each pattern back onto the graph, then each edge re-seated on the median of its members. Nodes are the junctions the pipeline found.",
  },
  {
    id: "ribbons",
    name: "4 · ORDER + FAIR",
    blurb:
      "Slots assigned to minimise crossings, edges cut back from their junctions, and every continuing colour reconnected across the node. This is what gets drawn.",
  },
];

const SIZE = { width: 820, height: 560, pad: 24 };

export default function PortolanEnginePage() {
  const [stage, setStage] = useState<StageId>("ribbons");
  const [zoom, setZoom] = useState(13);
  const [rounds, setRounds] = useState(4);
  const [refine, setRefine] = useState(true);

  const network = useMemo(
    () => buildNetwork(dcMetroFeed, { rounds, skipRefine: !refine }),
    [rounds, refine],
  );
  const view = useMemo(() => renderStage(network, stage, zoom), [network, stage, zoom]);
  const active = STAGES.find((s) => s.id === stage)!;

  return (
    <div className="min-h-screen bg-background p-8 text-foreground">
      <h1 className="text-xl font-bold">Portolan pipeline — stages</h1>
      <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
        The bundled Washington Metro feed through the real engine. Every stage
        below is the same code the example renders with.
      </p>

      <div className="mt-4 flex flex-wrap gap-2">
        {STAGES.map((s) => (
          <button
            key={s.id}
            onClick={() => setStage(s.id)}
            className={
              "rounded-md border px-3 py-1.5 text-sm font-medium transition-colors " +
              (s.id === stage
                ? "border-foreground bg-foreground text-background"
                : "border-border hover:bg-muted")
            }
          >
            {s.name}
          </button>
        ))}
      </div>

      <div className="mt-5 grid grid-cols-1 gap-6 lg:grid-cols-[820px_1fr]">
        <div className="rounded-lg border bg-card p-2">
          <svg
            viewBox={`0 0 ${SIZE.width} ${SIZE.height}`}
            className="w-full"
            role="img"
            aria-label={active.name}
          >
            {view.paths.map((path, i) => (
              <path
                key={i}
                d={path.d}
                fill="none"
                stroke={path.stroke}
                strokeWidth={path.width}
                strokeDasharray={path.dash}
                strokeLinecap="round"
                strokeLinejoin="round"
                opacity={path.opacity}
              />
            ))}
            {view.nodes.map((node, i) => (
              <circle
                key={i}
                cx={node.x}
                cy={node.y}
                r={3.5}
                fill="var(--background)"
                stroke="var(--foreground)"
                strokeWidth={1.5}
              />
            ))}
          </svg>
        </div>

        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">{active.blurb}</p>

          <label className="block text-sm">
            <span className="font-medium">Zoom (FAIR is per zoom): {zoom.toFixed(1)}</span>
            <input
              type="range"
              min={10}
              max={16}
              step={0.5}
              value={zoom}
              onChange={(e) => setZoom(Number(e.target.value))}
              className="mt-1 w-full"
            />
          </label>

          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={rounds > 1}
              onChange={(e) => setRounds(e.target.checked ? 4 : 1)}
            />
            Re-run construction in rounds until edge length settles
          </label>

          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              type="checkbox"
              checked={refine}
              onChange={(e) => setRefine(e.target.checked)}
            />
            Median-strand refinement
          </label>

          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-md bg-muted p-3 text-xs text-muted-foreground">
            <dt>corridors</dt>
            <dd className="text-right font-medium">{network.stats.edges}</dd>
            <dt>junctions</dt>
            <dd className="text-right font-medium">{network.stats.nodes}</dd>
            <dt>match coverage</dt>
            <dd className="text-right font-medium">
              {(network.stats.coverage * 100).toFixed(1)}%
            </dd>
            <dt>crossings after ORDER</dt>
            <dd className="text-right font-medium">{network.stats.crossings}</dd>
            <dt>mean |deviation| from shapes</dt>
            <dd className="text-right font-medium">{view.deviation.toFixed(2)} m</dd>
            <dt>sharpest turn drawn</dt>
            <dd className="text-right font-medium">{view.maxTurn.toFixed(0)}°</dd>
          </dl>
        </div>
      </div>
    </div>
  );
}

type StagePath = { d: string; stroke: string; width: number; dash?: string; opacity: number };
type StageView = { paths: StagePath[]; nodes: Pt[]; deviation: number; maxTurn: number };

/** Slot-count palette for the support graph — how many colours ride an edge. */
const BUNDLE_COLORS = ["#94a3b8", "#0ea5e9", "#8b5cf6", "#ef4444", "#f59e0b"];

function renderStage(network: PortolanNetwork, stage: StageId, zoom: number): StageView {
  const everything: Pt[][] =
    stage === "input"
      ? network.paths.map((p) => p.pts)
      : [...network.graph.edges.values()].map((e) => e.pts);
  const fit = fitTransform(everything);

  const paths: StagePath[] = [];
  const nodes: Pt[] = [];

  if (stage === "input") {
    for (const path of network.paths) {
      paths.push({
        d: toPath(path.pts, fit),
        stroke: network.colors.get(path.key) ?? "#64748b",
        width: 1.5,
        opacity: 0.9,
      });
    }
  } else if (stage === "ribbons") {
    const frame = buildFrame(network, zoom);
    // the frame is in lng/lat; bring it back through the same frame to fit
    for (const line of frame.lines) {
      paths.push({
        d: toPath(line.coords.map((ll) => network.frame.toXY(ll)), fit),
        stroke: line.color,
        width: Math.max(1, frame.widthPx * 0.6),
        opacity: 1,
      });
    }
    for (const station of frame.stations) {
      paths.push({
        d: toPath(station.span.map((ll) => network.frame.toXY(ll)), fit),
        stroke: "#111827",
        width: Math.max(1.5, frame.widthPx * 0.8),
        opacity: 1,
      });
    }
  } else {
    for (const edge of network.graph.edges.values()) {
      const count = Math.min(edge.keys.size, BUNDLE_COLORS.length) - 1;
      paths.push({
        d: toPath(edge.pts, fit),
        stroke: BUNDLE_COLORS[Math.max(0, count)],
        width: 1 + edge.keys.size * 0.7,
        opacity: 0.95,
      });
    }
    if (stage === "graph") {
      for (const path of network.paths) {
        paths.push({
          d: toPath(path.pts, fit),
          stroke: "#111827",
          width: 0.8,
          dash: "2 3",
          opacity: 0.5,
        });
      }
      for (const node of network.graph.nodes.values()) nodes.push(project(node.p, fit));
    }
  }

  return {
    paths,
    nodes,
    deviation: centerlineDeviation(network.graph, network.paths),
    maxTurn: maxTurnDegrees(
      [...network.graph.edges.values()].map((edge) => ({
        id: `${edge.id}`,
        kind: "body" as const,
        key: "",
        edge: edge.id,
        node: null,
        slot: 0,
        slotCount: 1,
        offsetPx: 0,
        pts: edge.pts,
      })),
    ),
  };
}

type Fit = { scale: number; dx: number; dy: number };

function fitTransform(groups: Pt[][]): Fit {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const group of groups) {
    for (const p of group) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!Number.isFinite(minX)) return { scale: 1, dx: 0, dy: 0 };
  const scale = Math.min(
    (SIZE.width - SIZE.pad * 2) / Math.max(1, maxX - minX),
    (SIZE.height - SIZE.pad * 2) / Math.max(1, maxY - minY),
  );
  return {
    scale,
    dx: SIZE.pad - minX * scale + (SIZE.width - SIZE.pad * 2 - (maxX - minX) * scale) / 2,
    // frame y points north, SVG y points down
    dy: SIZE.pad + maxY * scale + (SIZE.height - SIZE.pad * 2 - (maxY - minY) * scale) / 2,
  };
}

function project(p: Pt, fit: Fit): Pt {
  return { x: p.x * fit.scale + fit.dx, y: fit.dy - p.y * fit.scale };
}

function toPath(pts: Pt[], fit: Fit): string {
  if (pts.length === 0) return "";
  // drop vertices that land on the same device pixel; the SVG is a diagram
  const out: string[] = [];
  let last: Pt | null = null;
  for (const p of pts) {
    const q = project(p, fit);
    if (last && Math.abs(q.x - last.x) < 0.4 && Math.abs(q.y - last.y) < 0.4) continue;
    out.push(`${out.length === 0 ? "M" : "L"}${q.x.toFixed(1)} ${q.y.toFixed(1)}`);
    last = q;
  }
  return out.join(" ");
}
