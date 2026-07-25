"use client";

import { MapMarker, MarkerContent } from "@/registry/map";

import type { BadgePlacement, PointLabelPlacement } from "./labeler";
import type { FrameMarker } from "./layout";
import { NOT_FOCUSED_STROKE } from "./styler";

const LABEL_TEXT_SHADOW =
  "0 1px 0 var(--background),0 -1px 0 var(--background),1px 0 0 var(--background),-1px 0 0 var(--background)";

function LabelSpan({ placement }: { placement: PointLabelPlacement | undefined }) {
  if (!placement) return null;
  return (
    <span
      className="pointer-events-none absolute left-0 top-0 whitespace-nowrap text-center font-semibold leading-none text-foreground"
      style={{
        transform: `translate(${placement.offsetX}px, ${placement.offsetY}px) translate(-50%, -50%)`,
        fontSize: placement.fontSize,
        textShadow: LABEL_TEXT_SHADOW,
      }}
    >
      {placement.text}
    </span>
  );
}

/**
 * A station marker. Its size and shape come straight from the engine's merged
 * marker (the bounding box of the rendered lane endpoints, padded), so it always
 * spans exactly the lanes that terminate at the point — a plain stop is a
 * circle, an interchange stretches into a pill across its bundle.
 */
export function StationMarker({
  marker,
  focused,
  placement,
}: {
  marker: FrameMarker;
  focused: boolean;
  placement: PointLabelPlacement | undefined;
}) {
  const stroke = focused ? "var(--foreground)" : NOT_FOCUSED_STROKE;
  return (
    <MapMarker
      longitude={marker.center[0]}
      latitude={marker.center[1]}
      anchor="center"
    >
      <MarkerContent className="size-0 cursor-default">
        <div className="pointer-events-none absolute left-0 top-0 size-0">
          <div
            className="absolute left-0 top-0 -translate-x-1/2 -translate-y-1/2 bg-background shadow-sm"
            style={{
              width: marker.widthPx,
              height: marker.heightPx,
              borderRadius: marker.radiusPx,
              borderColor: stroke,
              borderStyle: "solid",
              borderWidth: 2,
            }}
          />
          <LabelSpan placement={placement} />
        </div>
      </MarkerContent>
    </MapMarker>
  );
}

export function PlaceMarker({
  marker,
  letter,
  placement,
}: {
  marker: FrameMarker;
  letter: string;
  placement: PointLabelPlacement | undefined;
}) {
  return (
    <MapMarker
      longitude={marker.center[0]}
      latitude={marker.center[1]}
      anchor="center"
    >
      <MarkerContent className="size-0 cursor-default">
        <div className="pointer-events-none absolute left-0 top-0 size-0">
          <div
            className="absolute left-0 top-0 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full font-bold shadow-sm"
            style={{
              width: marker.widthPx,
              height: marker.heightPx,
              background: "var(--foreground)",
              color: "var(--background)",
              borderColor: "var(--foreground)",
              borderStyle: "solid",
              borderWidth: 2,
              fontSize: marker.widthPx * 0.5,
            }}
          >
            {letter}
          </div>
          <LabelSpan placement={placement} />
        </div>
      </MarkerContent>
    </MapMarker>
  );
}

export function RouteBadge({ placement }: { placement: BadgePlacement }) {
  return (
    <MapMarker
      longitude={placement.position[0]}
      latitude={placement.position[1]}
      anchor="center"
    >
      <MarkerContent className="size-0 cursor-default">
        <span
          className="pointer-events-none absolute left-0 top-0 -translate-x-1/2 -translate-y-1/2 rounded px-1.5 py-0.5 font-bold leading-none text-white shadow-sm"
          style={{ backgroundColor: placement.color, fontSize: placement.fontSize }}
        >
          {placement.text}
        </span>
      </MarkerContent>
    </MapMarker>
  );
}
