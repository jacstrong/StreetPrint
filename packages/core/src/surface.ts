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
export const RAIL = 4;
export const PAVED = 5;
export const GREEN = 6;

/** Classes that get their own colour and their own inlay solid. */
export const SURFACE_CLASSES = [WATER, GREEN, ROAD, RAIL, PAVED] as const;
export type SurfaceClass = typeof SURFACE_CLASSES[number];

export const CLASS_NAMES: Record<number, string> = {
  [LAND]: 'land', [WATER]: 'water', [ROAD]: 'roads',
  [SIDE]: 'side', [RAIL]: 'rail', [PAVED]: 'paved', [GREEN]: 'green',
};

export interface WaterInput {
  ring: number[][];
  holes?: number[][][];
}

export interface RoadInput {
  line: number[][];
  widthM: number;
}

/** Everything the surface stage draws, grouped by how it should be treated. */
export interface SurfaceInput {
  /** Closed water, flattened to a level: lakes, reservoirs, wide rivers. */
  waterAreas: WaterInput[];
  /** Water drawn as a centreline. Follows the ground rather than flattening. */
  waterLines: RoadInput[];
  roads: RoadInput[];
  railways: RoadInput[];
  /** Runways and taxiways. */
  pavedLines: RoadInput[];
  /** Aprons and other paved airport areas. */
  pavedAreas: WaterInput[];
  /** Parks, woods and other green space. */
  greenAreas: WaterInput[];
}

export const EMPTY_SURFACE_INPUT: SurfaceInput = {
  waterAreas: [], waterLines: [], roads: [], railways: [],
  pavedLines: [], pavedAreas: [], greenAreas: [],
};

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
  /** Depth of a railway groove. Cut deeper than roads so the two read apart. */
  railDepthMm: number;
  /** Depth of paved airport surfaces. Shallow: they are areas, not channels. */
  pavedDepthMm: number;
  /** Depth of green space. Shallow, to read as a texture rather than a hole. */
  greenDepthMm: number;
  /**
   * How far a road or railway crossing water rides above the water surface.
   *
   * A real bridge deck with a gap under it would be a sub-millimetre span at
   * these scales and would snap. A causeway is the honest representation.
   * 0 leaves crossings out entirely.
   */
  bridgeClearanceMm: number;
  /** Vertical spacing of contour lines, in real metres. 0 disables them. */
  contourIntervalM: number;
  contourDepthMm: number;
  contourWidthMm: number;
}

export interface SurfaceStats {
  waterCells: number;
  roadCells: number;
  railCells: number;
  pavedCells: number;
  greenCells: number;
  bridgeCells: number;
  contourCells: number;
  totalCells: number;
  waterPolygons: number;
  roadSegments: number;
  railSegments: number;
  seaLevelUsed: boolean;
  /** Cell spacing in printed mm -- roads narrower than ~2x this look ragged. */
  cellMm: number;
  /** Narrowest groove actually cut, in printed mm, after the one-cell floor. */
  effectiveMinRoadMm: number;
}

export interface SurfaceResult {
  grid: HeightGrid;
  /** One entry per grid cell: LAND, WATER, ROAD, RAIL or PAVED. */
  classes: Uint8Array;
  /**
   * What each cell's surface would be without its recess: the water level for
   * water, the pre-groove ground for everything else.
   *
   * This is what a coloured inlay fills up to, so its top sits flush with the
   * surrounding land instead of at the bottom of the channel.
   */
  reference: Float32Array;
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
  input: SurfaceInput,
  settings: SurfaceSettings,
): SurfaceResult {
  const { width: W, height: H } = grid;
  const cells = W * H;
  const data = Float32Array.from(grid.data);
  const reference = Float32Array.from(grid.data);
  const classes = new Uint8Array(cells);

  // Printed millimetres to real metres, for each axis.
  const vertical = 1 / (scale.mmPerMeter * scale.zExaggeration);
  const cellMm = scale.widthMm / (W - 1);

  const stats: SurfaceStats = {
    waterCells: 0, roadCells: 0, railCells: 0, pavedCells: 0,
    greenCells: 0, bridgeCells: 0, contourCells: 0, totalCells: cells,
    waterPolygons: input.waterAreas.length, roadSegments: 0, railSegments: 0,
    seaLevelUsed: false, cellMm, effectiveMinRoadMm: settings.minRoadWidthMm,
  };
  const cellMetres = metresPerCell(grid);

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

  // Linear water -- canals, streams, ditches -- is a channel cut into the
  // ground, not a body with a level. Price's canals are all centrelines, and
  // flattening a stream that runs down a valley would be plainly wrong, so
  // these follow the terrain and are simply recessed into it.
  if (input.waterLines.length > 0) {
    const stroke = strokeCoverage(grid, input.waterLines, settings.minRoadWidthMm, scale, cellMetres);
    for (let i = 0; i < cells; i++) {
      if (stroke[i] > 0.5) {
        waterMask[i] = 1;
        waterLevel[i] = grid.data[i];
      }
    }
  }

  for (const body of input.waterAreas) {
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
    reference[i] = waterLevel[i];
    classes[i] = WATER;
    stats.waterCells++;
  }

  stats.effectiveMinRoadMm = Math.max(settings.minRoadWidthMm, 2 * cellMetres * scale.mmPerMeter);

  // --- Contours go in first so anything else cuts across them, which is how a
  //     printed map reads: the terrain is contoured, and the map sits on it.
  if (settings.contourIntervalM > 0 && settings.contourDepthMm > 0) {
    carveContours(grid, data, reference, waterMask, classes, stats, settings, vertical, cellMm);
  }

  // --- Green space, then paved, then rail, then roads. Later layers win where
  //     they overlap, which puts a level crossing on the road rather than the
  //     track and keeps a path from cutting through the park it crosses.
  carve(input.greenAreas.length > 0 ? areaCoverage(grid, input.greenAreas) : null,
    GREEN, settings.greenDepthMm);
  carve(input.pavedAreas.length > 0 ? areaCoverage(grid, input.pavedAreas) : null,
    PAVED, settings.pavedDepthMm);
  carve(strokeOrNull(input.pavedLines), PAVED, settings.pavedDepthMm);
  carve(strokeOrNull(input.railways, (n) => { stats.railSegments += n; }), RAIL, settings.railDepthMm);
  carve(strokeOrNull(input.roads, (n) => { stats.roadSegments += n; }), ROAD, settings.roadDepthMm);

  function strokeOrNull(lines: RoadInput[], count?: (n: number) => void): Float32Array | null {
    if (lines.length === 0) return null;
    for (const l of lines) count?.(Math.max(0, l.line.length - 1));
    return strokeCoverage(grid, lines, settings.minRoadWidthMm, scale, cellMetres);
  }

  function carve(coverage: Float32Array | null, cls: number, depthMm: number): void {
    if (!coverage || depthMm <= 0) return;
    const depthM = depthMm * vertical;
    const clearanceM = settings.bridgeClearanceMm * vertical;
    const spans = (cls === ROAD || cls === RAIL) && settings.bridgeClearanceMm > 0;

    for (let i = 0; i < cells; i++) {
      if (coverage[i] <= 0) continue;

      if (waterMask[i]) {
        // A crossing carries on over the water as a causeway riding just above
        // it. A real deck with a gap beneath would be a sub-millimetre span at
        // print scale and would snap off.
        if (!spans || coverage[i] <= 0.5) continue;
        data[i] = waterLevel[i] + clearanceM;
        reference[i] = data[i];
        classes[i] = cls;
        stats.bridgeCells++;
        stats.waterCells--;
        if (cls === ROAD) stats.roadCells++; else stats.railCells++;
        continue;
      }

      // Successive layers cut from the same reference, so a road crossing a
      // taxiway does not end up twice as deep as either.
      data[i] = reference[i] - depthM * coverage[i];
      if (coverage[i] > 0.5) {
        if (classes[i] === ROAD) stats.roadCells--;
        else if (classes[i] === RAIL) stats.railCells--;
        else if (classes[i] === PAVED) stats.pavedCells--;
        else if (classes[i] === GREEN) stats.greenCells--;
        classes[i] = cls;
        if (cls === ROAD) stats.roadCells++;
        else if (cls === RAIL) stats.railCells++;
        else if (cls === GREEN) stats.greenCells++;
        else stats.pavedCells++;
      }
    }
  }

  let minM = Infinity, maxM = -Infinity;
  for (let i = 0; i < cells; i++) {
    if (data[i] < minM) minM = data[i];
    if (data[i] > maxM) maxM = data[i];
  }

  return { grid: { ...grid, data, minM, maxM }, classes, reference, stats };
}

/**
 * Rasterises a set of centrelines into a coverage field.
 *
 * A groove narrower than one raster cell cannot reach full depth: no cell centre
 * ever falls close enough to the line, so it comes out as a shallow smudge that
 * will not survive the nozzle. Flooring the radius at one cell gives every
 * feature a properly cut core, whatever the resolution.
 */
function strokeCoverage(
  grid: HeightGrid, lines: RoadInput[], minWidthMm: number,
  scale: SurfaceScale, cellMetres: number,
): Float32Array {
  const coverage = new Float32Array(grid.width * grid.height);
  const minHalfWidthM = Math.max((minWidthMm / 2) / scale.mmPerMeter, cellMetres);
  for (const item of lines) {
    strokePolyline(grid, item.line, Math.max(item.widthM / 2, minHalfWidthM), cellMetres, coverage);
  }
  return coverage;
}

/** Rasterises closed areas into a coverage field, filled solid. */
function areaCoverage(grid: HeightGrid, areas: WaterInput[]): Float32Array {
  const coverage = new Float32Array(grid.width * grid.height);
  for (const area of areas) {
    for (const i of rasterisePolygon(grid, area)) coverage[i] = 1;
  }
  return coverage;
}

/**
 * Engraves contour lines into the land.
 *
 * Width is held constant *in plan* rather than in elevation, which is the whole
 * trick: a fixed elevation band would come out hair-thin on a cliff and cover
 * whole hillsides where the ground is nearly flat. Dividing by the local
 * gradient converts an elevation difference into a horizontal distance, so every
 * contour prints the same width however steep the slope.
 *
 * Flat ground has no gradient and so gets no contours, which is correct.
 */
function carveContours(
  grid: HeightGrid, data: Float32Array, reference: Float32Array,
  waterMask: Uint8Array, classes: Uint8Array, stats: SurfaceStats,
  settings: SurfaceSettings, vertical: number, cellMm: number,
): void {
  const { width: W, height: H } = grid;
  const interval = settings.contourIntervalM;
  const halfWidthMm = settings.contourWidthMm / 2;
  const depthM = settings.contourDepthMm * vertical;
  const feather = Math.max(0.15, halfWidthMm * 0.5);

  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const k = j * W + i;
      if (waterMask[k]) continue;

      const z = grid.data[k];
      // Elevation difference to the nearest contour, in metres.
      const above = z - Math.floor(z / interval) * interval;
      const dz = Math.min(above, interval - above);

      // Local slope in metres per cell, then metres per printed millimetre.
      const dx = grid.data[j * W + Math.min(W - 1, i + 1)] - grid.data[j * W + Math.max(0, i - 1)];
      const dy = grid.data[Math.min(H - 1, j + 1) * W + i] - grid.data[Math.max(0, j - 1) * W + i];
      const perCell = Math.hypot(dx, dy) / 2;
      if (perCell < 1e-9) continue;
      const perMm = perCell / cellMm;

      const distanceMm = dz / perMm;
      const coverage = Math.max(0, Math.min(1, (halfWidthMm - distanceMm) / feather));
      if (coverage <= 0) continue;

      data[k] = reference[k] - depthM * coverage;
      if (coverage > 0.5) stats.contourCells++;
      void classes;
    }
  }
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
