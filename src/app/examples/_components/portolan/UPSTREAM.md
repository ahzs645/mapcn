# Provenance: what this is a port of, and how to bring changes forward

This renderer follows the pipeline in
[alexwohlbruck/portolan](https://github.com/alexwohlbruck/portolan) (MIT).

| | |
| --- | --- |
| ported from | `2ba8b357f1dc4347b1dc46307139089e98b0d73b` |
| upstream version at that commit | `0.3.2` |
| published client at that version | `@alexwohlbruck/portolan@0.3.2`, PLNB layout `1` |
| ported on | 2026-08-29 |

## What kind of port this is

**It follows the documented algorithm, not the Go source.** Upstream's
`docs/ALGORITHM.md`, `docs/CENTERLINE.md` and `docs/BUNDLING.md` specify each
stage, its rules and its constants, and those documents are what the TypeScript
implements. Nothing here is a transliteration of a Go function, and no file
here corresponds line-for-line to a file there.

That has a consequence worth stating plainly: **a change upstream does not
arrive here on its own, and nothing detects one automatically.** What the
tooling below can do is tell you *when* the parts we followed have moved, so
the drift is visible instead of silent.

## Stage map

| stage | here | followed from |
| --- | --- | --- |
| CHART — metric frame, indexes | `engine/geo.ts` | `docs/ALGORITHM.md` §1, `internal/geo` |
| SUPPORT — support-graph construction | `engine/support.ts` | `docs/CENTERLINE.md` (the decision to adopt Brosi & Bast), `docs/ALGORITHM.md` §2–3 |
| BERTH — route attribution | `engine/match.ts` | `docs/ALGORITHM.md` §4 |
| REFINE — median-strand pass | `engine/refine.ts` | `docs/CENTERLINE.md`, `internal/bundle` |
| ORDER — LOOM-lite slots | `engine/order.ts` | `docs/ALGORITHM.md` §5, `internal/stages/order.go` |
| FAIR — node fronts, ribbons, transitions | `engine/fair.ts` | `docs/ALGORITHM.md` §6, `internal/stages/fair.go` |
| EMIT — per-zoom drawable frame | `engine/network.ts` | `internal/pipeline` (`WriteSegmentsGeoJSON`) |

## Deliberate divergences

These are choices, not drift, and they should survive an upstream sync:

1. **Offsets are baked into the geometry, per zoom.** Upstream renders on a
   MapLibre *fork* whose `line-offset` varies along `line-progress`, which is
   what lets a transition ease from `off_from_px` to `off_to_px` inside the
   renderer. mapcn ships stock MapLibre, which has only a constant offset per
   feature, so `fair.ts` resolves the offsets into coordinates and the frame is
   rebuilt when the zoom changes.
2. **Continuous zoom scaling instead of four bands.** Because we rebuild per
   zoom anyway, upstream's `fairBands` table is interpolated rather than
   stepped (`zoomScale` in `fair.ts`). The schedule is theirs; only the
   quantisation is dropped.
3. **No OSM track input.** Upstream matches GTFS shapes onto OSM rail geometry
   (pfaedle, `internal/osm`). Here the shapes *are* the input, so the median
   refinement pulls each edge onto the median of its member shapes rather than
   onto a track bundle.
4. **Ordering uses seeded restarts.** Single-edge descent stalls wherever a fix
   needs two edges to move together; `order.ts` restarts from shuffled orders
   to escape those plateaus. Upstream documents the descent, not the restarts.

## Constants that came from upstream

Changing these is how a sync usually shows up, so they are collected rather
than scattered:

- `engine/support.ts` — `DEFAULT_SUPPORT`: sample 5 m, merge d̂ 17.5 m,
  line-creep α 45°, convergence 0.2 %, kiss rule 60 m, offset stability
  ±3.5 m over ±30 m.
- `engine/refine.ts` — `DEFAULT_REFINE`: probe ±25 m, damping 0.8, through
  members ≥ 80 %, σ ≈ 8 m.
- `engine/fair.ts` — `DEFAULT_FAIR`, named after upstream's dials:
  `fair_gap_px`, `fair_cut_base`, `fair_max_turn`, `MinShortCut`; and
  `zoomScale`, from `fairBands`.

Note that the pixel values differ from upstream's metres by design: upstream
denominates the node front and fillet in metres per band, and we denominate
them in pixels (`fair_cut_base` 60 m at z15 = 32 px, given MapLibre's
512·2^zoom world).

## Bringing a change forward

```bash
npm run portolan:upstream          # what has moved since the pin
npm run portolan:upstream -- --ci  # same, but exits non-zero if anything has
```

It reports commits since the pinned SHA on the documents and files this port
follows, and compares the pinned npm version and PLNB layout number against
what is published. Then:

1. Read the upstream commits it names.
2. Apply the change to the stage it belongs to, keeping the divergences above.
3. Re-run the dev page at `/dev/portolan-engine` — it prints match coverage,
   crossings after ORDER, mean deviation from the input shapes and the sharpest
   drawn turn, which is enough to see a regression.
4. Update the pin at the top of this file and in `scripts/portolan-upstream.ts`.

## The seam: portolan's own contract

The directory is split along upstream's `transit_line_segments` contract
(`contract.ts`), and that is the part which is *not* a port — it is the
interface, and both sides of it are upstream's.

```
engine/  ──┐
           ├──►  NetworkSegment[]  ──►  bake  ──►  network-layer.tsx
plnb.ts  ──┘     (portolan's contract)
```

A segment is **a centreline plus a lateral offset in pixels**; the geometry
carries no offset, so one build serves every screen scale. `bake` is the only
thing that resolves those offsets, and it is exactly the job upstream gives its
MapLibre fork (`line-offset` varying along `line-progress`). Everything
downstream of the contract works on either producer.

- `engine/` is the browser producer — the ported pipeline. It needs no binary
  and no build step, and it is what the bundled example uses.
- `plnb.ts` reads a **real portolan build**: `fromPortolanGeoJSON` for the
  GeoJSON emit, `fromPlnbFeatures` for the binary one via
  `@alexwohlbruck/portolan/plnb`. Neither adapter imports that package — the
  shapes are structural — so mapcn stays dependency-free, and the engine binary
  (which needs Node) stays a build step or a desktop host rather than something
  the browser runs.

```ts
import { decodePlnb } from "@alexwohlbruck/portolan/plnb";
import { fromPlnbFeatures } from "./plnb";
import { frameFromSegments } from "./engine/network";

const segments = fromPlnbFeatures(decodePlnb(bytes).features());
const frame = frameFromSegments(segments, map.getZoom());
```

Gate on the decoder's `SUPPORTED_PLNB`, not on the package version: upstream
keeps the layout number separate from the semver so a consumer can ask whether
it can still read the bytes. `npm run portolan:upstream` reports when the
published version moves so the layout number can be re-checked.

**What this buys.** An upstream change to bundling, ordering or fairing reaches
a real build without touching anything in this directory — read it through
`plnb.ts` and it renders. What still has to be carried by hand is the same
change inside `engine/`, for callers who cannot run the binary.

**What it does not cover.** Stations are not in the segment contract — upstream
emits them separately (`internal/pipeline/stations.go`) — so an imported build
draws ribbons and no station ticks until that contract is read too.

### Checking an adapter change

`toPortolanGeoJSON` writes our segments in upstream's GeoJSON form, so the round
trip is a free regression test, and it is upstream's own trick — a build's
output is a valid input:

```
buildSegments → toPortolanGeoJSON → fromPortolanGeoJSON → frameFromSegments
```

should reproduce `buildFrame`'s geometry exactly. It does today, to 0.0 m at
z11.5, z13 and z15.
