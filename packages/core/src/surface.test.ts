import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SPEC } from '@street-print/spec';
import {
  applySurfaceLayers, EMPTY_SURFACE_INPUT, LAND, WATER, ROAD, RAIL, GREEN, metresPerCell,
} from './surface.ts';
import { buildTerrainSolid, type HeightGrid } from './terrain.ts';
import { validateMesh, isPrintable } from './validate.ts';
import { makeFrame } from './frame.ts';

const bbox = { west: -122.35, south: 47.60, east: -122.33, north: 47.615 };
const W = 64, H = 64;

/** Flat land at 20 m, with the western third at -5 m so there is a sea to find. */
function coastGrid(): HeightGrid {
  const data = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) data[j * W + i] = i < W / 3 ? -5 : 20;
  }
  return { width: W, height: H, data, minM: -5, maxM: 20, bbox };
}

const print = { ...DEFAULT_SPEC.print, sizeMm: 150, zExaggeration: 2 };
const scaleOf = (g: HeightGrid) => {
  const f = makeFrame(g.bbox, g.minM, g.maxM, print);
  return { mmPerMeter: f.mmPerMeter, zExaggeration: f.zExaggeration, widthMm: f.widthMm };
};

const settings = {
  seaLevelM: 0, waterDropMm: 1, waveAmplitudeMm: 0.2, waveSpacingMm: 3,
  roadDepthMm: 0.5, minRoadWidthMm: 1, railDepthMm: 0.7, pavedDepthMm: 0.25,
  greenDepthMm: 0.2, bridgeClearanceMm: 0.4,
  contourIntervalM: 0, contourDepthMm: 0.3, contourWidthMm: 0.6,
};

/** Convenience so each test only names the layers it cares about. */
const layers = (over: Partial<typeof EMPTY_SURFACE_INPUT> = {}) => ({ ...EMPTY_SURFACE_INPUT, ...over });

/** A lon/lat point at fractional grid position (u, v) across the bbox. */
const at = (u: number, v: number): number[] => [
  bbox.west + (bbox.east - bbox.west) * u,
  bbox.north - (bbox.north - bbox.south) * v,
];

test('sea is found from elevation and recessed below the shore', () => {
  const g = coastGrid();
  const r = applySurfaceLayers(g, scaleOf(g), layers(), settings);

  assert.ok(r.stats.seaLevelUsed);
  assert.ok(r.stats.waterCells > 0.3 * W * H, `expected ~a third water, got ${r.stats.waterCells}`);

  const row = Math.floor(H / 2);
  const seaZ = r.grid.data[row * W + 2];
  const landZ = r.grid.data[row * W + W - 2];
  assert.ok(seaZ < 0, `sea at ${seaZ} should be below zero`);
  assert.ok(landZ > seaZ, 'land must sit above water');
  assert.equal(r.classes[row * W + 2], WATER);
  assert.equal(r.classes[row * W + W - 2], LAND);
});

test('ripples stay within their amplitude and never crest above the shoreline', () => {
  const g = coastGrid();
  const scale = scaleOf(g);
  const r = applySurfaceLayers(g, scale, layers(), settings);

  const vertical = 1 / (scale.mmPerMeter * scale.zExaggeration);
  const surfaceLevel = 0;                    // sea level
  const dropM = settings.waterDropMm * vertical;

  let highest = -Infinity, lowest = Infinity;
  for (let i = 0; i < r.classes.length; i++) {
    if (r.classes[i] !== WATER) continue;
    highest = Math.max(highest, r.grid.data[i]);
    lowest = Math.min(lowest, r.grid.data[i]);
  }
  assert.ok(highest < surfaceLevel, `water crested to ${highest}, above the shoreline`);
  assert.ok(highest > lowest, 'ripples should produce some variation');

  const amplitudeMm = ((highest - lowest) / vertical) / 2;
  assert.ok(amplitudeMm <= settings.waveAmplitudeMm + 1e-6,
    `ripple amplitude ${amplitudeMm} exceeds the ${settings.waveAmplitudeMm} requested`);
  void dropM;
});

test('an amplitude larger than the drop is clamped rather than flooding the land', () => {
  const g = coastGrid();
  const r = applySurfaceLayers(g, scaleOf(g), layers(),
    { ...settings, waterDropMm: 0.3, waveAmplitudeMm: 2 });

  for (let i = 0; i < r.classes.length; i++) {
    if (r.classes[i] === WATER) assert.ok(r.grid.data[i] < 0, 'water must stay below the shore');
  }
});

test('an inland lake polygon flattens to its own level', () => {
  const g: HeightGrid = {
    width: W, height: H, bbox, minM: 100, maxM: 140,
    // A bowl, so the lake polygon covers ground at varying heights.
    data: Float32Array.from({ length: W * H }, (_, k) => {
      const x = (k % W) / W - 0.5, y = Math.floor(k / W) / H - 0.5;
      return 100 + 160 * (x * x + y * y);
    }),
  };
  const lake = { ring: [at(0.35, 0.35), at(0.65, 0.35), at(0.65, 0.65), at(0.35, 0.65)] };
  const r = applySurfaceLayers(g, scaleOf(g), layers({ waterAreas: [lake] }),
    { ...settings, seaLevelM: null, waveAmplitudeMm: 0 });

  const levels: number[] = [];
  for (let i = 0; i < r.classes.length; i++) if (r.classes[i] === WATER) levels.push(r.grid.data[i]);
  assert.ok(levels.length > 100, `lake should cover many cells, got ${levels.length}`);
  const spread = Math.max(...levels) - Math.min(...levels);
  assert.ok(spread < 1e-3, `lake surface should be flat, spread was ${spread}`);
});

test('roads carve grooves of the requested depth', () => {
  const g = coastGrid();
  const scale = scaleOf(g);
  const road = { line: [at(0.5, 0.05), at(0.5, 0.95)], widthM: 40 };
  const r = applySurfaceLayers(g, scale, layers({ roads: [road] }), { ...settings, seaLevelM: null });

  assert.ok(r.stats.roadCells > 0, 'road should mark some cells');

  const row = Math.floor(H / 2);
  let grooveZ = Infinity;
  for (let x = 0; x < W; x++) {
    if (r.classes[row * W + x] === ROAD) grooveZ = Math.min(grooveZ, r.grid.data[row * W + x]);
  }
  // Compare against untouched land on the same plateau, not the low strip.
  const flatZ = r.grid.data[row * W + (W - 5)];
  assert.equal(r.classes[row * W + (W - 5)], LAND, 'reference cell must be plain land');
  const depthMm = (flatZ - grooveZ) * scale.mmPerMeter * scale.zExaggeration;
  assert.ok(Math.abs(depthMm - settings.roadDepthMm) < 0.02,
    `groove was ${depthMm.toFixed(3)} mm, expected ${settings.roadDepthMm}`);
});

test('with bridges off, a road stops at the water', () => {
  const g = coastGrid();
  const road = { line: [at(0.02, 0.5), at(0.98, 0.5)], widthM: 40 };
  const withRoad = applySurfaceLayers(g, scaleOf(g), layers({ roads: [road] }),
    { ...settings, bridgeClearanceMm: 0 });
  const noRoad = applySurfaceLayers(g, scaleOf(g), layers(),
    { ...settings, bridgeClearanceMm: 0 });

  const row = Math.floor(H / 2);
  for (let x = 0; x < W / 4; x++) {
    const i = row * W + x;
    assert.equal(withRoad.classes[i], WATER, 'water wins over road');
    assert.equal(withRoad.grid.data[i], noRoad.grid.data[i], 'water surface must be untouched');
  }
});

test('with bridges on, a road carries across the water', () => {
  const g = coastGrid();
  const scale = scaleOf(g);
  const road = { line: [at(0.02, 0.5), at(0.98, 0.5)], widthM: 40 };
  const r = applySurfaceLayers(g, scale, layers({ roads: [road] }),
    { ...settings, bridgeClearanceMm: 0.5 });

  const row = Math.floor(H / 2);
  const crossing: number[] = [];
  for (let x = 2; x < W / 4; x++) if (r.classes[row * W + x] === ROAD) crossing.push(row * W + x);
  assert.ok(crossing.length > 5, `expected a crossing over the sea, got ${crossing.length} cells`);
  assert.ok(r.stats.bridgeCells > 0);

  // The deck rides above the water it spans, and stays level.
  const deck = crossing.map((i) => r.grid.data[i]);
  const water = r.grid.data[(row + 6) * W + 4];      // open water away from the road
  assert.ok(Math.min(...deck) > water, 'the deck must sit above the water surface');
  assert.ok(Math.max(...deck) - Math.min(...deck) < 1e-6, 'the deck should be level');

  const clearanceMm = (deck[0] - 0) * scale.mmPerMeter * scale.zExaggeration;
  assert.ok(Math.abs(clearanceMm - 0.5) < 0.02, `clearance was ${clearanceMm.toFixed(3)} mm`);
});

test('contours are engraved at constant width whatever the slope', () => {
  // Two ramps side by side, one four times as steep as the other.
  const data = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      data[j * W + i] = i < W / 2 ? 100 + i * 2 : 100 + (W / 2) * 2 + (i - W / 2) * 8;
    }
  }
  const g: HeightGrid = { width: W, height: H, data, minM: 100, maxM: data[W - 1], bbox };
  const r = applySurfaceLayers(g, scaleOf(g), layers(), {
    ...settings, seaLevelM: null,
    contourIntervalM: 20, contourDepthMm: 0.3, contourWidthMm: 0.8,
  });

  const row = Math.floor(H / 2);
  const cut = (from: number, to: number) => {
    let n = 0;
    for (let x = from; x < to; x++) if (r.grid.data[row * W + x] < g.data[row * W + x] - 1e-9) n++;
    return n;
  };
  const gentle = cut(2, W / 2 - 2);
  const steep = cut(W / 2 + 2, W - 2);
  assert.ok(gentle > 0 && steep > 0, `expected contours on both ramps, got ${gentle} and ${steep}`);

  // The steep side climbs four times as fast, so it crosses four times as many
  // contours -- but each engraved line should be about the same width in plan.
  const gentleLines = Math.round(((W / 2) * 2) / 20);
  const steepLines = Math.round(((W / 2) * 8) / 20);
  const gentleWidth = gentle / gentleLines;
  const steepWidth = steep / steepLines;
  assert.ok(Math.abs(gentleWidth - steepWidth) / gentleWidth < 0.5,
    `line widths diverge: ${gentleWidth.toFixed(2)} vs ${steepWidth.toFixed(2)} cells`);
});

test('flat ground gets no contours', () => {
  const g: HeightGrid = {
    width: W, height: H, data: new Float32Array(W * H).fill(200),
    minM: 200, maxM: 200, bbox,
  };
  const r = applySurfaceLayers(g, scaleOf(g), layers(), {
    ...settings, seaLevelM: null, contourIntervalM: 20,
  });
  assert.equal(r.stats.contourCells, 0);
});

test('green space is carved and classed', () => {
  const g = coastGrid();
  const park = { ring: [at(0.5, 0.3), at(0.8, 0.3), at(0.8, 0.7), at(0.5, 0.7)] };
  const r = applySurfaceLayers(g, scaleOf(g), layers({ greenAreas: [park] }), settings);
  assert.ok(r.stats.greenCells > 50, `expected a park, got ${r.stats.greenCells} cells`);
  const row = Math.floor(H / 2);
  const inside = row * W + Math.floor(W * 0.65);
  assert.equal(r.classes[inside], GREEN);
  assert.ok(r.grid.data[inside] < g.data[inside], 'the park should be recessed');
});

test('a carved grid still builds a printable solid', () => {
  const g = coastGrid();
  const road = { line: [at(0.4, 0.05), at(0.6, 0.5), at(0.4, 0.95)], widthM: 30 };
  const lake = { ring: [at(0.7, 0.6), at(0.9, 0.6), at(0.9, 0.85), at(0.7, 0.85)] };
  const r = applySurfaceLayers(g, scaleOf(g), layers({ waterAreas: [lake], roads: [road] }), settings);

  const { mesh, vertexClasses } = buildTerrainSolid(r.grid, print, r.classes);
  const report = validateMesh(mesh);
  assert.ok(isPrintable(report),
    `boundary=${report.boundaryEdges} nonManifold=${report.nonManifoldEdges} outward=${report.outwardNormals}`);
  assert.equal(vertexClasses?.length, mesh.positions.length / 3);
});

test('cell size matches the ground extent', () => {
  const g = coastGrid();
  const perCell = metresPerCell(g);
  // The bbox is 0.02 deg of longitude at ~47.6N, about 1500 m across 63 gaps.
  assert.ok(perCell > 20 && perCell < 27, `got ${perCell} m per cell`);
});

test('layers are inert when nothing is supplied', () => {
  const g = coastGrid();
  const r = applySurfaceLayers(g, scaleOf(g), layers(), { ...settings, seaLevelM: null });
  assert.equal(r.stats.waterCells, 0);
  assert.equal(r.stats.roadCells, 0);
  for (let i = 0; i < r.grid.data.length; i++) assert.equal(r.grid.data[i], g.data[i]);
});
