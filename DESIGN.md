# street-print — design notes

The durable record of *why* this project is shaped the way it is. README covers
how to run it; this covers the decisions, the constraints, and the things that
cost real time to discover.

---

## 1. What it is, and what it is for

Pick an area on a map, get a 3D-printable model of that place: terrain plus
buildings as they actually exist.

The stated intent is that this could eventually be **sold** — people buying a
model or a print of somewhere they care about. Nothing is monetised yet, but
that intent is why the code is a monorepo with a serialisable job description
rather than one script: the same code must serve a free browser preview today
and a paid server-side render later without a rewrite.

---

## 2. Licensing — read this before changing data sources

**Google and Apple map data cannot be used.** Google's Photorealistic 3D Tiles
terms forbid persisting the mesh or creating derivative products from it, and
Apple exposes no 3D geometry API at all. Scraping either is a non-starter for
anything sold, and it is not a grey area.

**OpenStreetMap is the answer, and it is a good one.** OSM data is ODbL. Under
ODbL a printed object or an exported mesh is a **Produced Work**, not a
derivative database — so it can be sold. Share-alike applies to derivative
*databases*, not produced works. Attribution is required, and is embedded in the
3MF metadata by `exportModel`.

So the goal is to match the *look* of a map using openly licensed data, never to
copy either product's geometry.

| Layer | Source | Licence | Notes |
|---|---|---|---|
| Elevation | Mapzen/Tilezen Terrarium tiles on AWS Open Data | Public domain / permissive per source | Global, no API key, **CORS-enabled** |
| Buildings | OpenStreetMap via Overpass | ODbL | Excellent in cities, patchy in rural areas |

The CORS property of the elevation tiles is load-bearing: it is the single reason
v1 needs no backend at all.

**The dev basemap is a known blocker for launch.** `tile.openstreetmap.org` is
used in `MapPicker.tsx`, and its usage policy rules it out for a product. Swap in
a keyed provider (MapTiler, Stadia, Protomaps) before shipping — it is a one-line
style change, but it must happen.

---

## 3. Architecture

The load-bearing idea: **a `ModelSpec` is a small serialisable object, and
everything else is a pure function of it.**

```
ModelSpec ──> buildModel() ──> parts[] ──> exportModel() ──> 3MF / STL
                   ▲
     the same code path runs in a browser worker (preview)
     and in Node (server render, order fulfilment, batch)
```

`buildModel` runs unchanged in Node today — `scripts/demo.ts` and
`scripts/buildings.ts` call it directly. The spec round-trips through the URL
hash, so every model is already a permalink. A future paid high-resolution
render is an HTTP wrapper plus a job queue, not new geometry code.

### Packages and dependency direction

```
spec  ←  core  ←  sources  ←  pipeline  ←  web
```

| Package | Responsibility | May not contain |
|---|---|---|
| `spec` | `ModelSpec`, defaults, URL round-tripping | any logic |
| `core` | Pure geometry and maths | DOM, Node APIs, network |
| `sources` | Data adapters behind `ElevationSource` / `BuildingSource` | geometry |
| `pipeline` | Wires spec + sources + core; the only entry point callers need | UI concerns |
| `web` | Vite + React UI, runs the pipeline in a worker | anything reusable |

Resist collapsing these for convenience. The whole commercial roadmap depends on
`core`, `sources` and `pipeline` running outside a browser.

### Two types worth understanding

**`ModelFrame`** (`core/src/frame.ts`) is the single geography→millimetre
mapping. Terrain constructs it; buildings consume the same instance, and water,
roads and labels will too. One place decides where things go, so layers cannot
drift out of register. `lonLatToMm` / `mmToLonLat` are inverses and are tested
as such.

**`validateMesh`** (`core/src/validate.ts`) checks watertightness, manifoldness,
winding consistency and normal orientation on every build. Slicers paper over
these problems *silently* — you get something subtly wrong rather than a
failure — so this check is the product's core guarantee, and its verdict is shown
in the UI. It has negative tests (deleted triangle, flipped winding, inverted
normals, tripled face) precisely so a validator that always says "fine" cannot
pass.

---

## 4. Geometry

### Terrain

Heightfield → closed solid, **watertight by construction rather than by repair**:
a full W×H top grid, a skirt hung from the top's own perimeter vertices, and a
base fan beneath them. Every wall vertex is shared with the surface or the base,
so no seam can open.

### Buildings

Footprint → extruded solid, one per piece: top cap (earcut), bottom cap
(reversed), and one wall strip per ring. Outer rings are wound counter-clockwise
and holes clockwise so the solid interior is always on the left, which lets a
single wall formula serve both.

Buildings are **sunk into the terrain, not boolean-subtracted from it**: bottom
goes below the lowest ground under the footprint, top clears the highest. Slicers
union overlapping solids anyway, so this produces a correct print with no CSG,
and keeps buildings as a separate 3MF object — which is the path to
multi-material output.

Heights come from a fallback chain, and every building records which rung it
landed on so the UI can be honest:

1. `height` tag — parsed for `m`, `ft` and `'` units
2. `building:levels` × a per-type storey height (+ `roof:levels` × 0.6)
3. a per-type default storey count — marked `inferred`

Measured coverage in a dense downtown: **~14% tagged height, ~70% levels, ~27%
nothing at all.** Suburbs are far worse. Height inference is not a nicety.

---

## 5. Staying welcome on Overpass

Overpass is free infrastructure on donated hardware. During development a few
hundred test requests earned a connection-level ban that outlasted several
minutes of backoff -- a fair response. Everything below exists so that cannot
happen again, and so the app stays usable when it does.

**One request per rebuild, not three.** Buildings, water and roads come from a
single combined query (`OverpassSource.fetchFeatures`). Splitting them into a
source per layer tripled the request rate for no benefit.

**Requests snap to a grid.** `snapBBox` rounds the bbox out to a fixed global
lattice, so nudging the map reuses one fetch instead of issuing a new one per
pixel. The lattice is global rather than derived from the request, so changing
the area size does not shift every boundary and invalidate the cache. Step size
is the largest ladder value at or under a quarter of the span, which bounds the
overshoot at 1.5x per axis and typically lands near 1.2x.

> The ladder must reach well below the smallest area anyone would print. An
> earlier version bottomed out at 0.0025 deg and inflated a 200 m request by
> **2.5x** -- fetching far more than the snapping saved.

**Results persist.** IndexedDB in the browser, disk in Node, two-week TTL. OSM
changes over days, so a reload or a restart costs nothing.

**Concurrent callers share one round trip**, and outbound calls are serialised
with a one-second floor between them.

**A breaker opens after two consecutive failures** and refuses to call out at all
for two minutes, with an error that explains itself. Hammering a service that is
already struggling is exactly how the ban happened.

**Client and server timeouts agree.** The query declares `[timeout:55]` and the
client waits 65s. They must stay in step -- see the gotcha below.

**Development uses the disk cache.** `scripts/buildings.ts` writes to
`out/.cache/osm`, so iterating on geometry never touches the network. Delete
that directory to force a refresh.

None of this makes the public instances a sound basis for a product. A real
deployment should run its own Overpass, or preprocess Overture into its own
tiles. These mechanisms make development sustainable and the app degrade
gracefully; they are not a licence to build a business on someone's donation.

---

## 6. Water and roads

Both are **surface treatments carved into the elevation grid**, not separate
solids. That is what makes them cheap and safe: the terrain builder still emits
one watertight mesh, there is no CSG anywhere, and the shoreline and kerb edges
come out of the same triangulation as the hillsides. It also means the layers
compose -- roads stop at the water's edge because the water mask says so, not
because two meshes were intersected.

**Finding the sea is not an OSM problem.** Coastlines in OSM are *linear* ways,
not polygons; the ocean is simply everything outside them, and assembling that
locally is a real piece of work. The elevation raster already knows where the sea
is, so `seaFromElevation` treats everything at or below zero as water. Inland
lakes and rivers still come from OSM polygons, each flattened to its own level
(a low percentile of the ground it covers, so the surface sits at the bank rather
than partway up it).

This also supersedes the water-depth clamp: with the water layer on, every
sub-zero cell becomes a flat sea surface, so coarse bathymetry can no longer
distort the model.

**Ripples follow the shore.** A chamfer distance transform inward from the bank
drives a sinusoid, so the bands are concentric with the coastline the way water
is drawn on a printed map, rather than being a flat diagonal hatch. Amplitude is
clamped to 80% of the water drop, or ripples crest above the shoreline and water
spills onto the land.

**Roads are grooves cut by a distance field**, so the walls taper instead of
stair-stepping across the raster. Widths come from `width`, then `lanes` x 3.2 m,
then a per-class default. Service roads, footpaths and cycleways are excluded at
the query -- they are never resolvable at these scales and they dominate the
response size in a city.

> Venice is the instructive case: 4,103 roads fetched, 6 of them drawn. Its
> streets are `pedestrian`, which is rank 6, above the default cut-off of 5. The
> road-detail control exists for exactly this.

---

## 6a. Buildings: coverage and realism

### OpenStreetMap runs out outside cities

Over Price, Utah -- a town of about 8,300 -- OSM has **361** buildings, none of
them with a height. Overture has **2,686**, of which 2,548 come from Microsoft's
machine-learned footprints, and 1,682 carry a measured height. Small towns are
not badly mapped in Overture; they are simply absent from OSM.

`sources.buildings` chooses between them. Water and roads always come from OSM
regardless -- Overture's other themes are not wired up.

**Overture cannot be queried from a browser.** It is Parquet on S3, read with
DuckDB, and a query takes ~30s because DuckDB has to scan footer metadata across
the whole release before it can prune by bbox. So:

- `packages/sources/src/overture-node.ts` does the extraction. Node only; import
  it by path, never through the package index, or `node:fs` and DuckDB end up in
  the browser bundle.
- Results snap to a coarse **0.1 degree** grid and are cached to disk. Query cost
  is dominated by metadata scanning rather than area, so a wide box costs the
  same as a narrow one and serves far more of the map. One slow query covers a
  whole town and every session after it.
- `apps/web/overture-plugin.ts` serves `/api/overture` from the Vite dev server,
  using `ssrLoadModule` so the TypeScript extractor runs without a second
  process. The response is trimmed to the requested bbox; a cache hit answers in
  under 50 ms.

> This is a development affordance, **not a deployment story**. A production
> build has no such endpoint: the client gets a 404 and falls back to OSM with an
> informational note. Shipping Overture means a real service running the same
> extractor, or preprocessing Overture into tiles served statically.

Overture heights come from stereo imagery rather than survey and read low -- a
median of 3.9 m across Price, where a single-storey house measures nearer 5 m to
the ridge. Still far better than guessing from the building type, which is the
only alternative when OSM has nothing.

### Roofs are what make a small town read as one

A 4 m flat pad is not a house at any scale; a 4 m wall with a pitched roof is.
Roofs matter most exactly where OSM is thinnest.

Roofs are emitted as **separate closed solids** over each footprint's
minimum-area oriented bounding box, found by rotating calipers. Why not shape the
building's top cap: a roof is a height function over the footprint, and giving
that footprint's earcut triangulation a ridge would need constrained edges,
which earcut does not support. A small prism over the bounding box sidesteps it
-- trivially watertight, and the slicer unions it with the walls exactly as it
already unions buildings with terrain. The box overhangs an irregular footprint
slightly, which reads as eaves.

The stated height is treated as the **total silhouette**, with the roof carved
out of it rather than stacked on top. OSM's `height` means the full height
including the roof, so stacking would inflate every building beyond what the
data claims. A roof may take at most 45% of the height, so walls never vanish.

Almost nothing is tagged: neither OSM nor Overture had a single `roof:shape`
across the whole of Price. So shape is inferred, with footprint area carrying
most of the signal -- small means house means pitched, large means flat.

---

## 6b. Railways, canals and airports

Most of what a map shows is mapped as a **centreline, not an area**. Over Price
that is 13 `railway=rail` ways, 24 `waterway=canal` lines and 15 streams -- every
one of them invisible until the pipeline learned to buffer lines into widths.
The railway corridor showing up as a blank strip that the roads avoided was the
symptom of exactly that.

| Feature | Source | Treatment |
|---|---|---|
| Railways | `railway=rail` and friends | Groove, cut deeper than roads so the two read apart |
| Canals, streams, ditches | `waterway=*` centrelines | Recessed channel classed as water |
| Runways, taxiways | `aeroway=*` centrelines | Shallow paved recess |
| Aprons | `aeroway=apron` polygons | Shallow paved recess |

Two distinctions matter:

**A closed way is an area, an open one is a line.** A wide river drawn as a bank
polygon and a canal drawn as a centreline both carry `waterway` tags; only the
geometry tells them apart.

**Linear water follows the ground; area water flattens.** A lake has a level. A
canal running down a valley does not, and flattening one would be plainly wrong,
so centreline water is recessed relative to the local terrain rather than
levelled.

Widths come from `width` where tagged, then from a count (`lanes` for roads,
`tracks` for railways), then from a per-class default. A rail corridor default is
6 m rather than the 1.435 m gauge, because what shows at print scale is ballast
and clearance, not the rails.

Layers are carved in order -- paved, then rail, then roads -- so a level crossing
lands on the road rather than the track, and each cuts from the same reference
surface so a crossing is not twice as deep as either feature.

---

## 6c. Multi-material output

Turning on `print.multiMaterial` adds a solid filling each recess, so terrain,
water, roads and rail can each take their own filament. **The impressions stay
either way**: it adds parts, it does not change the single-material geometry. One
carve serves both.

Each inlay is a heightfield patch over the cells of one class -- top at the
reference surface (the water level, or the pre-groove ground), bottom at the
carved one, walls around the region boundary. Because the top sits at the
pre-recess surface, the inlay finishes flush with the surrounding land rather
than proud or sunken, with no seam to tune.

A box per cell would be far simpler and would duplicate an internal face on every
shared wall. The 3MF also carries a `basematerials` group with a display colour
per part, so a slicer opens the file with the objects already distinguishable
rather than as a stack of identical grey solids.

---

## 6d. Splitting a model across beds

`planTiles` divides the geography, not a finished mesh. Each tile is a full
pipeline run over its own slice, which keeps the seams exact -- a shared edge is
the same line of longitude for both neighbours, to the last bit.

Two things must be shared or the pieces will not assemble:

- **Scale.** Left alone each tile would scale to its own longest side, so a
  narrow edge tile would come out larger than a square middle one.
- **Elevation datum.** Each tile would otherwise zero its own lowest point, and
  neighbouring surfaces would sit at different heights.

Both are forced through `FrameDatum`, taken from one coarse pass over the whole
area before any tile is built. That pass is nearly free because it warms the same
caches the tiles then hit -- six Rainier tiles take about six seconds in total.

Registration is a slab underneath each tile: an extruded polygon from
`-thickness` to 0, with tabs along the edges facing a neighbour and matching
notches opposite. Tabs go east and south, notches west and north, so any two
neighbours present a tab to a notch and the pieces only fit one way. Because the
slab sits below the model and overlaps it in plan, it merges into the same
printed object with no boolean work -- the same trick roofs use.

Notches are cut wider and deeper than the tabs by a clearance, or a tab is
exactly the size of its hole and will not go in.

Output is one zip of per-tile 3MFs plus a README with the grid layout, since a
pile of identical-looking pieces is useless without knowing which is which.

---

## 6e. When a build happens

Panning used to start a build the moment the map settled, which is wrong
whenever the settling was a pause for thought rather than an arrival. Framing is
now committed explicitly with a Render button; everything else still applies
live, because those rebuilds come off the cache and cost almost nothing.

"Changed" is measured against the area's own size, not exactly. MapLibre round
trips its centre through Mercator and hands back a value drifting by a fraction
of a metre, which would light the button up every time anything moved the map.
The threshold is a fifth of a percent of the area -- about 10 m across a 5 km
model, well under one printed millimetre.

Progress is weighted across stages rather than reported per stage, so the bar
moves steadily instead of jumping. Stages that will not run are dropped from the
weighting: on a warm cache the bar does not sit at 30% before it starts.

---

## 6f. Contours, green space and bridges

**Contour width is held constant in plan, not in elevation.** A fixed elevation
band comes out hair-thin on a cliff and swallows whole hillsides where the ground
is nearly flat. Dividing the elevation difference by the local gradient converts
it into a horizontal distance, so every line prints the same width whatever the
slope. Flat ground has no gradient and so gets no contours, which is correct.

**Bridges are causeways.** A real deck with a gap beneath it would be a
sub-millimetre span at these scales and would snap off, so a crossing rides just
above the water it spans and the water surface carries on beneath. That is the
honest representation at 1:15,000, and `bridgeClearanceMm: 0` restores the old
behaviour of stopping at the bank.

**Green space** is another area class, nearly free once the rasteriser existed.
It fills the last large blank areas on a city model.

---

## 6g. The nameplate

Text has to become geometry, and there are two ways in. Real glyph outlines mean
bundling a TTF plus a parser to flatten its beziers, and the result still has to
be stroked or filled. A **single-stroke font** is the shape an engraver would
cut, it suits a raised nameplate, and it carries no licensing question. Glyphs
live on a 3 x 6 lattice in `strokefont.ts`, which stays readable and checkable --
`pnpm font` renders the whole set as ASCII, which is how the data was verified
rather than trusted.

**Lettering is raised, not engraved.** Engraving into a flat face needs a boolean
subtraction that nothing else here requires. Raising it is just more prisms,
printed without support because every face is vertical or flat, and it survives
scaling down far better: a 0.4 mm groove disappears where a 0.4 mm ridge does
not.

Each stroke segment is its own closed box, extended half a stroke at each end so
consecutive segments overlap at the joints. The slicer unions the overlaps for
free, so no polygon union is needed and the mesh stays manifold because every box
is independently closed. A long title is scaled down to fit rather than
overflowing the plate.

---

## 6h. Building parts

OSM models a tower with setbacks as a plain outline tagged with the full height,
plus `building:part` polygons carrying the real massing. Drawn together the
outline wins, because it is the tallest thing there, and the Empire State
Building prints as a box.

Parts are matched to their parent by **containment**, not by relation membership:
`type=building` relations exist but are far from universal, while a part is
always drawn inside the outline it refines. Where two outlines contain a part,
the smaller one wins.

The outline is only dropped when its parts actually cover at least half of it. A
single small part -- an entrance canopy on a large building -- would otherwise
delete the building and leave a hole in the street.

---

## 6i. What the print will actually cost

The fill fraction is derived from the model's own surface area rather than
assumed. A terrain model is nearly all shell -- a crinkled surface over a thin
base -- so a flat "about a third of solid" guess is wrong in both directions
depending on how rugged the ground is. Shell volume is surface area times wall
thickness, and only what is left over gets infill.

Time is extruded volume over volumetric flow, plus a fixed cost per layer, with a
flow efficiency well under 1 because terrain is one long sparse contour after
another. It will not match a slicer exactly; it is there to tell you whether this
is a three-hour print or a three-day one before you commit.

---

## 7. Things that cost real time

Each of these is a trap that looks like it works until it doesn't.

### Web Mercator lies about distance
A bbox that looks square on screen is not square on the ground; the error is
1/cos(latitude) — about 48% at Seattle. Ground extent is computed on the
ellipsoid and the model's aspect follows the ground, not the screen. Also: the
elevation grid's rows are spaced evenly in **Mercator Y**, not in latitude, so
`sampleGridElevation` inverts through the projection rather than interpolating
latitude directly.

### Terrain tiles contain garbage
One z15 tile over Seattle carries 54 samples between −16 km and −23 km in a wedge
at its corner, and neighbouring tiles scatter −200 m to −1000 m values into water
that is really 3 m deep. **One bad sample blows out the model's whole vertical
range** — the first end-to-end run produced a "3.6 metre tall" Seattle.

`sources/src/clean.ts` repairs this in three tiers. The one that matters is the
third: **terrain is continuous**, so any sample sitting many local gradient steps
outside its own neighbourhood is not terrain. That test adapts to scale by
itself, working at 3 m/sample downtown and 60 m/sample on a mountain with no
tuning. Percentile thresholds were tried first and are the wrong tool — the real
data and the garbage overlap in range, they differ in *local coherence*.

### Do not fan a rectangle's base from a corner
Every triangle along the two edges adjacent to that corner is collinear, so you
get zero-area faces. Fan from a centre vertex instead.

### Sutherland–Hodgman cannot clip a concave polygon correctly
It cannot represent a result with multiple disjoint pieces, so it bridges them
with a zero-width sliver along the clip boundary. earcut then collapses that
sliver and the walls have nothing to meet — 4 of 546 Seattle buildings came out
leaking, all of them at the model edge. Replaced with `polygon-clipping`
(Martinez), which returns the pieces properly with holes intact; each piece
becomes its own solid. **Do not reintroduce SH for the boundary trim.**

### `2 × area / perimeter` is not the width of a polygon
It is right for long thin shapes and wrong by 2× for compact ones — it reports
w/2 for a square of side w. That flagged half of lower Manhattan as unprintable
and thickened buildings that were already fine. Replaced with rotating calipers
over the convex hull (`minimumWidth`), which is exact for convex footprints.
Seattle's widened count went 92 → 39, Manhattan's 475 → 216.

### `validateMesh` was the per-rebuild bottleneck
The obvious `Map` keyed on `a * 2**32 + b` costs ~850 ms on an 800k-triangle mesh
because every key is a boxed double. Rewritten as an open-addressed hash table on
typed arrays that derives edge endpoints from the index buffer instead of storing
them: **857 ms → 225 ms**, and no allocation per edge.

### MapLibre consumes the style object you hand it
Passing the same style constant to a second `Map` leaves it with no layers and no
tiles — and React StrictMode guarantees a second construction in development.
Build the style fresh per instance (`makeStyle()`).

### A hidden tab throttles requestAnimationFrame to zero
MapLibre only paints via rAF, so in an automated/background browser the map stays
black however healthy it is — tiles download fine, style loads, transform is
correct, nothing renders. This is **not** an app bug; verify with
`document.visibilityState` before chasing it. `map.triggerRepaint()` forces a
frame for screenshots.

### Overpass is a free service and behaves like one
- **A User-Agent containing a URL gets HTTP 406** from `overpass-api.de` (a
  mod_security rule). `street-print/0.1` works; `street-print/0.1 (+https://...)`
  does not. Browsers ignore attempts to set this header, so it only affects Node.
- Mirror availability genuinely fluctuates — during development kumi returned 500
  for every request while the main instance was healthy, and at other times the
  main instance reports "too busy" while mirrors answer. The client walks the
  whole list and then retries the list.
- Rate limiting is real and easy to trigger. **A layer failing must not cost the
  user their terrain**: `buildModel` catches building-fetch failures, degrades to
  terrain-only, and surfaces an error-level warning.
- **Do not hammer it during development.** Repeated test runs earned a
  connection-level block from `overpass-api.de` (DNS resolves, TCP refuses)
  that outlasted several minutes of backoff. Cache responses to disk while
  iterating on geometry rather than re-fetching, and put real pauses between
  runs. Errors report every endpoint's status separately so an outage is not
  mistaken for a rate limit.

### A groove narrower than one raster cell cannot be cut
No cell centre ever falls close enough to the centreline, so the road comes out
as a shallow smudge -- measured at 0.34 mm where 0.5 mm was asked for -- and will
not survive the nozzle. Road half-width is floored at one cell so every road has
a properly cut core whatever the resolution, and `effectiveMinRoadMm` reports
what was actually achievable so the UI can say when the grid is too coarse.

### Client and server timeouts must agree
An early version told Overpass `[timeout:60]` while aborting at 25 s. Heavy
queries were cancelled just as the server finished the expensive part, then
retried -- making it do the same work again, against every mirror in turn. Venice
took 45 s to fail this way; with the timeouts aligned it succeeds in 8 s.

Relatedly, **504 is not a retryable error**. It means the server itself gave up
part way through, so the query was too expensive for it; re-running exactly that
query elsewhere just makes more machines fail the same way. One Manhattan fetch
burned 140 s discovering this. It now fails fast with a message that says whether
to shrink the area or simply wait.

### `.finally()` re-throws, and an unhandled rejection is not harmless
Cache bookkeeping was attached with `pending.finally(() => map.delete(key))`.
`finally` passes the original failure through, and with nothing attached that
became an unhandled rejection on *every failed fetch* -- console noise in the
browser and a hard crash in Node, entirely separate from the caller's own error
handling. The tests caught it; nothing else would have.

### Never fan a cap you did not prove convex
The tile joiner outline is a rectangle with tabs, which is emphatically not
convex, and fanning it from a corner both covered the wrong area and emitted
zero-area faces along every edge collinear with the origin. This is the third
time a fan has been the wrong tool -- the terrain base and the building caps
before it. Reach for earcut, and check `deviation` afterwards.

### Region solids pinch at diagonal corners
Where two patches of one class touch at only a corner, the quads around that
node form a checkerboard. Sharing a single vertex there puts **four** wall
triangles on one vertical edge: watertight, but non-manifold, and the sort of
thing that leaves a slicer guessing. The node has to be split into one vertex per
diagonal branch. Real data is full of these -- 272 along Price's railway alone --
and none of the hand-built test cases produced one, so it only showed up when the
validator ran against a real town.

### A cache with no schema version silently serves stale shapes
Adding `railways` and `waterways` to `OsmFeatures` meant every warm cache
returned entries missing those fields, so the new layers came back empty with
nothing in the UI to explain why. The cache key now carries a schema number: a
changed shape has to look like a miss, not like an empty result.

### A skillion roof is a prism, not a box with a tilted lid
Building it as a box and lifting two of the top corners leaves the low edge with
two coincident vertices, and four zero-area faces with them. The low edge has to
reuse the base vertices. The validator caught it; nothing else would have.

### earcut fails silently on self-intersecting input
OSM does contain self-intersecting outlines. `deviation()` compares triangulated
area against polygon area and catches it for free; those footprints are skipped
and counted.

### Coarse ocean bathymetry wrecks coastal models
The Hudson beside Manhattan comes through as 169 m deep when it is nearer 20.
That stretched the model to 41.8 mm tall and 348 g of filament; capping water
depth at 8 m gives 11.6 mm and 53 g — a 6.5× reduction.

This is **opt-in and off by default on purpose**: plenty of genuine land sits
below sea level (Death Valley at −86 m, the Dead Sea shore lower still), and
clamping by default would quietly erase it. Instead the pipeline warns when the
minimum is below −30 m and points at the toggle. Do not make this a default until
the water layer can distinguish water from low land.

---

## 8. Performance

Measured on a 40 km area at 640 samples (801k triangles), after the validator
rewrite:

| Stage | Cost | Notes |
|---|---|---|
| Elevation fetch | ~300 ms warm, ~2.9 s cold | Network-bound |
| Terrain mesh | ~30 ms | Never the problem |
| Validate | ~225 ms | Was 857 ms before the typed-array rewrite |
| 3MF export | ~1.6 s | Download-time only, acceptable |

Three things keep the UI responsive:

1. **Elevation grids are cached** in the worker, keyed on bbox + resolution +
   source. Print size, exaggeration, base thickness and nozzle do not affect the
   raster — and those are exactly the sliders people drag. A hit turns a ~300 ms
   rebuild into ~40 ms.
2. **Nothing is scheduled while the map is being dragged or zoomed.** The build
   starts on `moveend`, not on intermediate frames.
3. **The debounce tracks how long the last build actually took**, clamped to
   250–1500 ms. Small areas stay snappy; a slow area earns a proportionally
   longer wait so dragging a slider does not queue a dozen expensive builds.

---

## 9. Print scale governs what is possible

At 150 mm covering 2 km the scale is ~1:13,000, so 1 m of ground is 0.075 mm:

| Feature | Printed size | Verdict on a 0.4 mm nozzle |
|---|---|---|
| City block, 80 m | 6 mm | fine |
| 10-storey building, 30 m tall | 2.3 mm | reads well |
| Office tower footprint, 30 m | 2.3 mm | fine |
| Suburban house, 8×12 m | 0.6 × 0.9 mm | thinner than two perimeters |
| Residential street, 6 m | 0.45 mm | the gap disappears |

`analysePrint` computes the smallest resolvable real-world feature and warns
before filament is wasted. **Dense urban cores and landscapes work; suburbs do
not.** Steer users rather than silently producing mush.

Footprints narrower than the minimum wall are thickened toward it by default
(capped at 3×, and dropped if still unprintable). At these scales merging
neighbouring buildings into block masses is the *correct* visual outcome — that
is what a coarser scale means — and the slicer unions them.

Note that `zExaggeration` applies to buildings as well as terrain, with
`buildingHeightScale` as an independent dial: cities often want exaggerated
terrain but true-scale buildings, or skyscrapers become absurd.

---

## 10. Testing

27 tests, run with `pnpm test`. The valuable ones are not the happy paths:

- **Validator negative tests** — deleted triangle, flipped winding, inverted
  normals, tripled face. Without these a broken validator passes silently.
- **Despike tests** — must remove Terrarium-style deep spikes *and* preserve a
  genuine summit and a steep continuous bathymetric shelf.
- **Building tests** — a concave footprint straddling the model edge, which is
  the exact case Sutherland–Hodgman got wrong.
- **`minimumWidth`** — square, slab and 45°-rotated diamond, which is what
  distinguishes it from `2A/P`.

`scripts/demo.ts` and `scripts/buildings.ts` exercise the real network path and
write real files; they are the end-to-end check.

---

## 11. Roadmap

1. **Water** — recessed flat planes from OSM. Biggest visual upgrade per unit of
   effort for anywhere coastal, and it is what would let water-depth clamping
   become a safe default.
2. **Base label** — engraved place name and coordinates on the rim. Cheap, and
   disproportionately important for gift and retail appeal.
3. **Roads** — engraved channels. Needs careful minimum-width handling.
4. **Multi-part tiling** — split oversized areas with alignment pins.
5. **Better building data** — Overture Maps merges OSM + Microsoft + Esri with
   much better global coverage and more heights. It is cloud Parquet, so it wants
   a backend; the `BuildingSource` interface already exists for it to slot into.
6. **Server rendering** — `buildModel` already runs in Node. Add an HTTP wrapper
   and a job queue when paid high-resolution renders are needed.
7. **Single manifold mesh** — currently parts are separate solids that the slicer
   unions. If a truly single watertight mesh is ever needed, `manifold-3d` has a
   WASM build and runs in the same worker.
