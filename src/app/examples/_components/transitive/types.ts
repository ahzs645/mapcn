export type LngLat = [number, number];

export type Stop = {
  stop_id: string;
  stop_name: string;
  stop_lat: number;
  stop_lon: number;
};

export type TransitRoute = {
  route_id: string;
  route_short_name: string;
  route_long_name: string;
  /** GTFS route_type — 1 rail, 3 bus. Buses share a rendered edge; rail does not. */
  route_type: number;
  route_color: string;
};

export type Pattern = {
  pattern_id: string;
  route_id: string;
  /**
   * Stops in travel order. `geometry` is the real-world alignment leading INTO
   * this stop from the previous one, so the first entry never carries geometry
   * (this mirrors transitive.js's `interStopGeometry`). No schematic
   * coordinates: the schematic is derived by the engine.
   */
  stops: Array<{ stop_id: string; geometry?: LngLat[] }>;
};

export type Place = {
  place_id: string;
  place_name: string;
  place_lat: number;
  place_lon: number;
};

export type SegmentEndpoint =
  | { type: "PLACE"; place_id: string }
  | { type: "STOP"; stop_id: string };

export type JourneySegment =
  | { type: "WALK"; from: SegmentEndpoint; to: SegmentEndpoint }
  | {
      type: "TRANSIT";
      pattern_id: string;
      from_stop_index: number;
      to_stop_index: number;
    };

export type Journey = {
  journey_id: string;
  journey_name: string;
  segments: JourneySegment[];
};

export type TransitiveData = {
  stops: Stop[];
  routes: TransitRoute[];
  patterns: Pattern[];
  places: Place[];
  journeys: Journey[];
};
