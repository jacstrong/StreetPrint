import { strToU8, zipSync } from 'fflate';
import type { ModelSpec, PrintSettings } from '@street-print/spec';
import { isValidBBox } from '@street-print/spec';
import {
  analysePrint, applySurfaceLayers, buildBuildingSolids, buildInlaySolids, resolveBuildingParts,
  buildLabelPlate, buildTerrainSolid, buildTileJoiner, DEFAULT_JOINER, DEFAULT_LABEL,
  exportStl, exportThreeMf, formatCoordinates, makeFrame, planTiles, validateMesh,
  SIDE,
  type BuildingStats, type FrameDatum, type ModelFrame, type MeshReport,
  type PrintAnalysis, type SurfaceInput, type SurfaceStats, type TilePlan,
  type TileSpec, type TriMesh,
} from '@street-print/core';
import {
  getElevationSource, getOsmSource, OvertureHttpSource, OvertureUnavailable,
  type BuildingFeature, type OsmFeatures, type ElevationGrid,
} from '@street-print/sources';

export type Stage = 'fetching' | 'features' | 'meshing' | 'validating' | 'done';

export interface Progress {
  stage: Stage;
  /** 0..1 within the current stage, or -1 when indeterminate. */
  fraction: number;
  /**
   * 0..1 across the whole build, so a bar can move steadily instead of jumping.
   *
   * Stage weights are rough measurements, not guesses: fetching dominates on a
   * cold cache and is nearly free on a warm one, which is why the fetch stages
   * collapse when the data is already in hand.
   */
  overall: number;
  message: string;
}

/** Share of a build each stage accounts for, in order. */
const STAGE_WEIGHTS: Array<[Stage, number]> = [
  ['fetching', 0.32],
  ['features', 0.28],
  ['meshing', 0.28],
  ['validating', 0.12],
];

function overallProgress(stage: Stage, fraction: number, skip: Set<Stage>): number {
  let before = 0;
  let total = 0;
  for (const [s, w] of STAGE_WEIGHTS) if (!skip.has(s)) total += w;
  if (total <= 0) return 1;

  for (const [s, w] of STAGE_WEIGHTS) {
    if (skip.has(s)) continue;
    if (s === stage) {
      // An indeterminate stage parks halfway through its band rather than
      // pretending to a precision it does not have.
      const within = fraction < 0 ? 0.5 : Math.max(0, Math.min(1, fraction));
      return (before + w * within) / total;
    }
    before += w;
  }
  return stage === 'done' ? 1 : before / total;
}

export interface BuildOptions {
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  cache?: ElevationCache;
  /**
   * Pre-fetched OSM features, used instead of hitting the network.
   *
   * For tests, and for a future server that maintains its own OSM database.
   */
  features?: OsmFeatures;
  /** Pre-fetched Overture footprints, bypassing the extractor service. */
  overtureBuildings?: BuildingFeature[];
  /**
   * Forces the scale and elevation datum, so tiles of one model agree.
   * Without it each tile would scale to its own longest side.
   */
  datum?: FrameDatum;
  /** Registration slab to merge into the terrain, for a tile of a larger model. */
  tile?: TileSpec;
}

/**
 * Caches fetched elevation grids.
 *
 * Only the bbox, sample count and source affect the raster. Print size,
 * exaggeration, base thickness and nozzle do not, so dragging those sliders
 * should never hit the network -- and those are exactly the sliders users drag
 * most. A hit turns a ~300 ms rebuild into a ~40 ms one.
 */
export interface ElevationCache {
  get(key: string): ElevationGrid | undefined;
  set(key: string, grid: ElevationGrid): void;
}

export function elevationCacheKey(spec: ModelSpec): string {
  const b = spec.bbox;
  return [
    spec.sources.elevation, spec.resolution,
    b.west.toFixed(7), b.south.toFixed(7), b.east.toFixed(7), b.north.toFixed(7),
  ].join('|');
}

/** Bounded LRU. Grids are megabytes each, so the limit is deliberately small. */
export function createElevationCache(maxEntries = 8): ElevationCache {
  const map = new Map<string, ElevationGrid>();
  return {
    get(key) {
      const hit = map.get(key);
      if (hit) { map.delete(key); map.set(key, hit); }   // refresh recency
      return hit;
    },
    set(key, grid) {
      map.set(key, grid);
      while (map.size > maxEntries) map.delete(map.keys().next().value!);
    },
  };
}

/** One named solid in the finished model. Buildings/water become siblings here. */
export interface ModelPart {
  name: string;
  mesh: TriMesh;
  report: MeshReport;
  /** Per-vertex map layer, for preview colouring. Terrain only. */
  vertexClasses?: Uint8Array;
}

export interface BuildResult {
  spec: ModelSpec;
  parts: ModelPart[];
  frame: ModelFrame;
  analysis: PrintAnalysis;
  grid: ElevationGrid;
  attribution: string[];
  elapsedMs: number;
  /** True when the elevation raster came from cache rather than the network. */
  cached: boolean;
  buildings: BuildingStats | null;
  surface: SurfaceStats | null;
}

/**
 * ModelSpec in, printable geometry out.
 *
 * This is the only entry point the UI or a future render server should call.
 * Adding the buildings, water and road layers means appending parts here --
 * nothing above this function has to change.
 */
export async function buildModel(spec: ModelSpec, opts: BuildOptions = {}): Promise<BuildResult> {
  const started = Date.now();
  if (!isValidBBox(spec.bbox)) throw new Error('invalid bounding box');

  const { signal, onProgress } = opts;
  // Stages that will not run are dropped from the weighting, so a warm cache
  // does not leave the bar sitting at 30% before it starts moving.
  const skip = new Set<Stage>();
  const report = (stage: Stage, fraction: number, message: string) =>
    onProgress?.({ stage, fraction, overall: overallProgress(stage, fraction, skip), message });

  const key = elevationCacheKey(spec);
  let grid = opts.cache?.get(key);
  const cached = grid !== undefined;
  if (cached) skip.add('fetching');

  if (!grid) {
    report('fetching', 0, 'Fetching elevation tiles');
    const source = getElevationSource(spec.sources.elevation);
    grid = await source.fetchGrid(spec.bbox, spec.resolution, {
      signal,
      onProgress: (done, total) =>
        report('fetching', done / total, `Elevation tiles ${done}/${total}`),
    });
    opts.cache?.set(key, grid);
  }

  // --- One Overpass round trip covers buildings, water and roads.
  const wantsOsm = spec.layers.buildings || spec.layers.water || spec.layers.roads
    || spec.layers.railways || spec.layers.aeroways;
  if (!wantsOsm || opts.features) skip.add('features');
  let features: OsmFeatures | null = opts.features ?? null;
  let osmError: string | null = null;

  if (wantsOsm && !features) {
    signal?.throwIfAborted();
    report('features', -1, 'Fetching map features');
    const source = getOsmSource(spec.sources.osm);
    try {
      features = await source.fetchFeatures(spec.bbox, { signal });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      // A layer failing must not cost the user their terrain.
      osmError = (err as Error).message;
    }
  }

  signal?.throwIfAborted();
  report('meshing', 0.05, 'Shaping the surface');

  // Clamping produces a new grid rather than mutating the cached one.
  const clamped = spec.waterDepthM != null && grid.minM < -spec.waterDepthM
    ? clampWaterDepth(grid, spec.waterDepthM)
    : grid;

  // Surface layers are carved in printed millimetres, so the horizontal scale
  // has to be known first. It depends only on the ground extent and the target
  // size, never on elevation, so a provisional frame is exact for this purpose.
  const provisional = makeFrame(clamped.bbox, clamped.minM, clamped.maxM, spec.print, opts.datum);

  const roadInput = spec.layers.roads
    ? (features?.roads ?? []).filter((r) => r.rank <= spec.surface.maxRoadRank)
    : [];

  const surfaceInput: SurfaceInput = {
    waterAreas: spec.layers.water ? (features?.water ?? []) : [],
    waterLines: spec.layers.water ? (features?.waterways ?? []) : [],
    roads: roadInput,
    railways: spec.layers.railways ? (features?.railways ?? []) : [],
    pavedLines: spec.layers.aeroways ? (features?.aeroways ?? []) : [],
    pavedAreas: spec.layers.aeroways ? (features?.pavedAreas ?? []) : [],
    greenAreas: spec.layers.green ? (features?.greenAreas ?? []) : [],
  };

  const wantsSurface = spec.layers.water || spec.layers.roads
    || spec.layers.railways || spec.layers.aeroways || spec.layers.green
    || spec.layers.contours;

  const carved = wantsSurface
    ? applySurfaceLayers(
        clamped,
        {
          mmPerMeter: provisional.mmPerMeter,
          zExaggeration: provisional.zExaggeration,
          widthMm: provisional.widthMm,
        },
        surfaceInput,
        {
          seaLevelM: spec.layers.water && spec.surface.seaFromElevation ? 0 : null,
          waterDropMm: spec.surface.waterDropMm,
          waveAmplitudeMm: spec.surface.waveAmplitudeMm,
          waveSpacingMm: spec.surface.waveSpacingMm,
          roadDepthMm: spec.layers.roads ? spec.surface.roadDepthMm : 0,
          minRoadWidthMm: spec.surface.minRoadWidthMm,
          railDepthMm: spec.layers.railways ? spec.surface.railDepthMm : 0,
          pavedDepthMm: spec.layers.aeroways ? spec.surface.pavedDepthMm : 0,
          greenDepthMm: spec.layers.green ? spec.surface.greenDepthMm : 0,
          bridgeClearanceMm: spec.surface.bridgeClearanceMm,
          contourIntervalM: spec.layers.contours ? spec.surface.contourIntervalM : 0,
          contourDepthMm: spec.surface.contourDepthMm,
          contourWidthMm: spec.surface.contourWidthMm,
        },
      )
    : null;

  const working = carved?.grid ?? clamped;
  const surface = carved?.stats ?? null;

  report('meshing', 0.3, 'Building terrain');
  const built = buildTerrainSolid(working, spec.print, carved?.classes);
  const frame = opts.datum
    ? makeFrame(working.bbox, working.minM, working.maxM, spec.print, opts.datum)
    : built.frame;
  const vertexClasses = built.vertexClasses;

  // A tile carries its registration slab in the same object as the terrain, so
  // the two merge into one printed piece rather than arriving as separate parts.
  const joiner = opts.tile ? buildTileJoiner(opts.tile, DEFAULT_JOINER) : null;
  const mesh = joiner ? mergeMeshes([built.mesh, joiner]) : built.mesh;

  report('validating', 0.2, 'Checking terrain');
  const meshReport = validateMesh(mesh);
  const parts: ModelPart[] = [{ name: 'terrain', mesh, report: meshReport, vertexClasses }];

  // Coloured inlays fill the recesses just cut, so the same carve serves both a
  // single-material impression and a multi-material print.
  if (spec.print.multiMaterial && carved) {
    report('meshing', 0.55, 'Building colour inlays');
    for (const inlay of buildInlaySolids(working, carved.reference, carved.classes, frame)) {
      parts.push({ name: inlay.name, mesh: inlay.mesh, report: validateMesh(inlay.mesh) });
    }
  }

  const analysis = analysePrint(frame, meshReport, spec.print);
  const attribution = [grid.attribution];
  if (features) attribution.push(getOsmSource(spec.sources.osm).attribution);

  if (osmError) {
    analysis.warnings.push({
      level: 'error', code: 'osm-unavailable',
      message: `Map features could not be loaded, so this is terrain only. ${osmError}`,
    });
  }

  // With the water layer on, every sub-zero cell becomes a flat sea surface, so
  // the bathymetry cannot distort the model and the clamp is redundant.
  const waterHandlesDepth = spec.layers.water && spec.surface.seaFromElevation;
  if (spec.waterDepthM == null && !waterHandlesDepth && grid.minM < -30) {
    analysis.warnings.push({
      level: 'info', code: 'deep-water',
      message: `The source data puts water here at ${Math.abs(grid.minM).toFixed(0)} m deep, ` +
        `which is coarse ocean bathymetry rather than a real survey. It stretches the model's ` +
        `vertical range and flattens the land -- turn on the water depth limit to cap it.`,
    });
  }

  describeSurface(surface, spec, analysis, roadInput.length);

  // --- Footprints. Overture carries Microsoft's machine-learned buildings as
  //     well as OSM, which is the difference between a mapped city centre and a
  //     small town: 361 buildings against 2,686 over Price, Utah. It needs a
  //     service to query it, so falling back to OSM has to be seamless.
  let footprints: BuildingFeature[] = features?.buildings ?? [];
  let footprintSource = 'OpenStreetMap';

  if (spec.layers.buildings && spec.sources.buildings === 'overture') {
    if (opts.overtureBuildings) {
      footprints = opts.overtureBuildings;
      footprintSource = 'Overture';
    } else {
      signal?.throwIfAborted();
      report('features', -1, 'Fetching Overture footprints');
      try {
        const result = await new OvertureHttpSource().fetchBuildings(spec.bbox, { signal });
        footprints = result.buildings;
        footprintSource = 'Overture';
        attribution.push(result.attribution);
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') throw err;
        // A missing service is a deployment fact, not a fault; a broken one is.
        const absent = err instanceof OvertureUnavailable;
        analysis.warnings.push({
          level: absent ? 'info' : 'warn',
          code: 'overture-unavailable',
          message: absent
            ? `Using OpenStreetMap footprints -- ${(err as Error).message}`
            : `Falling back to OpenStreetMap footprints: ${(err as Error).message}`,
        });
      }
    }
  }

  // --- Buildings become a sibling part, sharing the same frame.
  let buildings: BuildingStats | null = null;

  if (spec.layers.buildings && (features || footprints.length > 0)) {
    // Towers with setbacks are modelled as an outline plus building:part pieces.
    // Drawn together the outline wins and the massing is lost.
    if (features?.buildingParts?.length) {
      const resolved = resolveBuildingParts(footprints, features.buildingParts);
      footprints = resolved.buildings;
      if (resolved.replaced > 0) {
        analysis.warnings.push({
          level: 'info', code: 'building-parts',
          message: `${resolved.replaced.toLocaleString()} building${resolved.replaced === 1 ? '' : 's'} ` +
            `replaced by their mapped parts, so setbacks and towers keep their shape.`,
        });
      }
    }

    if (footprints.length > MAX_BUILDINGS) {
      // Keep the largest: they carry the character of the skyline, and dropping
      // small ones is what a coarser print would do anyway.
      footprints = [...footprints]
        .sort((a, b) => footprintArea(b.ring) - footprintArea(a.ring))
        .slice(0, MAX_BUILDINGS);
      analysis.warnings.push({
        level: 'warn', code: 'building-cap',
        message: `More than ${MAX_BUILDINGS.toLocaleString()} buildings in this area. ` +
          `Kept the largest ${MAX_BUILDINGS.toLocaleString()} to stay responsive.`,
      });
    }

    signal?.throwIfAborted();
    report('meshing', 0.7, `Extruding ${footprints.length.toLocaleString()} buildings`);
    const built = buildBuildingSolids(footprints, frame, working, spec.print);
    buildings = built.stats;

    if (built.stats.placed > 0) {
      report('validating', 0.7, 'Checking buildings');
      parts.push({ name: 'buildings', mesh: built.mesh, report: validateMesh(built.mesh) });
    }
    describeBuildings(built.stats, analysis, spec.print.thinBuildings, footprintSource);
  }

  // --- Nameplate. Merged into the terrain part so it prints as one piece,
  //     unless the text is getting its own filament.
  if (spec.layers.label) {
    const label = buildLabelPlate(frame, {
      ...DEFAULT_LABEL,
      thicknessMm: spec.print.baseThicknessMm,
      title: spec.label?.trim() || 'Untitled',
      subtitle: spec.labelSubtitle
        ?? formatCoordinates(frame.centerLat, frame.centerLon),
    });

    if (label) {
      const terrain = parts[0];
      terrain.mesh = mergeMeshes([terrain.mesh, label.plate]);
      terrain.report = validateMesh(terrain.mesh);

      // The plate is not terrain, so extend the class array to cover its new
      // vertices. Without this the preview falls back to LAND and shades the
      // nameplate with the hypsometric ramp, which makes it look like a lawn.
      if (terrain.vertexClasses) {
        const grown = new Uint8Array(terrain.mesh.positions.length / 3).fill(SIDE);
        grown.set(terrain.vertexClasses, 0);
        terrain.vertexClasses = grown;
      }

      if (spec.print.multiMaterial) {
        parts.push({ name: 'label', mesh: label.lettering, report: validateMesh(label.lettering) });
      }

      if (label.depthMm > frame.heightMm * 0.4) {
        analysis.warnings.push({
          level: 'info', code: 'large-plate',
          message: 'The nameplate is large relative to the model. It reads better on a ' +
            'bigger print, or with a shorter title.',
        });
      }
    }
  }

  report('done', 1, 'Complete');
  return {
    spec, parts, frame, analysis, grid,
    attribution,
    elapsedMs: Date.now() - started,
    cached,
    buildings,
    surface,
  };
}

/** Above this the browser bogs down and the print stops resolving detail anyway. */
const MAX_BUILDINGS = 25_000;

/** Raises everything below the cap up to it, leaving land untouched. */
function clampWaterDepth(grid: ElevationGrid, depthM: number): ElevationGrid {
  const data = Float32Array.from(grid.data);
  const floor = -Math.abs(depthM);
  let minM = Infinity;
  for (let i = 0; i < data.length; i++) {
    if (data[i] < floor) data[i] = floor;
    if (data[i] < minM) minM = data[i];
  }
  return { ...grid, data, minM };
}

function footprintArea(ring: number[][]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return Math.abs(sum / 2);
}

/**
 * Warns when the raster is too coarse to hold the detail being asked of it.
 *
 * A groove needs a couple of grid cells across it or it comes out ragged, and
 * that is a resolution problem the user can actually fix, unlike most of what
 * limits these models.
 */
function describeSurface(
  surface: SurfaceStats | null, spec: ModelSpec, analysis: PrintAnalysis, roadCount: number,
): void {
  if (!surface) return;

  if (spec.layers.roads) {
    if (roadCount === 0) {
      analysis.warnings.push({
        level: 'warn', code: 'no-roads',
        message: 'No roads of the selected importance are mapped here. ' +
          'Try including more minor streets.',
      });
    } else if (surface.effectiveMinRoadMm > spec.surface.minRoadWidthMm + 1e-6) {
      analysis.warnings.push({
        level: 'warn', code: 'coarse-raster',
        message: `The surface grid is ${surface.cellMm.toFixed(2)} mm per cell, so the narrowest ` +
          `road that can be cut is ${surface.effectiveMinRoadMm.toFixed(2)} mm, not the ` +
          `${spec.surface.minRoadWidthMm} mm asked for. Raise the mesh resolution for finer streets.`,
      });
    }
  }

  if (spec.layers.water && surface.waterCells === 0) {
    analysis.warnings.push({
      level: 'info', code: 'no-water',
      message: 'No water found here, from either the elevation data or OpenStreetMap.',
    });
  }
}

/** Turns building stats into the warnings the UI shows. */
function describeBuildings(
  stats: BuildingStats, analysis: PrintAnalysis, thin: PrintSettings['thinBuildings'],
  source: string,
): void {
  if (stats.input === 0) {
    analysis.warnings.push({
      level: 'warn', code: 'no-buildings',
      message: source === 'Overture'
        ? 'No building footprints here, even in Overture.'
        : 'OpenStreetMap has no building footprints mapped here. Coverage is excellent ' +
          'in cities and patchy in small towns -- try the Overture source, which adds ' +
          'machine-learned footprints.',
    });
    return;
  }

  const guessed = stats.byHeightSource.inferred;
  if (guessed > 0) {
    const pct = Math.round((guessed / Math.max(1, stats.placed)) * 100);
    analysis.warnings.push({
      level: pct > 50 ? 'warn' : 'info', code: 'inferred-heights',
      message: `${pct}% of buildings (${guessed.toLocaleString()}) have no measured height ` +
        `in ${source}; those are estimated from the building type and footprint.`,
    });
  }

  if (stats.widened > 0 && thin === 'widen') {
    analysis.warnings.push({
      level: 'info', code: 'widened',
      message: `${stats.widened.toLocaleString()} footprints were too narrow to print ` +
        `and have been thickened to the minimum wall width.`,
    });
  }
  if (stats.droppedTiny > 0 && thin === 'drop') {
    analysis.warnings.push({
      level: 'info', code: 'dropped-tiny',
      message: `${stats.droppedTiny.toLocaleString()} footprints were too narrow to print ` +
        `and were left out.`,
    });
  }
  if (stats.droppedBadGeometry > 0) {
    analysis.warnings.push({
      level: 'info', code: 'bad-geometry',
      message: `${stats.droppedBadGeometry.toLocaleString()} footprints could not be ` +
        `triangulated (self-intersecting outlines in OpenStreetMap) and were skipped.`,
    });
  }
}

/**
 * Display colours written into the 3MF, so a slicer opens the file with the
 * parts already distinguishable instead of as a stack of identical grey objects.
 */
const PART_COLOURS: Record<string, string> = {
  terrain: '#8a8f6a',
  label: '#2b2b2b',
  green: '#4f7a42',
  buildings: '#d8d3c8',
  water: '#2f6f9f',
  roads: '#4a4a4f',
  rail: '#8a5a3c',
  paved: '#9a9a94',
};

/**
 * Builds every tile of a model too large for one bed.
 *
 * Each tile is a full pipeline run over its own slice of geography, sharing the
 * parent's scale and elevation datum so the pieces line up. Elevation and OSM
 * data come from the shared caches, so the whole set costs about one fetch.
 */
export async function buildTiles(
  spec: ModelSpec, bedMm: number, opts: BuildOptions = {},
): Promise<{ plan: TilePlan; results: Array<{ tile: TileSpec; result: BuildResult }> }> {
  const plan = planTiles(spec.bbox, spec.print, { bedMm });

  // One pass over the whole area first, purely to fix the datum every tile
  // must share. Cheap: it reuses the caches the tiles then hit.
  const whole = await buildModel({ ...spec, resolution: Math.min(spec.resolution, 256) }, {
    ...opts,
    onProgress: (p) => opts.onProgress?.({ ...p, message: `Surveying the area: ${p.message}` }),
  });
  const datum: FrameDatum = {
    mmPerMeter: plan.mmPerMeter,
    minElevM: whole.frame.minElevM,
    maxElevM: whole.frame.maxElevM,
  };

  const results: Array<{ tile: TileSpec; result: BuildResult }> = [];
  for (const [i, tile] of plan.tiles.entries()) {
    opts.signal?.throwIfAborted();
    const result = await buildModel({ ...spec, bbox: tile.bbox, label: `${spec.label ?? 'tile'} ${tile.label}` }, {
      ...opts,
      datum,
      tile,
      onProgress: (p) => opts.onProgress?.({
        ...p,
        overall: (i + p.overall) / plan.tiles.length,
        message: `Tile ${tile.label} (${i + 1}/${plan.tiles.length}): ${p.message}`,
      }),
    });
    results.push({ tile, result });
  }

  return { plan, results };
}

/** Every tile as its own 3MF, bundled into one download. */
export function exportTileBundle(
  results: Array<{ tile: TileSpec; result: BuildResult }>, baseName: string,
): ExportedFile {
  const entries: Record<string, Uint8Array> = {};
  for (const { tile, result } of results) {
    const file = exportModel(result, '3mf');
    entries[`${baseName}_${tile.label}.3mf`] = file.bytes;
  }
  entries['README.txt'] = strToU8(tileReadme(results));

  return {
    filename: `${baseName}_tiles.zip`,
    mime: 'application/zip',
    bytes: zipSync(entries, { level: 6 }),
  };
}

function tileReadme(results: Array<{ tile: TileSpec; result: BuildResult }>): string {
  const cols = Math.max(...results.map((r) => r.tile.col)) + 1;
  const rows = Math.max(...results.map((r) => r.tile.row)) + 1;
  const grid = Array.from({ length: rows }, (_, row) =>
    Array.from({ length: cols }, (_, col) =>
      results.find((r) => r.tile.row === row && r.tile.col === col)?.tile.label ?? '--',
    ).join('  '),
  ).join('\n  ');

  const one = results[0];
  return [
    `street-print tiles`,
    ``,
    `${results.length} pieces, ${cols} across by ${rows} down. Row A is the north edge.`,
    ``,
    `  ${grid}`,
    ``,
    `Each tile is about ${one.tile.widthMm.toFixed(0)} x ${one.tile.heightMm.toFixed(0)} mm.`,
    ``,
    `Underneath each piece is a slab with tabs along its east and south edges and`,
    `matching notches on the west and north, so neighbours only fit together one`,
    `way. Print every tile in the same orientation and assemble row by row.`,
    ``,
    results[0].result.attribution.join('\n'),
    ``,
  ].join('\n');
}

export type ExportFormat = 'stl' | '3mf';

export interface ExportedFile {
  filename: string;
  mime: string;
  bytes: Uint8Array;
}

export function exportModel(result: BuildResult, format: ExportFormat): ExportedFile {
  const base = slug(result.spec.label) ||
    `terrain_${result.frame.centerLat.toFixed(4)}_${result.frame.centerLon.toFixed(4)}`;

  if (format === 'stl') {
    // STL holds one blob of triangles, so parts get concatenated.
    const merged = mergeParts(result.parts);
    return {
      filename: `${base}.stl`,
      mime: 'model/stl',
      bytes: exportStl(merged, `street-print ${base}`),
    };
  }

  return {
    filename: `${base}.3mf`,
    mime: 'model/3mf',
    bytes: exportThreeMf(
      result.parts.map((p) => ({ name: p.name, mesh: p.mesh, colour: PART_COLOURS[p.name] })),
      {
        title: result.spec.label ?? base,
        designer: 'street-print',
        description: result.attribution.join(' | '),
      },
    ),
  };
}

export function mergeMeshes(meshes: TriMesh[]): TriMesh {
  return mergeParts(meshes.map((mesh, i) => ({ name: String(i), mesh, report: null as never })));
}

function mergeParts(parts: ModelPart[]): TriMesh {
  if (parts.length === 1) return parts[0].mesh;
  let nv = 0, ni = 0;
  for (const p of parts) { nv += p.mesh.positions.length; ni += p.mesh.indices.length; }
  const positions = new Float32Array(nv);
  const indices = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const p of parts) {
    positions.set(p.mesh.positions, vo);
    const shift = vo / 3;
    for (let i = 0; i < p.mesh.indices.length; i++) indices[io + i] = p.mesh.indices[i] + shift;
    vo += p.mesh.positions.length;
    io += p.mesh.indices.length;
  }
  return { positions, indices };
}

function slug(s?: string): string {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
}
