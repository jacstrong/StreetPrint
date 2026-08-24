# street-print

Turn any patch of the world into a 3D-printable model. Pick an area on a map,
see the solid in your browser, download a print-ready 3MF or STL.

Terrain, water, roads, railways, airports, parks, contours and buildings all work
today, with pitched roofs, a raised nameplate, optional Overture footprints,
optional multi-material output, and tiling for models larger than one bed.

**See [DESIGN.md](DESIGN.md) for the architecture, the decisions behind it, and
the traps worth knowing about before changing anything.**

## Quick start

```bash
pnpm install
pnpm dev        # http://localhost:5173
pnpm test       # geometry + data-cleaning tests
pnpm demo       # terrain end-to-end against live data, writes to out/
pnpm buildings  # city models end-to-end, writes to out/
pnpm price      # OSM vs Overture coverage, side by side
pnpm multicolor # single vs multi-material output, side by side
pnpm tiles      # split an oversized model into interlocking pieces
pnpm everything # every layer at once, on Price, Utah
pnpm font       # render the stroke font as ASCII, to check the glyph data
```

## How it is put together

The whole system is organised around one idea: a **`ModelSpec`** is a small
serialisable object, and everything else is a pure function of it.

```
ModelSpec ──> buildModel() ──> parts[] ──> exportModel() ──> 3MF / STL
                   ▲
     the same code path runs in a browser worker (preview)
     and in Node (server-side render, order fulfilment, batch)
```

That is what makes the commercial roadmap cheap. A spec round-trips through the
URL hash, so every model is already a permalink. Posting that same spec to a
render server later needs no new geometry code.

| Package | Responsibility |
|---|---|
| `packages/spec` | `ModelSpec`, defaults, URL round-tripping. No logic. |
| `packages/core` | Pure geometry and maths. No DOM, no Node APIs, no network. |
| `packages/sources` | Data adapters behind `ElevationSource` / `BuildingSource`. |
| `packages/pipeline` | Wires spec + sources + core. The only entry point callers need. |
| `apps/web` | Vite + React UI. Runs the pipeline in a web worker. |

### Two pieces worth knowing about

**`ModelFrame`** (`packages/core/src/frame.ts`) is the single geography-to-millimetres
mapping. Terrain constructs it; every future layer consumes the same instance.
One place decides where things go, so layers cannot drift out of register.

**`validateMesh`** (`packages/core/src/validate.ts`) checks watertightness,
manifoldness, winding consistency and normal orientation. Slicers paper over
these problems *silently*, producing something subtly wrong rather than failing,
so the check runs on every build and its verdict is shown in the UI.

## Things that turned out to matter

Short version — the long version, with the reasoning, is in [DESIGN.md](DESIGN.md):

- **Web Mercator lies about distance.** Ground extent is computed on the
  ellipsoid; the model's aspect follows the ground, not the screen.
- **Terrain tiles contain garbage.** One bad sample blows out the whole vertical
  range. `sources/src/clean.ts` repairs them using local continuity.
- **Print scale governs what is possible.** At 150 mm over 2 km a suburban house
  is 0.6 mm wide — thinner than two perimeters. The app warns before you waste
  filament.
- **OSM runs out outside cities.** Price, Utah has 361 buildings in OSM and 2,686
  in Overture, which folds in Microsoft's ML footprints. Switch source in the UI;
  the extractor needs the dev server, and falls back to OSM without one.
- **Most buildings have no height, and none have a roof shape.** Only ~14% carry
  an explicit `height` even downtown, and Price had no `roof:shape` at all, so
  both are inferred from type and footprint size.
- **Map layers are carved into the heightfield**, not added as solids, so the
  model stays one watertight mesh with no CSG. Turn on multi-material and each
  recess also gets a matching coloured solid to fill it.
- **Most map features are centrelines, not areas.** Price's railway, canals and
  streams are all lines, so they are buffered to a width before rasterising.
- **Tiles share one scale and one elevation datum.** Split the geography, not a
  finished mesh, or the pieces will not meet at the seams.
- **Contour width is constant in plan, not in elevation**, or lines come out
  hair-thin on cliffs and swallow gentle slopes whole.
- **Bridges are causeways.** A real deck with a gap under it would be a
  sub-millimetre span and would snap.
- **Overpass is free infrastructure.** One combined request per rebuild, snapped
  to a grid, cached persistently, throttled, and cut off by a breaker after
  repeated failures. See [DESIGN.md](DESIGN.md#5-staying-welcome-on-overpass).
- **Google and Apple map data cannot be used.** OSM is ODbL, and a print is a
  Produced Work under it — sellable, with attribution.

## Known limitations

- The dev basemap uses `tile.openstreetmap.org`, whose usage policy rules it out
  for production. Swap in a keyed provider before shipping.
- Overpass is a free public service: it rate-limits, and mirrors go down. A
  feature fetch failure degrades to terrain-only rather than losing the model.
  A production deployment should run its own instance rather than relying on it.
- STL carries no units and merges all parts into one triangle soup. 3MF is the
  better default and the path to multi-material output.
- Overlapping solids are left for the slicer to union. Fine for FDM.

## Roadmap

Water → base labels → roads → multi-part tiling → Overture buildings → server
rendering. Detail and reasoning in [DESIGN.md](DESIGN.md#9-roadmap).
