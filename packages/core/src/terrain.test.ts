import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SPEC } from '@street-print/spec';
import { buildTerrainSolid, type HeightGrid } from './terrain.ts';
import { validateMesh, isPrintable } from './validate.ts';
import { exportStl } from './export/stl.ts';
import { exportThreeMf } from './export/threemf.ts';
import { groundExtent, zoomForSampling } from './geo.ts';
import { lonLatToMm, scaleDenominator } from './frame.ts';

const bbox = { west: -122.345, south: 47.6, east: -122.325, north: 47.615 };

function syntheticGrid(W: number, H: number, relief = 200): HeightGrid {
  const data = new Float32Array(W * H);
  let minM = Infinity, maxM = -Infinity;
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      // A ridge plus a bump: exercises interior slopes and edge variation.
      const v = relief * (Math.sin((i / W) * Math.PI * 3) * 0.5 + Math.cos((j / H) * Math.PI * 2) * 0.5);
      data[j * W + i] = v;
      if (v < minM) minM = v;
      if (v > maxM) maxM = v;
    }
  }
  return { width: W, height: H, data, minM, maxM, bbox };
}

test('terrain solid is watertight, manifold and outward-facing', () => {
  for (const [W, H] of [[2, 2], [3, 5], [16, 16], [64, 41]] as const) {
    const { mesh } = buildTerrainSolid(syntheticGrid(W, H), DEFAULT_SPEC.print);
    const r = validateMesh(mesh);
    assert.ok(r.watertight, `${W}x${H}: ${r.boundaryEdges} boundary edges`);
    assert.ok(r.manifold, `${W}x${H}: ${r.nonManifoldEdges} non-manifold edges`);
    assert.ok(r.consistentWinding, `${W}x${H}: ${r.reversedEdges} reversed edges`);
    assert.ok(r.outwardNormals, `${W}x${H}: normals point inward`);
    assert.equal(r.degenerateTriangles, 0);
    assert.ok(isPrintable(r));
  }
});

test('triangle count matches the expected topology', () => {
  const W = 20, H = 12;
  const { mesh } = buildTerrainSolid(syntheticGrid(W, H), DEFAULT_SPEC.print);
  const ring = 2 * W + 2 * H - 4;
  const expected = (W - 1) * (H - 1) * 2  // top
    + ring * 2                            // skirt
    + ring;                               // bottom fan from a centre vertex
  assert.equal(mesh.indices.length / 3, expected);
});

test('volume is at least the base slab and less than the bounding box', () => {
  const grid = syntheticGrid(40, 40);
  const { mesh, frame } = buildTerrainSolid(grid, DEFAULT_SPEC.print);
  const r = validateMesh(mesh);
  const slab = frame.widthMm * frame.heightMm * frame.baseThicknessMm;
  const box = frame.widthMm * frame.heightMm * (frame.baseThicknessMm +
    (frame.maxElevM - frame.minElevM) * frame.mmPerMeter * frame.zExaggeration);
  assert.ok(r.volumeMm3 > slab, `volume ${r.volumeMm3} should exceed slab ${slab}`);
  assert.ok(r.volumeMm3 < box, `volume ${r.volumeMm3} should be under box ${box}`);
});

test('model preserves true ground aspect, not screen aspect', () => {
  // 0.020 deg lon x 0.015 deg lat at 47N: Mercator makes this look nearly square,
  // but on the ground the E-W span is much shorter than the naive ratio implies.
  const g = groundExtent(bbox);
  const naive = (bbox.east - bbox.west) / (bbox.north - bbox.south);
  assert.ok(g.aspect < naive * 0.75, `aspect ${g.aspect} vs naive ${naive}`);

  const { frame } = buildTerrainSolid(syntheticGrid(16, 16), DEFAULT_SPEC.print);
  assert.ok(Math.abs(frame.widthMm / frame.heightMm - g.aspect) < 1e-6);
  assert.ok(Math.max(frame.widthMm, frame.heightMm) - DEFAULT_SPEC.print.sizeMm < 1e-6);
});

test('scale denominator and geo mapping are self-consistent', () => {
  const { frame } = buildTerrainSolid(syntheticGrid(16, 16), DEFAULT_SPEC.print);
  const [x0] = lonLatToMm(frame, bbox.west, frame.centerLat);
  const [x1] = lonLatToMm(frame, bbox.east, frame.centerLat);
  assert.ok(Math.abs((x1 - x0) - frame.widthMm) < 1e-3);
  // 1 metre of ground maps to mmPerMeter mm, so 1:N with N = 1000/mmPerMeter.
  assert.ok(Math.abs(scaleDenominator(frame) * frame.mmPerMeter - 1000) < 1e-6);
});

test('zoom selection rises with requested detail', () => {
  assert.ok(zoomForSampling(bbox, 512) > zoomForSampling(bbox, 64));
  assert.ok(zoomForSampling(bbox, 1e9) <= 15);
});

test('STL and 3MF encode the right triangle count', () => {
  const { mesh } = buildTerrainSolid(syntheticGrid(24, 24), DEFAULT_SPEC.print);
  const tris = mesh.indices.length / 3;

  const stl = exportStl(mesh);
  assert.equal(stl.byteLength, 84 + tris * 50);
  assert.equal(new DataView(stl.buffer, stl.byteOffset).getUint32(80, true), tris);

  const mf = exportThreeMf([{ name: 'terrain', mesh }]);
  assert.equal(mf[0], 0x50);  // 'P' -- a real zip
  assert.equal(mf[1], 0x4b);
  assert.ok(mf.byteLength > 1000);
});
