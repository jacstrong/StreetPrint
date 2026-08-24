import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BBox } from '@street-print/spec';
import type { RoofShape } from '@street-print/core';
import type { BuildingFeature } from './types.ts';

/**
 * Building footprints from Overture Maps.
 *
 * Overture merges OpenStreetMap with Microsoft's and Esri's machine-learned
 * footprints, and outside well-mapped city centres that difference is the whole
 * ballgame. Over Price, Utah: OSM has 361 buildings, Overture has 2,686 -- 2,548
 * of them from Microsoft ML -- and 1,682 carry a height where OSM had none at
 * all. Small towns are not badly mapped in Overture; they are simply absent
 * from OSM.
 *
 * Node only, on purpose. The query reads Parquet on S3 over HTTP range requests
 * and takes tens of seconds, because DuckDB has to scan footer metadata across
 * the whole release before it can prune. That is fine behind a cache and
 * hopeless in a request path, so results are snapped to a coarse grid and
 * written to disk: one slow query serves a whole town and every session after.
 *
 * Import by path, never through the package index -- this pulls in node:fs and
 * DuckDB, neither of which belongs in the browser bundle.
 */

const RELEASE = '2026-08-19.0';
const SOURCE = `s3://overturemaps-us-west-2/release/${RELEASE}/theme=buildings/type=building/*`;

/**
 * Extraction grid, in degrees. Deliberately coarse: query cost is dominated by
 * metadata scanning rather than area, so a wide box costs the same as a narrow
 * one and serves far more of the map.
 */
const CELL_DEG = 0.1;

/** Overture roof_shape values mapped onto the shapes we can build. */
const ROOF_SHAPES: Record<string, RoofShape> = {
  flat: 'flat', skillion: 'skillion', 'lean_to': 'skillion',
  gabled: 'gabled', gambrel: 'gabled', saltbox: 'gabled', 'half_hipped': 'gabled',
  hipped: 'hipped', mansard: 'hipped',
  pyramidal: 'pyramidal', dome: 'pyramidal', onion: 'pyramidal', round: 'pyramidal',
};

/** Fallback storey height when only a floor count is known. */
const STOREY_M = 3.2;

export interface OvertureOptions {
  cacheDir?: string;
  release?: string;
  onProgress?: (message: string) => void;
}

export interface OvertureResult {
  buildings: BuildingFeature[];
  /** Grid cell actually extracted, which is a superset of the request. */
  bbox: BBox;
  fromCache: boolean;
  elapsedMs: number;
  attribution: string;
}

export const OVERTURE_ATTRIBUTION =
  'Buildings: Overture Maps Foundation (OpenStreetMap ODbL, Microsoft and Esri under CDLA-Permissive 2.0)';

/** Expands a bbox out to the extraction grid. */
export function overtureCell(bbox: BBox): BBox {
  return {
    west: Math.floor(bbox.west / CELL_DEG) * CELL_DEG,
    south: Math.floor(bbox.south / CELL_DEG) * CELL_DEG,
    east: Math.ceil(bbox.east / CELL_DEG) * CELL_DEG,
    north: Math.ceil(bbox.north / CELL_DEG) * CELL_DEG,
  };
}

let connectionPromise: Promise<{ run(sql: string): Promise<unknown[]> }> | null = null;

async function connect() {
  if (!connectionPromise) {
    connectionPromise = (async () => {
      const { DuckDBInstance } = await import('@duckdb/node-api');
      const instance = await DuckDBInstance.create(':memory:');
      const con = await instance.connect();
      for (const stmt of [
        'INSTALL httpfs', 'LOAD httpfs',
        'INSTALL spatial', 'LOAD spatial',
        "SET s3_region='us-west-2'",
      ]) await con.run(stmt);
      return {
        async run(sql: string) {
          const result = await con.run(sql);
          return (await result.getRowObjects()) as unknown[];
        },
      };
    })();
  }
  return connectionPromise;
}

export async function fetchOvertureBuildings(
  bbox: BBox, opts: OvertureOptions = {},
): Promise<OvertureResult> {
  const cell = overtureCell(bbox);
  const dir = opts.cacheDir ?? '.cache/overture';
  const release = opts.release ?? RELEASE;
  const file = join(dir, `${release}_${key(cell)}.json`);

  if (existsSync(file)) {
    try {
      const buildings = JSON.parse(readFileSync(file, 'utf8')) as BuildingFeature[];
      opts.onProgress?.(`${buildings.length} buildings from cache`);
      return { buildings, bbox: cell, fromCache: true, elapsedMs: 0, attribution: OVERTURE_ATTRIBUTION };
    } catch {
      // Fall through and re-extract.
    }
  }

  const started = Date.now();
  opts.onProgress?.('querying Overture (this takes ~30s the first time per area)');

  const con = await connect();
  const rows = await con.run(`
    SELECT
      height,
      num_floors,
      coalesce(class, subtype) AS kind,
      roof_shape,
      names.primary AS name,
      ST_AsGeoJSON(geometry) AS geojson
    FROM read_parquet('${SOURCE.replace(RELEASE, release)}')
    WHERE bbox.xmin BETWEEN ${cell.west} AND ${cell.east}
      AND bbox.ymin BETWEEN ${cell.south} AND ${cell.north}
  `) as Array<Record<string, unknown>>;

  const buildings: BuildingFeature[] = [];
  for (const row of rows) {
    for (const feature of toFeatures(row)) buildings.push(feature);
  }

  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(buildings));

  const elapsedMs = Date.now() - started;
  opts.onProgress?.(`${buildings.length} buildings in ${(elapsedMs / 1000).toFixed(1)}s`);
  return { buildings, bbox: cell, fromCache: false, elapsedMs, attribution: OVERTURE_ATTRIBUTION };
}

/** One Overture row can be a MultiPolygon, so it may yield several buildings. */
function toFeatures(row: Record<string, unknown>): BuildingFeature[] {
  let geometry: { type: string; coordinates: unknown };
  try {
    geometry = JSON.parse(String(row.geojson));
  } catch {
    return [];
  }

  const polygons: number[][][][] = geometry.type === 'MultiPolygon'
    ? (geometry.coordinates as number[][][][])
    : geometry.type === 'Polygon'
      ? [geometry.coordinates as number[][][]]
      : [];

  const kind = row.kind == null ? undefined : String(row.kind);
  const { heightM, heightSource } = heightOf(row);
  const roofShape = ROOF_SHAPES[String(row.roof_shape ?? '')] ?? null;
  const name = row.name == null ? undefined : String(row.name);

  const out: BuildingFeature[] = [];
  for (const rings of polygons) {
    if (!rings.length || rings[0].length < 4) continue;
    out.push({
      ring: rings[0],
      holes: rings.length > 1 ? rings.slice(1) : undefined,
      heightM, heightSource, kind, name, roofShape, roofHeightM: null,
    });
  }
  return out;
}

/**
 * Overture heights come from stereo imagery rather than a survey, and they read
 * low -- a median of 3.9 m across Price, where a single-storey house measures
 * nearer 5 m to the ridge. They are still far better than a guess from the
 * building type, which is the only alternative when OSM has nothing.
 */
function heightOf(row: Record<string, unknown>): {
  heightM: number; heightSource: BuildingFeature['heightSource'];
} {
  const h = typeof row.height === 'number' ? row.height : Number(row.height);
  if (Number.isFinite(h) && h > 0) {
    return { heightM: Math.max(2, Math.min(830, h)), heightSource: 'tag' };
  }

  const floors = typeof row.num_floors === 'number' ? row.num_floors : Number(row.num_floors);
  if (Number.isFinite(floors) && floors > 0) {
    return { heightM: Math.min(830, floors * STOREY_M), heightSource: 'levels' };
  }

  return { heightM: 6, heightSource: 'inferred' };
}

const key = (b: BBox) =>
  [b.west, b.south, b.east, b.north].map((n) => n.toFixed(3)).join('_').replace(/-/g, 'm');
