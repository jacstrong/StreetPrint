import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SPEC } from '@street-print/spec';
import { buildTileJoiner, DEFAULT_JOINER, joinerOutline, planTiles } from './tiling.ts';
import { validateMesh, isPrintable } from './validate.ts';

// About 15 x 11 km, which needs splitting at any sensible print size.
const big = { west: -110.90, south: 39.55, east: -110.72, north: 39.65 };
const print = { ...DEFAULT_SPEC.print, sizeMm: 400 };

test('a model that already fits is a single tile', () => {
  const plan = planTiles(big, { ...print, sizeMm: 150 }, { bedMm: 256 });
  assert.equal(plan.tiles.length, 1);
  assert.deepEqual(plan.tiles[0].mates, { north: false, south: false, east: false, west: false });
});

test('an oversized model is split to fit the bed', () => {
  const plan = planTiles(big, print, { bedMm: 180, marginMm: 10 });
  assert.ok(plan.cols > 1, `expected several columns, got ${plan.cols}`);

  for (const tile of plan.tiles) {
    assert.ok(tile.widthMm <= 160.001, `tile ${tile.label} is ${tile.widthMm} mm wide`);
    assert.ok(tile.heightMm <= 160.001, `tile ${tile.label} is ${tile.heightMm} mm tall`);
  }
  assert.equal(plan.tiles.length, plan.cols * plan.rows);
});

test('tiles cover the whole area exactly, with no gaps or overlap', () => {
  const plan = planTiles(big, print, { bedMm: 180 });

  // Every tile edge should meet its neighbour's to floating-point tolerance.
  for (const tile of plan.tiles) {
    const east = plan.tiles.find((t) => t.row === tile.row && t.col === tile.col + 1);
    if (east) assert.ok(Math.abs(tile.bbox.east - east.bbox.west) < 1e-12, 'a column seam has a gap');
    const below = plan.tiles.find((t) => t.col === tile.col && t.row === tile.row + 1);
    if (below) assert.ok(Math.abs(tile.bbox.south - below.bbox.north) < 1e-12, 'a row seam has a gap');
  }

  const west = Math.min(...plan.tiles.map((t) => t.bbox.west));
  const east = Math.max(...plan.tiles.map((t) => t.bbox.east));
  assert.ok(Math.abs(west - big.west) < 1e-12 && Math.abs(east - big.east) < 1e-12);
});

test('labels read like a map, with row A on the north edge', () => {
  const plan = planTiles(big, print, { bedMm: 180 });
  const topLeft = plan.tiles.find((t) => t.row === 0 && t.col === 0)!;
  assert.equal(topLeft.label, 'A1');
  assert.ok(topLeft.bbox.north >= Math.max(...plan.tiles.map((t) => t.bbox.north)) - 1e-12);
});

test('a joiner slab is a closed, printable solid', () => {
  const plan = planTiles(big, print, { bedMm: 180 });
  for (const tile of plan.tiles) {
    const mesh = buildTileJoiner(tile);
    assert.ok(mesh, `tile ${tile.label} should have a joiner`);
    const r = validateMesh(mesh!);
    assert.ok(isPrintable(r),
      `${tile.label}: boundary=${r.boundaryEdges} nonManifold=${r.nonManifoldEdges} outward=${r.outwardNormals} degenerate=${r.degenerateTriangles}`);
  }
});

test('a lone tile needs no joiner', () => {
  const plan = planTiles(big, { ...print, sizeMm: 150 }, { bedMm: 256 });
  assert.equal(buildTileJoiner(plan.tiles[0]), null);
});

test('tabs and notches land opposite each other', () => {
  const plan = planTiles(big, print, { bedMm: 180 });
  const left = plan.tiles.find((t) => t.row === 0 && t.col === 0)!;
  const right = plan.tiles.find((t) => t.row === 0 && t.col === 1)!;

  const hw = left.widthMm / 2;
  // Tabs stick out past the left tile's east edge; notches cut into the right
  // tile's west edge. Both are measured from the same end, so the y positions
  // of the features must agree.
  const tabYs = joinerOutline(left, DEFAULT_JOINER)
    .filter(([x]) => x > hw + 0.1).map(([, y]) => y).sort((a, b) => a - b);
  const notchYs = joinerOutline(right, DEFAULT_JOINER)
    .filter(([x]) => x > -hw + 0.1 && x < -hw + DEFAULT_JOINER.tabDepthMm + 1)
    .map(([, y]) => y).sort((a, b) => a - b);

  assert.ok(tabYs.length > 0, 'the west tile should present tabs on its east edge');
  assert.ok(notchYs.length > 0, 'the east tile should have notches on its west edge');
  assert.equal(tabYs.length, notchYs.length);
  for (let i = 0; i < tabYs.length; i++) {
    // Notches are widened by the clearance, so they bracket the tab.
    assert.ok(Math.abs(tabYs[i] - notchYs[i]) <= DEFAULT_JOINER.clearanceMm + 1e-6,
      `feature ${i}: tab at ${tabYs[i]}, notch at ${notchYs[i]}`);
  }
});

test('notches are cut wider than the tabs they receive', () => {
  const plan = planTiles(big, print, { bedMm: 180 });
  const left = plan.tiles.find((t) => t.col === 0 && t.row === 0)!;
  const right = plan.tiles.find((t) => t.col === 1 && t.row === 0)!;

  const span = (pts: Array<[number, number]>, pick: (p: [number, number]) => boolean) => {
    const ys = pts.filter(pick).map(([, y]) => y);
    return Math.max(...ys) - Math.min(...ys);
  };
  const hw = left.widthMm / 2;
  const tabSpan = span(joinerOutline(left, DEFAULT_JOINER), ([x]) => x > hw + 0.1);
  const notchSpan = span(joinerOutline(right, DEFAULT_JOINER),
    ([x]) => x > -hw + 0.1 && x < -hw + DEFAULT_JOINER.tabDepthMm + 1);
  assert.ok(notchSpan > tabSpan, `notch span ${notchSpan} must exceed tab span ${tabSpan}`);
});
