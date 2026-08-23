import { latToMercY } from './geo.ts';
import type { HeightGrid } from './terrain.ts';

/**
 * Water and roads, carved directly into the elevation grid.
 *
 * Both are surface treatments rather than separate solids, which is what makes
 * them cheap and safe: the terrain builder still produces one watertight mesh,
 * there is no CSG anywhere, and the shoreline and kerb edges come out of the
 * same triangulation as the hillsides. It also means the layers compose --
 * roads stop at the water's edge because the water mask says so, not because
 * two meshes were intersected.
 */

export const LAND = 0;
export const WATER = 1;
export const ROAD = 2;
export const SIDE = 3;

export interface WaterInput {
  ring: number[][];
  holes?: number[][][];
}

export interface RoadInput {
  line: number[][];
  widthM: number;
}

export interface SurfaceSettings {
  /** Elevation at or below which the raster counts as sea. null disables it. */
  seaLevelM: number | null;
  /** How far the water surface sits below its shoreline, in printed mm. */
  waterDropMm: number;
  /** Peak height of the shoreline-following ripples, in printed mm. */
  waveAmplitudeMm: number;
  /** Distance between ripple crests, in printed mm. */
  waveSpacingMm: number;
  /** Depth of a road groove, in printed mm. */
  roadDepthMm: number;
  /** Narrow roads are widened to this so the groove survives the nozzle. */
  minRoadWidthMm: number;
}

export interface SurfaceStats {
  waterCells: number;
  roadCells: number;
  totalCells: number;
  waterPolygons: number;
  roadSegments: number;
  seaLevelUsed: boolean;
  /** Cell spacing in printed mm -- roads narrower than ~2x this look ragged. */
  cellMm: number;
  /** Narrowest groove actually cut, in printed mm, after the one-cell floor. */
  effectiveMinRoadMm: number;
}

export interface SurfaceResult {
  grid: HeightGrid;
  /** One entry per grid cell: LAND, WATER or ROAD. */
  classes: Uint8Array;
  stats: SurfaceStats;
}

/** Horizontal and vertical scale needed to work in printed millimetres. */
export interface SurfaceScale {
  mmPerMeter: number;
  zExaggeration: number;
  widthMm: number;
}

export function applySurfaceLayers(
  grid: HeightGrid,
  scale: SurfaceScale,
  water: WaterInput[],
  roads: RoadInput[],
  settings: SurfaceSettings,
): SurfaceResult {
  const { width: W, height: H } = grid;
  const cells = W * H;
  const data = Float32Array.from(grid.data);
  const classes = new Uint8Array(cells);

  // Printed millimetres to real metres, for each axis.
  const vertical = 1 / (scale.mmPerMeter * scale.zExaggeration);
  const cellMm = scale.widthMm / (W - 1);

  const stats: SurfaceStats = {
    waterCells: 0, roadCells: 0, totalCells: cells,
    waterPolygons: water.length, roadSegments: 0,
    seaLevelUsed: false, cellMm, effectiveMinRoadMm: settings.minRoadWidthMm,
  };

  // --- Water mask. Sea comes from the elevation itself; lakes and rivers come
  //     from OSM polygons, each flattened to its own level.
  const waterMask = new Uint8Array(cells);
  const waterLevel = new Float32Array(cells);

  if (settings.seaLevelM !== null) {
    const sea = settings.seaLevelM;
    for (let i = 0; i < cells; i++) {
      if (grid.data[i] <= sea) {
        waterMask[i] = 1;
        waterLevel[i] = sea;
        stats.seaLevelUsed = true;
      }
    }
  }

  for (const body of water) {
    const inside = rasterisePolygon(grid, body);
    if (inside.length === 0) continue;
    // A low percentile rather than the mean: the surface should sit at the
    // water's edge, not partway up the banks that the polygon inevitably clips.
    const level = percentile(inside.map((i) => grid.data[i]), 0.2);
    for (const i of inside) {
      waterMask[i] = 1;
      waterLevel[i] = level;
    }
  }

  // --- Ripples follow the shore, the way water is drawn on a printed map.
  //     Distance is measured inward from the bank, so the bands are concentric
  //     with the coastline rather than being a flat diagonal hatch.
  const shoreDistance = settings.waveAmplitudeMm > 0
    ? distanceFromEdge(waterMask, W, H)
    : null;

  const dropM = settings.waterDropMm * vertical;
  // Ripples must never crest above the shoreline, or water spills onto the land.
  const waveM = Math.min(settings.waveAmplitudeMm, settings.waterDropMm * 0.8) * vertical;

  for (let i = 0; i < cells; i++) {
    if (!waterMask[i]) continue;
    let z = waterLevel[i] - dropM;
    if (shoreDistance) {
      const mm = shoreDistance[i] * cellMm;
      // Ripples fade out at the bank so the shoreline itself stays clean.
      const fade = Math.min(1, mm / Math.max(0.001, settings.waveSpacingMm));
      z += waveM * fade * Math.sin((2 * Math.PI * mm) / settings.waveSpacingMm);
    }
    data[i] = z;
    classes[i] = WATER;
    stats.waterCells++;
  }

  // --- Roads, as grooves. Coverage is a distance field so the groove walls
  //     taper instead of stair-stepping across the raster.
  if (roads.length > 0 && settings.roadDepthMm > 0) {
    const coverage = new Float32Array(cells);
    const cellMetres = metresPerCell(grid);
    /**
     * A groove narrower than one raster cell cannot reach full depth: no cell
     * centre ever falls close enough to the centreline, so the road comes out
     * as a shallow smudge that will not survive the nozzle. Floor the radius at
     * one cell so every road has a properly cut core, whatever the resolution.
     */
    const minHalfWidthM = Math.max((settings.minRoadWidthMm / 2) / scale.mmPerMeter, cellMetres);

    for (const road of roads) {
      const halfWidthM = Math.max(road.widthM / 2, minHalfWidthM);
      stats.roadSegments += Math.max(0, road.line.length - 1);
      strokePolyline(grid, road.line, halfWidthM, cellMetres, coverage);
    }

    stats.effectiveMinRoadMm = Math.max(settings.minRoadWidthMm, 2 * cellMetres * scale.mmPerMeter);

    const depthM = settings.roadDepthMm * vertical;
    for (let i = 0; i < cells; i++) {
      if (coverage[i] <= 0) continue;
      if (waterMask[i]) continue;              // bridges are not worth the complexity
      data[i] -= depthM * coverage[i];
      if (coverage[i] > 0.5) {
        classes[i] = ROAD;
        stats.roadCells++;
      }
    }
  }

  let minM = Infinity, maxM = -Infinity;
  for (let i = 0; i < cells; i++) {
    if (data[i] < minM) minM = data[i];
    if (data[i] > maxM) maxM = data[i];
  }

  return { grid: { ...grid, data, minM, maxM }, classes, stats };
}

/* ---- Raster helpers ---- */

/** Grid column/row for a coordinate. Rows are spaced in Mercator Y, not latitude. */
function toGrid(grid: HeightGrid, lon: number, lat: number): [number, number] {
  const { west, east, north, south } = grid.bbox;
  const yTop = latToMercY(north);
  const yBottom = latToMercY(south);
  return [
    ((lon - west) / (east - west)) * (grid.width - 1),
    ((latToMercY(lat) - yTop) / (yBottom - yTop)) * (grid.height - 1),
  ];
}

/**
 * Even-odd scanline fill. Holes fall out of the rule for free, so inner rings
 * just get appended to the edge list.
 */
function rasterisePolygon(grid: HeightGrid, body: WaterInput): number[] {
  const rings = [body.ring, ...(body.holes ?? [])];
  const edges: Array<[number, number, number, number]> = [];
  let minY = Infinity, maxY = -Infinity;

  for (const ring of rings) {
    const pts = ring.map(([lon, lat]) => toGrid(grid, lon, lat));
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [x0, y0] = pts[j];
      const [x1, y1] = pts[i];
      if (y0 === y1) continue;
      edges.push([x0, y0, x1, y1]);
      minY = Math.min(minY, y0, y1);
      maxY = Math.max(maxY, y0, y1);
    }
  }
  if (edges.length === 0) return [];

  const out: number[] = [];
  const yStart = Math.max(0, Math.ceil(minY));
  const yEnd = Math.min(grid.height - 1, Math.floor(maxY));
  const crossings: number[] = [];

  for (let y = yStart; y <= yEnd; y++) {
    const scan = y + 0.5;
    crossings.length = 0;
    for (const [x0, y0, x1, y1] of edges) {
      if ((y0 <= scan && y1 > scan) || (y1 <= scan && y0 > scan)) {
        crossings.push(x0 + ((scan - y0) / (y1 - y0)) * (x1 - x0));
      }
    }
    if (crossings.length < 2) continue;
    crossings.sort((a, b) => a - b);

    for (let k = 0; k + 1 < crossings.length; k += 2) {
      const from = Math.max(0, Math.ceil(crossings[k] - 0.5));
      const to = Math.min(grid.width - 1, Math.floor(crossings[k + 1] - 0.5));
      for (let x = from; x <= to; x++) out.push(y * grid.width + x);
    }
  }
  return out;
}

/**
 * Accumulates road coverage along a polyline.
 *
 * Only the cells within reach of each segment are visited, so cost scales with
 * the painted area rather than with grid size times segment count.
 */
function strokePolyline(
  grid: HeightGrid, line: number[][], halfWidthM: number,
  metresPerCell: number, coverage: Float32Array,
): void {
  const { width: W, height: H } = grid;
  const radius = halfWidthM / metresPerCell;
  // Taper over a fraction of the width so the groove wall is a ramp rather than
  // a cliff, which is both nicer to print and far less aliased on the raster.
  const feather = Math.max(0.5, radius * 0.35);

  const pts = line.map(([lon, lat]) => toGrid(grid, lon, lat));

  for (let s = 0; s + 1 < pts.length; s++) {
    const [ax, ay] = pts[s];
    const [bx, by] = pts[s + 1];

    const loX = Math.max(0, Math.floor(Math.min(ax, bx) - radius - 1));
    const hiX = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + radius + 1));
    const loY = Math.max(0, Math.floor(Math.min(ay, by) - radius - 1));
    const hiY = Math.min(H - 1, Math.ceil(Math.max(ay, by) + radius + 1));
    if (loX > hiX || loY > hiY) continue;

    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;

    for (let y = loY; y <= hiY; y++) {
      for (let x = loX; x <= hiX; x++) {
        const px = x - ax, py = y - ay;
        const t = lenSq > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq)) : 0;
        const d = Math.hypot(px - t * dx, py - t * dy);
        const c = Math.max(0, Math.min(1, (radius - d) / feather));
        if (c > 0) {
          const i = y * W + x;
          if (c > coverage[i]) coverage[i] = c;
        }
      }
    }
  }
}

/** Ground metres spanned by one grid cell horizontally. */
export function metresPerCell(grid: HeightGrid): number {
  const midLat = (grid.bbox.north + grid.bbox.south) / 2;
  const rad = (midLat * Math.PI) / 180;
  const metresPerDegLon = 111412.84 * Math.cos(rad) - 93.5 * Math.cos(3 * rad);
  const groundWidthM = (grid.bbox.east - grid.bbox.west) * metresPerDegLon;
  return groundWidthM / Math.max(1, grid.width - 1);
}

/**
 * Chamfer distance transform: for every set cell, roughly how far it is to the
 * nearest unset cell, in cell units. Two sweeps, linear in the grid.
 */
function distanceFromEdge(mask: Uint8Array, W: number, H: number): Float32Array {
  const D = 1, DIAG = Math.SQRT2;
  const dist = new Float32Array(W * H);
  const BIG = 1e9;

  for (let i = 0; i < dist.length; i++) dist[i] = mask[i] ? BIG : 0;

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (dist[i] === 0) continue;
      let best = dist[i];
      if (y > 0) best = Math.min(best, dist[i - W] + D);
      if (x > 0) best = Math.min(best, dist[i - 1] + D);
      if (y > 0 && x > 0) best = Math.min(best, dist[i - W - 1] + DIAG);
      if (y > 0 && x < W - 1) best = Math.min(best, dist[i - W + 1] + DIAG);
      dist[i] = best;
    }
  }

  for (let y = H - 1; y >= 0; y--) {
    for (let x = W - 1; x >= 0; x--) {
      const i = y * W + x;
      if (dist[i] === 0) continue;
      let best = dist[i];
      if (y < H - 1) best = Math.min(best, dist[i + W] + D);
      if (x < W - 1) best = Math.min(best, dist[i + 1] + D);
      if (y < H - 1 && x < W - 1) best = Math.min(best, dist[i + W + 1] + DIAG);
      if (y < H - 1 && x > 0) best = Math.min(best, dist[i + W - 1] + DIAG);
      dist[i] = best;
    }
  }
  return dist;
}

function percentile(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}
