"use client";

import { useCallback, useMemo, useState } from "react";

import { Map as MapView } from "@/registry/map";

import { layoutLabels } from "./transitive/labeler";
import { buildFrame, journeys } from "./transitive/layout";
import { PlaceMarker, RouteBadge, StationMarker } from "./transitive/markers";
import { TransitiveNetworkLayer } from "./transitive/network-layer";
import { LIVE_SCENARIO_ID, ScenarioExplorer } from "./transitive/scenarios";
import type { LngLat } from "./transitive/types";

const INITIAL_VIEWPORT = {
  center: [-77.042, 38.9] as LngLat,
  zoom: 13.1,
  bearing: 0,
  pitch: 0,
};

const JOURNEY_OPTIONS = [{ id: null, label: "All" }, ...journeys.map((j) => ({ id: j.id, label: j.name }))];

const PLACE_LETTERS: Record<string, string> = { from: "A", to: "B" };

export function TransitiveCard({
  scenario = LIVE_SCENARIO_ID,
}: {
  scenario?: string;
}) {
  const [viewport, setViewport] = useState(INITIAL_VIEWPORT);
  const [selectedJourney, setSelectedJourney] = useState<string | null>(null);

  const frame = useMemo(() => buildFrame(viewport.zoom), [viewport.zoom]);

  const isFocused = useCallback(
    (journeyIds: string[]) =>
      selectedJourney === null || journeyIds.includes(selectedJourney),
    [selectedJourney],
  );

  const labels = useMemo(() => layoutLabels(frame, isFocused), [frame, isFocused]);

  // Engine scenario demos replace the live map with a static SVG rendered by the
  // same engine, isolating one layout stage (see transitive/scenarios.tsx).
  if (scenario !== LIVE_SCENARIO_ID) {
    return <ScenarioExplorer key={scenario} scenarioId={scenario} />;
  }

  return (
    <div className="relative h-full w-full">
      <MapView viewport={viewport} theme="light" onViewportChange={setViewport}>
        <TransitiveNetworkLayer frame={frame} isFocused={isFocused} />

        {labels.badges.map((badge) => (
          <RouteBadge key={badge.id} placement={badge} />
        ))}

        {frame.markers.map((marker) =>
          marker.kind === "place" ? (
            <PlaceMarker
              key={marker.id}
              marker={marker}
              letter={PLACE_LETTERS[marker.id] ?? "•"}
              placement={labels.points.get(marker.id)}
            />
          ) : (
            <StationMarker
              key={marker.id}
              marker={marker}
              focused={isFocused(marker.journeyIds)}
              placement={labels.points.get(marker.id)}
            />
          ),
        )}
      </MapView>

      <div className="absolute left-2 top-2 z-10 flex flex-wrap gap-1">
        {JOURNEY_OPTIONS.map((opt) => (
          <button
            key={opt.id ?? "all"}
            type="button"
            onClick={() => setSelectedJourney(opt.id)}
            className={
              "rounded-full px-2.5 py-1 text-[10px] font-semibold leading-none transition-colors " +
              (selectedJourney === opt.id
                ? "bg-foreground text-background shadow"
                : "bg-background/85 text-foreground/80 hover:bg-background")
            }
          >
            {opt.id ? opt.label.replace(/ via .*/, "") : opt.label}
          </button>
        ))}
      </div>

      <p className="absolute right-4 bottom-7 z-10 text-[10px] font-medium text-muted-foreground drop-shadow-sm">
        Zoom {viewport.zoom.toFixed(1)} ·{" "}
        {frame.progress < 0.5 ? "schematic" : "geographic"}
      </p>
    </div>
  );
}
