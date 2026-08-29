"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { Map as MapView } from "@/registry/map";

import { dcMetroFeed } from "./portolan/data";
import {
  buildFrame,
  buildNetwork,
  inputShapes,
  type PortolanNetwork,
} from "./portolan/engine/network";
import { PortolanNetworkLayer } from "./portolan/network-layer";
import { normalizeColor, type LngLat } from "./portolan/types";

const INITIAL_VIEWPORT = {
  center: [-77.01, 38.892] as LngLat,
  zoom: 10.8,
  bearing: 0,
  pitch: 0,
};

/** The frame is rebuilt per zoom, so quantise it rather than chase every pixel. */
const ZOOM_STEP = 0.1;

export function PortolanCard() {
  const [viewport, setViewport] = useState(INITIAL_VIEWPORT);
  const [network, setNetwork] = useState<PortolanNetwork | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [showShapes, setShowShapes] = useState(false);

  // CHART through ORDER is half a second of work on this feed; run it off the
  // first paint so the basemap is already up while the network is built
  useEffect(() => {
    const id = window.setTimeout(() => setNetwork(buildNetwork(dcMetroFeed)), 0);
    return () => window.clearTimeout(id);
  }, []);

  const zoom = Math.round(viewport.zoom / ZOOM_STEP) * ZOOM_STEP;
  const frame = useMemo(
    () => (network ? buildFrame(network, zoom) : null),
    [network, zoom],
  );
  const shapes = useMemo(() => (network ? inputShapes(network) : []), [network]);

  const isFocused = useCallback(
    (keys: string[]) => selected === null || keys.includes(selected),
    [selected],
  );

  // slots are keyed by display colour, which is what portolan trunks by and
  // what a segment carries — so focus works the same on an imported build
  const lines = useMemo(
    () =>
      dcMetroFeed.routes.map((route) => ({
        key: normalizeColor(route.route_color),
        name: route.route_short_name,
        color: route.route_color,
      })),
    [],
  );

  return (
    <div className="relative h-full w-full">
      <MapView
        viewport={viewport}
        theme="light"
        onViewportChange={setViewport}
        loading={!frame}
      >
        {frame ? (
          <PortolanNetworkLayer
            frame={frame}
            isFocused={isFocused}
            shapes={showShapes ? shapes : undefined}
          />
        ) : null}
      </MapView>

      <div className="absolute top-2 left-2 z-10 flex flex-wrap gap-1">
        <button
          type="button"
          onClick={() => setSelected(null)}
          className={
            "rounded-full px-2.5 py-1 text-[10px] font-semibold leading-none transition-colors " +
            (selected === null
              ? "bg-foreground text-background shadow"
              : "bg-background/85 text-foreground/80 hover:bg-background")
          }
        >
          All
        </button>
        {lines.map((line) => (
          <button
            key={line.key}
            type="button"
            onClick={() => setSelected(selected === line.key ? null : line.key)}
            className={
              "rounded-full px-2.5 py-1 text-[10px] font-semibold leading-none text-white transition-opacity " +
              (selected === null || selected === line.key ? "opacity-100" : "opacity-40")
            }
            style={{ backgroundColor: line.color }}
          >
            {line.name}
          </button>
        ))}
      </div>

      <button
        type="button"
        onClick={() => setShowShapes((value) => !value)}
        className={
          "absolute top-2 right-2 z-10 rounded-full px-2.5 py-1 text-[10px] font-semibold leading-none transition-colors " +
          (showShapes
            ? "bg-foreground text-background shadow"
            : "bg-background/85 text-foreground/80 hover:bg-background")
        }
      >
        GTFS shapes
      </button>

      {network ? (
        <p className="absolute right-4 bottom-7 z-10 text-[10px] font-medium text-muted-foreground drop-shadow-sm">
          {network.stats.edges} corridors · {network.stats.crossings} crossings · zoom{" "}
          {viewport.zoom.toFixed(1)}
        </p>
      ) : null}
    </div>
  );
}
