import type { ModelSpec, PrintSettings } from '@street-print/spec';
import { isValidBBox } from '@street-print/spec';
import {
  analysePrint, buildBuildingSolids, buildTerrainSolid, exportStl, exportThreeMf, validateMesh,
  type BuildingStats, type ModelFrame, type MeshReport, type PrintAnalysis, type TriMesh,
} from '@street-print/core';
import {
  getBuildingSource, getElevationSource,
  type BuildingFeature, type ElevationGrid,
} from '@street-print/sources';

export type Stage = 'fetching' | 'buildings' | 'meshing' | 'validating' | 'done';

export interface Progress {
  stage: Stage;
  /** 0..1 within the current stage, or -1 when indeterminate. */
  fraction: number;
  message: string;
}

export interface BuildOptions {
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
  cache?: ElevationCache;
  /**
   * Pre-fetched footprints, used instead of hitting the network.
   *
   * For tests, for development against a free public service that should not be
   * hammered, and for a future server that maintains its own building database.
   */
  buildingFeatures?: BuildingFeature[];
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
  const report = (stage: Stage, fraction: number, message: string) =>
    onProgress?.({ stage, fraction, message });

  const key = elevationCacheKey(spec);
  let grid = opts.cache?.get(key);
  const cached = grid !== undefined;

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

  signal?.throwIfAborted();
  report('meshing', -1, 'Building terrain solid');

  // Clamping produces a new grid rather than mutating the cached one.
  const working = spec.waterDepthM != null && grid.minM < -spec.waterDepthM
    ? clampWaterDepth(grid, spec.waterDepthM)
    : grid;

  const { mesh, frame } = buildTerrainSolid(working, spec.print);

  report('validating', -1, 'Checking mesh for printability');
  const meshReport = validateMesh(mesh);
  const parts: ModelPart[] = [{ name: 'terrain', mesh, report: meshReport }];

  const analysis = analysePrint(frame, meshReport, spec.print);
  const attribution = [grid.attribution];

  if (spec.waterDepthM == null && grid.minM < -30) {
    analysis.warnings.push({
      level: 'info', code: 'deep-water',
      message: `The source data puts water here at ${Math.abs(grid.minM).toFixed(0)} m deep, ` +
        `which is coarse ocean bathymetry rather than a real survey. It stretches the model's ` +
        `vertical range and flattens the land -- turn on the water depth limit to cap it.`,
    });
  }

  // --- Additional layers become sibling parts, all sharing `frame` so they stay
  //     in register with the terrain and with each other.
  let buildings: BuildingStats | null = null;

  if (spec.layers.buildings) {
    signal?.throwIfAborted();
    report('buildings', -1, 'Fetching building footprints');
    const source = getBuildingSource(spec.sources.buildings);

    // A layer failing must not cost the user their terrain. Overpass is a free
    // public service that rate-limits and goes down; degrade to what we have and
    // say so, rather than throwing away a model that is otherwise complete.
    let features: BuildingFeature[] = [];
    let fetchFailed = false;
    try {
      features = opts.buildingFeatures ?? await source.fetchBuildings(spec.bbox, { signal });
      attribution.push(source.attribution);
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      fetchFailed = true;
      analysis.warnings.push({
        level: 'error', code: 'buildings-unavailable',
        message: `Buildings could not be loaded, so this is terrain only. ` +
          `${(err as Error).message}`,
      });
    }

    if (features.length > MAX_BUILDINGS) {
      // Keep the largest footprints: they carry the character of the skyline,
      // and dropping small ones is what a coarser print would do anyway.
      features = [...features]
        .sort((a, b) => footprintArea(b.ring) - footprintArea(a.ring))
        .slice(0, MAX_BUILDINGS);
      analysis.warnings.push({
        level: 'warn', code: 'building-cap',
        message: `More than ${MAX_BUILDINGS.toLocaleString()} buildings in this area. ` +
          `Kept the largest ${MAX_BUILDINGS.toLocaleString()} to stay responsive.`,
      });
    }

    if (!fetchFailed) {
      signal?.throwIfAborted();
      report('meshing', -1, `Extruding ${features.length.toLocaleString()} buildings`);
      const built = buildBuildingSolids(features, frame, working, spec.print);
      buildings = built.stats;

      if (built.stats.placed > 0) {
        parts.push({
          name: 'buildings',
          mesh: built.mesh,
          report: validateMesh(built.mesh),
        });
      }
      describeBuildings(built.stats, analysis, spec.print.thinBuildings);
    }
  }

  if (spec.layers.water || spec.layers.roads || spec.layers.label) {
    analysis.warnings.push({
      level: 'info', code: 'layer-pending',
      message: 'Water, roads and base labels are not implemented yet.',
    });
  }

  report('done', 1, 'Complete');
  return {
    spec, parts, frame, analysis, grid,
    attribution,
    elapsedMs: Date.now() - started,
    cached,
    buildings,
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

/** Turns building stats into the warnings the UI shows. */
function describeBuildings(
  stats: BuildingStats, analysis: PrintAnalysis, thin: PrintSettings['thinBuildings'],
): void {
  if (stats.input === 0) {
    analysis.warnings.push({
      level: 'warn', code: 'no-buildings',
      message: 'OpenStreetMap has no building footprints mapped here. ' +
        'Coverage is excellent in cities and patchy in rural areas.',
    });
    return;
  }

  const guessed = stats.byHeightSource.inferred;
  if (guessed > 0) {
    const pct = Math.round((guessed / Math.max(1, stats.placed)) * 100);
    analysis.warnings.push({
      level: pct > 50 ? 'warn' : 'info', code: 'inferred-heights',
      message: `${pct}% of buildings (${guessed.toLocaleString()}) have no height or ` +
        `floor count in OpenStreetMap; those heights are estimated from the building type.`,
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
      result.parts.map((p) => ({ name: p.name, mesh: p.mesh })),
      {
        title: result.spec.label ?? base,
        designer: 'street-print',
        description: result.attribution.join(' | '),
      },
    ),
  };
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
