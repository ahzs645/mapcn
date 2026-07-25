"use client";

import { useEffect } from "react";
import type { GeoJSONSource } from "maplibre-gl";

import { useMap } from "@/registry/map";

import type { Frame } from "./layout";
import { NOT_FOCUSED_COLOR } from "./styler";

const LINE_SOURCE = "transitive-lines";
const WALK_LAYER = "transitive-walk-layer";
const TRANSIT_LAYER = "transitive-transit-layer";
const DOTS_SOURCE = "transitive-dots";
const DOTS_LAYER = "transitive-dots-layer";

/**
 * Draws a frame. Everything zoom-dependent — lane offsets, corner radius,
 * stroke width — is already resolved into the frame's coordinates and
 * properties, so the layers are plain data-driven styles and the whole network
 * is two line layers rather than one layer per edge.
 */
function lineData(
  frame: Frame,
  isFocused: (journeyIds: string[]) => boolean,
): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  return {
    type: "FeatureCollection",
    features: frame.edges.map((edge) => {
      const focused = isFocused(edge.journeyIds);
      return {
        type: "Feature",
        properties: {
          kind: edge.type,
          color: focused ? edge.color : NOT_FOCUSED_COLOR,
          width: edge.widthPx,
          opacity: focused ? 0.95 : edge.type === "WALK" ? 0 : 0.45,
          sortKey: edge.sortKey + (focused ? 10 : 0),
        },
        geometry: { type: "LineString", coordinates: edge.coords },
      };
    }),
  };
}

function dotData(
  frame: Frame,
  isFocused: (journeyIds: string[]) => boolean,
): GeoJSON.FeatureCollection<GeoJSON.Point> {
  return {
    type: "FeatureCollection",
    features: frame.dots
      .filter((dot) => isFocused(dot.journeyIds))
      .map((dot) => ({
        type: "Feature",
        properties: { radius: dot.radiusPx },
        geometry: { type: "Point", coordinates: dot.center },
      })),
  };
}

export function TransitiveNetworkLayer({
  frame,
  isFocused,
}: {
  frame: Frame;
  isFocused: (journeyIds: string[]) => boolean;
}) {
  const { map } = useMap();

  useEffect(() => {
    if (!map) return;

    const add = () => {
      if (!map.getSource(LINE_SOURCE)) {
        map.addSource(LINE_SOURCE, {
          type: "geojson",
          data: lineData(frame, isFocused),
        });
      }
      if (!map.getLayer(WALK_LAYER)) {
        map.addLayer({
          id: WALK_LAYER,
          type: "line",
          source: LINE_SOURCE,
          filter: ["==", ["get", "kind"], "WALK"],
          layout: { "line-cap": "round", "line-join": "round" },
          paint: {
            "line-color": ["get", "color"],
            "line-width": ["get", "width"],
            "line-opacity": ["get", "opacity"],
            "line-dasharray": [0.1, 1.6],
          },
        });
      }
      if (!map.getLayer(TRANSIT_LAYER)) {
        map.addLayer({
          id: TRANSIT_LAYER,
          type: "line",
          source: LINE_SOURCE,
          filter: ["==", ["get", "kind"], "TRANSIT"],
          layout: {
            "line-cap": "butt",
            "line-join": "round",
            "line-sort-key": ["get", "sortKey"],
          },
          paint: {
            "line-color": ["get", "color"],
            "line-width": ["get", "width"],
            "line-opacity": ["get", "opacity"],
          },
        });
      }
      if (!map.getSource(DOTS_SOURCE)) {
        map.addSource(DOTS_SOURCE, {
          type: "geojson",
          data: dotData(frame, isFocused),
        });
      }
      if (!map.getLayer(DOTS_LAYER)) {
        map.addLayer({
          id: DOTS_LAYER,
          type: "circle",
          source: DOTS_SOURCE,
          paint: {
            "circle-radius": ["get", "radius"],
            "circle-color": "#ffffff",
          },
        });
      }
    };

    if (map.isStyleLoaded()) add();
    map.on("styledata", add);

    return () => {
      map.off("styledata", add);
      for (const layer of [DOTS_LAYER, TRANSIT_LAYER, WALK_LAYER]) {
        try {
          if (map.getLayer(layer)) map.removeLayer(layer);
        } catch {
          // teardown race during fast refresh
        }
      }
      for (const source of [DOTS_SOURCE, LINE_SOURCE]) {
        try {
          if (map.getSource(source)) map.removeSource(source);
        } catch {
          // teardown race during fast refresh
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map]);

  useEffect(() => {
    if (!map) return;
    const lines = map.getSource(LINE_SOURCE) as GeoJSONSource | undefined;
    lines?.setData(lineData(frame, isFocused));
    const dots = map.getSource(DOTS_SOURCE) as GeoJSONSource | undefined;
    dots?.setData(dotData(frame, isFocused));
  }, [map, frame, isFocused]);

  return null;
}
