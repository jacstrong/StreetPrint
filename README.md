# street-print

Turn any patch of the world into a 3D-printable model. Pick an area on a map,
see the solid in your browser, download a print-ready 3MF or STL.

Terrain works today. Buildings, water, roads and base labels are designed for
but not yet implemented.

## Quick start

```bash
pnpm install
pnpm dev        # http://localhost:5173
pnpm test       # geometry + data-cleaning tests
pnpm demo       # end-to-end against live data, writes to out/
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

**Web Mercator lies about distance.** A bbox that looks square on screen is not
square on the ground; the error is 1/cos(latitude), so ~48% at Seattle's
latitude. Ground extent is computed on the ellipsoid, and the model's aspect
ratio follows the ground, not the screen.

**Terrain tiles contain garbage.** One z15 tile over Seattle carries 54 samples
between -16 km and -23 km, and neighbouring tiles scatter -200 m to -1000 m
values into water that is really 3 m deep. A single one blows out the vertical
range and produces an unprintable spike. `packages/sources/src/clean.ts` repairs
them in three tiers, the important one being a local-continuity test: terrain is
continuous, so any sample sitting many gradient steps outside its own
neighbourhood is not terrain. That test adapts to scale by itself, working at
3 m/sample downtown and 60 m/sample on a mountain without tuning.

**Print scale governs what is possible.** At 150 mm covering 2 km the scale is
about 1:13,000, so 1 m of ground is 0.075 mm. A city block reads fine; a
suburban house is 0.6 mm wide, thinner than two perimeters on a 0.4 mm nozzle.
`analysePrint` computes the smallest resolvable real-world feature and warns
before you waste filament. Steer users toward dense urban cores and landscapes;
suburbs genuinely do not work at these scales.

## Data sources and licensing

Elevation is Mapzen/Tilezen Terrarium tiles on AWS Open Data: global, free,
no API key, CORS-enabled. That last property is why v1 needs no backend at all.

Buildings will come from OpenStreetMap via Overpass, which is ODbL. A printed
model or an exported mesh is a **Produced Work** under ODbL, not a derivative
database, so it can be sold; attribution is required and is embedded in the 3MF
metadata.

Google's Photorealistic 3D Tiles and Apple's map data are **not** usable here.
Google's terms forbid persisting the mesh or creating derivative products from
it, and Apple exposes no 3D geometry API. The plan is to match the *look* of a
map using openly licensed data, not to copy either product's geometry.

## Known limitations

- The dev basemap uses `tile.openstreetmap.org`, whose usage policy rules it out
  for production. Swap in a keyed provider (MapTiler, Stadia, Protomaps) before
  shipping; it is a one-line style change in `MapPicker.tsx`.
- STL carries no units and merges all parts into one triangle soup. 3MF is the
  better default and the path to multi-material output.
- Overlapping solids are left for the slicer to union. That is fine for FDM; a
  genuinely single manifold mesh will need `manifold-3d` (WASM, runs in the same
  worker).

## Roadmap

1. **Buildings** — Overpass fetch, height inference chain (`height` →
   `building:levels × 3.2 m` → footprint-area heuristic), earcut triangulation,
   extrude from below local terrain so they embed rather than float.
2. **Water** — recessed flat planes from OSM. Biggest visual upgrade per unit of
   effort for anywhere coastal.
3. **Base label** — engraved place name and coordinates on the rim. Cheap, and
   disproportionately important for gift and retail appeal.
4. **Roads** — engraved channels. Needs careful minimum-width handling.
5. **Multi-part tiling** — split oversized areas with alignment pins.
6. **Server rendering** — `buildModel` already runs in Node. Add an HTTP wrapper
   plus job queue when high-resolution paid renders are needed.
