"use client";

import { useEffect, useMemo, useRef } from "react";
import type { GeoJSONSource } from "maplibre-gl";

import { useMap } from "@/registry/map";

import type { PortolanFrame } from "./engine/network";
import type { LngLat } from "./types";

const SHAPE_SOURCE = "portolan-shapes";
const SHAPE_LAYER = "portolan-shapes-layer";
const LINE_SOURCE = "portolan-lines";
const LINE_LAYER = "portolan-lines-layer";
const STATION_SOURCE = "portolan-stations";
const STATION_CASING = "portolan-stations-casing";
const STATION_FILL = "portolan-stations-fill";
const LABEL_SOURCE = "portolan-labels";
const LABEL_LAYER = "portolan-labels-layer";

const DIMMED = "#c9ced6";
/** Carto's basemaps ship these; a style without glyphs simply draws no labels. */
const LABEL_FONT = ["Open Sans Bold", "Noto Sans Regular"];

function empty<T extends GeoJSON.Geometry>(): GeoJSON.FeatureCollection<T> {
  return { type: "FeatureCollection", features: [] };
}

function lineData(
  frame: PortolanFrame,
  isFocused: (keys: string[]) => boolean,
): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  return {
    type: "FeatureCollection",
    features: frame.lines.map((line) => {
      const focused = isFocused([line.key]);
      return {
        type: "Feature",
        properties: {
          color: focused ? line.color : DIMMED,
          width: frame.widthPx,
          opacity: focused ? 1 : 0.55,
          // focused ribbons on top; otherwise the wider bundles first, so a
          // single line crossing a trunk reads as crossing it
          sortKey: (focused ? 100 : 0) - line.slotCount,
        },
        geometry: { type: "LineString", coordinates: line.coords },
      };
    }),
  };
}

function stationData(
  frame: PortolanFrame,
  isFocused: (keys: string[]) => boolean,
): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  return {
    type: "FeatureCollection",
    features: frame.stations
      .filter((station) => isFocused(station.keys))
      .map((station) => ({
        type: "Feature",
        properties: { interchange: station.interchange },
        geometry: { type: "LineString", coordinates: station.span },
      })),
  };
}

function labelData(
  frame: PortolanFrame,
  isFocused: (keys: string[]) => boolean,
): GeoJSON.FeatureCollection<GeoJSON.Point> {
  return {
    type: "FeatureCollection",
    features: frame.labels
      .filter((label) => isFocused(label.keys))
      .map((label) => ({
        type: "Feature",
        properties: {
          name: label.name,
          // interchanges win the collision fight, and show first when zoomed out
          rank: label.interchange ? 0 : 1,
        },
        geometry: { type: "Point", coordinates: label.at },
      })),
  };
}

function shapeData(
  shapes: Array<{ id: string; coords: LngLat[] }>,
): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  return {
    type: "FeatureCollection",
    features: shapes.map((shape) => ({
      type: "Feature",
      properties: { id: shape.id },
      geometry: { type: "LineString", coordinates: shape.coords },
    })),
  };
}

/**
 * Draws one faired frame.
 *
 * Every zoom-dependent quantity — the slot offsets, the node fronts, the
 * junction fillets — is already resolved into the coordinates by the FAIR
 * stage, so the whole network is one data-driven line layer. Upstream portolan
 * keeps the offsets in `line-offset` and eases them along `line-progress`,
 * which needs its MapLibre fork; here the frame is rebuilt when the zoom
 * changes instead.
 */
export function PortolanNetworkLayer({
  frame,
  isFocused,
  shapes,
}: {
  frame: PortolanFrame;
  isFocused: (keys: string[]) => boolean;
  /** the input alignments, drawn underneath when the "shapes" toggle is on */
  shapes?: Array<{ id: string; coords: LngLat[] }>;
}) {
  const { map } = useMap();

  const collections = useMemo(
    () => ({
      lines: lineData(frame, isFocused),
      stations: stationData(frame, isFocused),
      labels: labelData(frame, isFocused),
      shapes: shapes ? shapeData(shapes) : empty<GeoJSON.LineString>(),
    }),
    [frame, isFocused, shapes],
  );

  // `add` also runs on `styledata` — the style can finish loading long after the
  // mount effect — so it reads the latest collections rather than the ones that
  // existed when it was registered. An empty source would otherwise stay empty
  // until something happened to change the zoom.
  const data = useRef(collections);
  useEffect(() => {
    data.current = collections;
  }, [collections]);

  useEffect(() => {
    if (!map) return;

    const add = () => {
      if (!map.getSource(SHAPE_SOURCE)) {
        map.addSource(SHAPE_SOURCE, { type: "geojson", data: data.current.shapes });
      }
      if (!map.getSource(LINE_SOURCE)) {
        map.addSource(LINE_SOURCE, { type: "geojson", data: data.current.lines });
      }
      if (!map.getLayer(LINE_LAYER)) {
        map.addLayer({
          id: LINE_LAYER,
          type: "line",
          source: LINE_SOURCE,
          layout: {
            "line-cap": "round",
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
      // the input shapes go ABOVE the ribbons: they run down the middle of every
      // bundle, which is exactly where a band is drawn, so underneath them they
      // would be invisible — and their agreement with the centreline is the
      // point of the overlay
      if (!map.getLayer(SHAPE_LAYER)) {
        map.addLayer({
          id: SHAPE_LAYER,
          type: "line",
          source: SHAPE_SOURCE,
          layout: { "line-cap": "butt", "line-join": "round" },
          paint: {
            "line-color": "#111827",
            "line-width": 1.2,
            "line-opacity": 0.6,
            "line-dasharray": [1.5, 2],
          },
        });
      }
      if (!map.getSource(STATION_SOURCE)) {
        map.addSource(STATION_SOURCE, { type: "geojson", data: data.current.stations });
      }
      if (!map.getLayer(STATION_CASING)) {
        map.addLayer({
          id: STATION_CASING,
          type: "line",
          source: STATION_SOURCE,
          layout: { "line-cap": "round" },
          paint: {
            "line-color": "#111827",
            "line-width": ["+", ["*", frame.widthPx, 0.9], 2.4],
            "line-opacity": 0.9,
          },
        });
      }
      if (!map.getLayer(STATION_FILL)) {
        map.addLayer({
          id: STATION_FILL,
          type: "line",
          source: STATION_SOURCE,
          layout: { "line-cap": "round" },
          paint: {
            "line-color": "#ffffff",
            "line-width": ["*", frame.widthPx, 0.9],
          },
        });
      }
      if (!map.getSource(LABEL_SOURCE)) {
        map.addSource(LABEL_SOURCE, { type: "geojson", data: data.current.labels });
      }
      if (!map.getLayer(LABEL_LAYER)) {
        map.addLayer({
          id: LABEL_LAYER,
          type: "symbol",
          source: LABEL_SOURCE,
          layout: {
            "text-field": ["get", "name"],
            "text-font": LABEL_FONT,
            "text-size": ["interpolate", ["linear"], ["zoom"], 11, 10, 15, 13],
            "text-variable-anchor": ["left", "right", "top", "bottom"],
            "text-radial-offset": 0.7,
            "text-justify": "auto",
            "text-max-width": 8,
            // MapLibre resolves the collisions; interchanges are placed first
            "symbol-sort-key": ["get", "rank"],
          },
          paint: {
            "text-color": "#111827",
            "text-halo-color": "#ffffff",
            "text-halo-width": 1.4,
          },
        });
      }
    };

    if (map.isStyleLoaded()) add();
    map.on("styledata", add);

    return () => {
      map.off("styledata", add);
      for (const layer of [
        LABEL_LAYER,
        STATION_FILL,
        STATION_CASING,
        SHAPE_LAYER,
        LINE_LAYER,
      ]) {
        try {
          if (map.getLayer(layer)) map.removeLayer(layer);
        } catch {
          // teardown race during fast refresh
        }
      }
      for (const source of [LABEL_SOURCE, STATION_SOURCE, LINE_SOURCE, SHAPE_SOURCE]) {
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
    (map.getSource(LINE_SOURCE) as GeoJSONSource | undefined)?.setData(collections.lines);
    (map.getSource(STATION_SOURCE) as GeoJSONSource | undefined)?.setData(
      collections.stations,
    );
    (map.getSource(LABEL_SOURCE) as GeoJSONSource | undefined)?.setData(collections.labels);
    (map.getSource(SHAPE_SOURCE) as GeoJSONSource | undefined)?.setData(collections.shapes);
    for (const layer of [STATION_CASING, STATION_FILL]) {
      if (!map.getLayer(layer)) continue;
      const width = layer === STATION_CASING ? frame.widthPx * 0.9 + 2.4 : frame.widthPx * 0.9;
      map.setPaintProperty(layer, "line-width", width);
    }
  }, [map, frame, collections]);

  return null;
}
