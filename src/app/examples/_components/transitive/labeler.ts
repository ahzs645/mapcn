/**
 * Label placement — port of transitive.js `lib/labeler/*`.
 *
 * Point labels are anchored to the *marker bounding box* the engine computed
 * (not to a guessed radius), tried in a list of compass orientations, and
 * dropped entirely if none is free — same contract as `Labeler.placePointLabels`.
 * Route badges are then placed at anchors fanning out from the middle of their
 * run, like `RenderedSegment.getLabelAnchors`.
 *
 * transitive indexes candidates in a d3 quadtree; at these element counts a
 * linear sweep over the occupied boxes is the same answer for less machinery.
 */

import { forward, type Vec } from "./engine/geom";
import type { Frame, FrameLabel, FrameMarker } from "./layout";
import { PLACE_FONT, ROUTE_BADGE_FONT, STOP_FONT } from "./styler";
import type { LngLat } from "./types";

export type Orientation = "E" | "W" | "NE" | "SE" | "NW" | "SW";

export type PointLabelPlacement = {
  id: string;
  text: string;
  fontSize: number;
  /** offset from the marker centre, in CSS pixels */
  offsetX: number;
  offsetY: number;
  orientation: Orientation;
};

export type BadgePlacement = {
  id: string;
  text: string;
  color: string;
  position: LngLat;
  fontSize: number;
  patternIds: string[];
  journeyIds: string[];
};

export type LabelLayout = {
  points: Map<string, PointLabelPlacement>;
  badges: BadgePlacement[];
};

type Box = { x: number; y: number; w: number; h: number };

const GAP = 5;
/** transitive's default is `[['E','W']]`; the diagonals are extra fallbacks. */
const ORIENTATIONS: Orientation[] = ["E", "W", "NE", "SE", "NW", "SW"];

function overlaps(a: Box, b: Box): boolean {
  return !(a.x + a.w < b.x || b.x + b.w < a.x || a.y + a.h < b.y || b.y + b.h < a.y);
}

function textSize(text: string, fontSize: number): { w: number; h: number } {
  return { w: Math.max(8, text.length * fontSize * 0.5), h: fontSize + 2 };
}

/**
 * Label box for one orientation, plus the offset from the marker centre used to
 * position the DOM span (which is centred on that offset).
 */
function orient(
  marker: { cx: number; cy: number; w: number; h: number },
  size: { w: number; h: number },
  orientation: Orientation,
): { box: Box; offsetX: number; offsetY: number } {
  const hw = marker.w / 2 + GAP;
  const hh = marker.h / 2 + GAP;
  let ox: number;
  let oy: number;
  switch (orientation) {
    case "E":
      ox = hw + size.w / 2;
      oy = 0;
      break;
    case "W":
      ox = -(hw + size.w / 2);
      oy = 0;
      break;
    case "NE":
      ox = hw + size.w / 2;
      oy = -(hh + size.h / 2);
      break;
    case "SE":
      ox = hw + size.w / 2;
      oy = hh + size.h / 2;
      break;
    case "NW":
      ox = -(hw + size.w / 2);
      oy = -(hh + size.h / 2);
      break;
    case "SW":
      ox = -(hw + size.w / 2);
      oy = hh + size.h / 2;
      break;
  }
  return {
    box: {
      x: marker.cx + ox - size.w / 2,
      y: marker.cy + oy - size.h / 2,
      w: size.w,
      h: size.h,
    },
    offsetX: ox,
    offsetY: oy,
  };
}

export function layoutLabels(
  frame: Frame,
  isFocused: (journeyIds: string[]) => boolean,
): LabelLayout {
  const mpp = frame.metresPerPx;
  const origin: Vec =
    frame.markers.length > 0 ? forward(frame.markers[0].center) : { x: 0, y: 0 };
  const project = (ll: LngLat) => {
    const m = forward(ll);
    return { x: (m.x - origin.x) / mpp, y: -(m.y - origin.y) / mpp };
  };

  const occupied: Box[] = [];
  const markerBoxes = new Map<string, { cx: number; cy: number; w: number; h: number }>();

  for (const marker of frame.markers) {
    const p = project(marker.center);
    const box = { cx: p.x, cy: p.y, w: marker.widthPx, h: marker.heightPx };
    markerBoxes.set(marker.id, box);
    occupied.push({
      x: box.cx - box.w / 2,
      y: box.cy - box.h / 2,
      w: box.w,
      h: box.h,
    });
  }

  // lines themselves are obstacles for the badges, approximated by their stroke
  for (const edge of frame.edges) {
    if (edge.type !== "TRANSIT") continue;
    for (let i = 1; i < edge.coords.length; i++) {
      const a = project(edge.coords[i - 1]);
      const b = project(edge.coords[i]);
      occupied.push({
        x: Math.min(a.x, b.x) - edge.widthPx / 2,
        y: Math.min(a.y, b.y) - edge.widthPx / 2,
        w: Math.abs(a.x - b.x) + edge.widthPx,
        h: Math.abs(a.y - b.y) + edge.widthPx,
      });
    }
  }

  // badges first — they sit on the line and cannot move far
  const badges: BadgePlacement[] = [];
  const badgeFont = ROUTE_BADGE_FONT(frame.scale);
  for (const label of frame.labels as FrameLabel[]) {
    if (!isFocused(label.journeyIds)) continue;
    const size = textSize(label.text, badgeFont);
    const box = { w: size.w + 10, h: size.h + 6 };
    let placed: LngLat | null = null;
    for (const anchor of label.anchors) {
      const p = project(anchor);
      const candidate: Box = {
        x: p.x - box.w / 2,
        y: p.y - box.h / 2,
        w: box.w,
        h: box.h,
      };
      // a badge is allowed to sit on its own line, so only test other badges
      // and markers, which were pushed before the line boxes
      if (badges.length === 0 && occupied.length === 0) {
        placed = anchor;
        break;
      }
      const conflicts = occupied
        .slice(0, frame.markers.length)
        .some((o) => overlaps(candidate, o));
      if (!conflicts) {
        occupied.push(candidate);
        placed = anchor;
        break;
      }
    }
    if (!placed && label.anchors.length > 0) placed = label.anchors[0];
    if (!placed) continue;
    badges.push({
      id: label.id,
      text: label.text,
      color: label.color,
      position: placed,
      fontSize: badgeFont,
      patternIds: label.patternIds,
      journeyIds: label.journeyIds,
    });
  }

  // point labels: places first (transitive sorts from/to points to the front)
  const ordered = [...frame.markers].sort((a, b) => {
    const rank = (m: FrameMarker) => (m.kind === "place" ? 0 : m.isTransfer ? 1 : 2);
    return rank(a) - rank(b);
  });

  const points = new Map<string, PointLabelPlacement>();
  for (const marker of ordered) {
    if (!isFocused(marker.journeyIds)) continue;
    const box = markerBoxes.get(marker.id);
    if (!box || !marker.name) continue;
    const fontSize = marker.kind === "place" ? PLACE_FONT(frame.scale) : STOP_FONT(frame.scale);
    const size = textSize(marker.name, fontSize);

    for (const orientation of ORIENTATIONS) {
      const candidate = orient(box, size, orientation);
      if (occupied.some((o) => overlaps(candidate.box, o))) continue;
      occupied.push(candidate.box);
      points.set(marker.id, {
        id: marker.id,
        text: marker.name,
        fontSize,
        offsetX: candidate.offsetX,
        offsetY: candidate.offsetY,
        orientation,
      });
      break;
    }
  }

  return { points, badges };
}
