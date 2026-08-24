import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SPEC } from '@street-print/spec';
import { applySurfaceLayers, EMPTY_SURFACE_INPUT, WATER, ROAD, RAIL } from './surface.ts';
import { buildInlaySolids } from './inlay.ts';
import { buildTerrainSolid, type HeightGrid } from './terrain.ts';
import { makeFrame } from './frame.ts';
import { validateMesh, isPrintable } from './validate.ts';

const bbox = { west: -122.35, south: 47.60, east: -122.33, north: 47.615 };
const W = 64, H = 64;
const print = { ...DEFAULT_SPEC.print, sizeMm: 150, zExaggeration: 2 };

function coastGrid(): HeightGrid {
  const data = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) data[j * W + i] = i < W / 3 ? -5 : 20;
  }
  return { width: W, height: H, data, minM: -5, maxM: 20, bbox };
}

const settings = {
  seaLevelM: 0, waterDropMm: 1, waveAmplitudeMm: 0.2, waveSpacingMm: 3,
  roadDepthMm: 0.5, minRoadWidthMm: 1, railDepthMm: 0.7, pavedDepthMm: 0.25,
  greenDepthMm: 0.2, bridgeClearanceMm: 0.4,
  contourIntervalM: 0, contourDepthMm: 0.3, contourWidthMm: 0.6,
};

const at = (u: number, v: number): number[] => [
  bbox.west + (bbox.east - bbox.west) * u,
  bbox.north - (bbox.north - bbox.south) * v,
];

function carve(over: Partial<typeof EMPTY_SURFACE_INPUT> = {}) {
  const g = coastGrid();
  const frame = makeFrame(g.bbox, g.minM, g.maxM, print);
  const scale = { mmPerMeter: frame.mmPerMeter, zExaggeration: frame.zExaggeration, widthMm: frame.widthMm };
  const carved = applySurfaceLayers(g, scale, { ...EMPTY_SURFACE_INPUT, ...over }, settings);
  // The frame the terrain actually uses comes from the carved grid.
  const built = buildTerrainSolid(carved.grid, print, carved.classes);
  return { carved, frame: built.frame, terrain: built.mesh };
}

test('every inlay is a closed, outward-facing solid', () => {
  const { carved, frame } = carve({
    roads: [{ line: [at(0.4, 0.05), at(0.6, 0.5), at(0.4, 0.95)], widthM: 30 }],
    railways: [{ line: [at(0.55, 0.05), at(0.9, 0.95)], widthM: 12 }],
  });
  const inlays = buildInlaySolids(carved.grid, carved.reference, carved.classes, frame);

  assert.ok(inlays.length >= 3, `expected water, roads and rail, got ${inlays.map((i) => i.name)}`);
  for (const inlay of inlays) {
    const r = validateMesh(inlay.mesh);
    assert.ok(isPrintable(r),
      `${inlay.name}: boundary=${r.boundaryEdges} nonManifold=${r.nonManifoldEdges} outward=${r.outwardNormals} degenerate=${r.degenerateTriangles}`);
    assert.ok(r.volumeMm3 > 0, `${inlay.name} has no volume`);
  }
});

test('inlays cover the classes that were carved, and nothing else', () => {
  const { carved, frame } = carve({ roads: [{ line: [at(0.5, 0.05), at(0.5, 0.95)], widthM: 30 }] });
  const inlays = buildInlaySolids(carved.grid, carved.reference, carved.classes, frame);
  const names = inlays.map((i) => i.name).sort();
  assert.deepEqual(names, ['roads', 'water'], 'no rail or paved was carved');
});

test('a class with no cells produces no part', () => {
  const { carved, frame } = carve();      // sea only
  const inlays = buildInlaySolids(carved.grid, carved.reference, carved.classes, frame);
  assert.deepEqual(inlays.map((i) => i.name), ['water']);
});

test('an inlay sits inside its own groove', () => {
  const { carved, frame } = carve({ roads: [{ line: [at(0.5, 0.05), at(0.5, 0.95)], widthM: 30 }] });
  const roads = buildInlaySolids(carved.grid, carved.reference, carved.classes, frame)
    .find((i) => i.name === 'roads')!;

  let lowest = Infinity, highest = -Infinity;
  for (let i = 2; i < roads.mesh.positions.length; i += 3) {
    lowest = Math.min(lowest, roads.mesh.positions[i]);
    highest = Math.max(highest, roads.mesh.positions[i]);
  }
  // Its thickness should be the groove depth, not more.
  const thickness = highest - lowest;
  assert.ok(thickness > 0.3 && thickness < settings.roadDepthMm + 0.05,
    `road inlay is ${thickness.toFixed(3)} mm thick, expected about ${settings.roadDepthMm}`);
});

test('two disjoint patches of one class still make one valid solid', () => {
  // Both on the land side; a line over the sea would become a bridge instead.
  const { carved, frame } = carve({
    railways: [
      { line: [at(0.45, 0.2), at(0.62, 0.2)], widthM: 20 },
      { line: [at(0.75, 0.8), at(0.95, 0.8)], widthM: 20 },
    ],
  });
  const rail = buildInlaySolids(carved.grid, carved.reference, carved.classes, frame)
    .find((i) => i.name === 'rail');
  assert.ok(rail, 'expected a rail inlay');
  const r = validateMesh(rail!.mesh);
  assert.ok(isPrintable(r),
    `boundary=${r.boundaryEdges} nonManifold=${r.nonManifoldEdges} outward=${r.outwardNormals}`);
});

test('inlay nodes line up with the terrain grid', () => {
  const { carved, frame, terrain } = carve({
    roads: [{ line: [at(0.5, 0.05), at(0.5, 0.95)], widthM: 30 }],
  });
  const roads = buildInlaySolids(carved.grid, carved.reference, carved.classes, frame)
    .find((i) => i.name === 'roads')!;

  // Every inlay vertex should land on a terrain grid node in X and Y, or the
  // inlay will not seat in its groove.
  const stepX = frame.widthMm / (W - 1);
  const stepY = frame.heightMm / (H - 1);
  for (let i = 0; i < roads.mesh.positions.length; i += 3) {
    const gx = (roads.mesh.positions[i] + frame.widthMm / 2) / stepX;
    const gy = (frame.heightMm / 2 - roads.mesh.positions[i + 1]) / stepY;
    assert.ok(Math.abs(gx - Math.round(gx)) < 1e-3, `x off-grid at ${gx}`);
    assert.ok(Math.abs(gy - Math.round(gy)) < 1e-3, `y off-grid at ${gy}`);
  }
  assert.ok(terrain.indices.length > 0);
});

test('rail and roads carve to their own depths', () => {
  // Both on the land side: the western third of coastGrid is sea, and water
  // deliberately wins over any groove crossing it.
  const { carved } = carve({
    roads: [{ line: [at(0.5, 0.05), at(0.5, 0.95)], widthM: 30 }],
    railways: [{ line: [at(0.8, 0.05), at(0.8, 0.95)], widthM: 30 }],
  });
  const frame = makeFrame(bbox, -5, 20, print);
  const toMm = (m: number) => m * frame.mmPerMeter * frame.zExaggeration;

  const depthOf = (cls: number) => {
    let deepest = 0;
    for (let i = 0; i < carved.classes.length; i++) {
      if (carved.classes[i] !== cls) continue;
      deepest = Math.max(deepest, toMm(carved.reference[i] - carved.grid.data[i]));
    }
    return deepest;
  };

  assert.ok(Math.abs(depthOf(ROAD) - settings.roadDepthMm) < 0.02, `road ${depthOf(ROAD)}`);
  assert.ok(Math.abs(depthOf(RAIL) - settings.railDepthMm) < 0.02, `rail ${depthOf(RAIL)}`);
  assert.ok(depthOf(RAIL) > depthOf(ROAD), 'rail should read deeper than road');
});

test('linear water follows the ground instead of flattening to one level', () => {
  // A slope with a canal running down it: the canal must descend with the land.
  const data = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) data[j * W + i] = 100 + j * 2;
  const g: HeightGrid = { width: W, height: H, data, minM: 100, maxM: 100 + (H - 1) * 2, bbox };
  const frame = makeFrame(g.bbox, g.minM, g.maxM, print);
  const scale = { mmPerMeter: frame.mmPerMeter, zExaggeration: frame.zExaggeration, widthMm: frame.widthMm };

  const r = applySurfaceLayers(g, scale, {
    ...EMPTY_SURFACE_INPUT,
    waterLines: [{ line: [at(0.5, 0.05), at(0.5, 0.95)], widthM: 25 }],
  }, { ...settings, seaLevelM: null });

  const levels: number[] = [];
  for (let i = 0; i < r.classes.length; i++) if (r.classes[i] === WATER) levels.push(r.grid.data[i]);
  assert.ok(levels.length > 20, `canal should cover cells, got ${levels.length}`);
  assert.ok(Math.max(...levels) - Math.min(...levels) > 50,
    'a canal down a slope must descend, not sit at one level');
});


test('patches touching only at a corner stay manifold', () => {
  // The pinch case, built by hand: two blocks of one class meeting diagonally.
  // Sharing a vertex there would put four wall triangles on one vertical edge.
  const n = 8;
  const data = new Float32Array(n * n).fill(10);
  const reference = new Float32Array(n * n).fill(10.5);
  const classes = new Uint8Array(n * n);
  const mark = (i0: number, j0: number) => {
    for (let j = j0; j < j0 + 3; j++) for (let i = i0; i < i0 + 3; i++) classes[j * n + i] = ROAD;
  };
  mark(1, 1);
  mark(4, 4);          // touches the first block at exactly one node

  const g: HeightGrid = { width: n, height: n, data, minM: 10, maxM: 10.5, bbox };
  const frame = makeFrame(bbox, 10, 10.5, print);
  const parts = buildInlaySolids(g, reference, classes, frame);

  assert.equal(parts.length, 1);
  const r = validateMesh(parts[0].mesh);
  assert.equal(r.nonManifoldEdges, 0, 'the shared corner must not put four faces on one edge');
  assert.ok(isPrintable(r), `boundary=${r.boundaryEdges} outward=${r.outwardNormals}`);
});

test('a checkerboard of single cells is still manifold', () => {
  // The pathological version: every patch touches its neighbours only at
  // corners, so almost every node is a pinch.
  const n = 12;
  const data = new Float32Array(n * n).fill(10);
  const reference = new Float32Array(n * n).fill(10.4);
  const classes = new Uint8Array(n * n);
  for (let j = 0; j + 1 < n; j += 3) {
    for (let i = 0; i + 1 < n; i += 3) {
      const shift = ((i / 3) + (j / 3)) % 2 === 0 ? 0 : 1;
      for (let b = 0; b < 2; b++) {
        for (let a = 0; a < 2; a++) {
          const x = i + a + shift, y = j + b + shift;
          if (x < n && y < n) classes[y * n + x] = ROAD;
        }
      }
    }
  }

  const g: HeightGrid = { width: n, height: n, data, minM: 10, maxM: 10.4, bbox };
  const frame = makeFrame(bbox, 10, 10.4, print);
  const parts = buildInlaySolids(g, reference, classes, frame);
  if (parts.length === 0) return;            // nothing formed a full quad

  const r = validateMesh(parts[0].mesh);
  assert.ok(isPrintable(r),
    `boundary=${r.boundaryEdges} nonManifold=${r.nonManifoldEdges} outward=${r.outwardNormals}`);
});
