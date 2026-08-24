import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MeshBuilder } from './mesh.ts';
import { validateMesh, isPrintable } from './validate.ts';
import { emitRoof, orientedBoundingBox, roofRiseM, type Pt, type RoofShape } from './roofs.ts';

const rect = (w: number, h: number): Pt[] => [[0, 0], [w, 0], [w, h], [0, h]];

function roofMesh(ring: Pt[], shape: RoofShape, rise = 3) {
  const obb = orientedBoundingBox(ring);
  assert.ok(obb, 'expected a bounding box');
  const mb = new MeshBuilder();
  const emitted = emitRoof(mb, obb!, 10, rise, shape);
  return { emitted, mesh: mb.build(), obb: obb! };
}

for (const shape of ['gabled', 'hipped', 'pyramidal', 'skillion'] as const) {
  test(`a ${shape} roof is a closed, outward-facing solid`, () => {
    const { emitted, mesh } = roofMesh(rect(12, 8), shape);
    assert.ok(emitted);
    const r = validateMesh(mesh);
    assert.ok(isPrintable(r),
      `${shape}: boundary=${r.boundaryEdges} nonManifold=${r.nonManifoldEdges} outward=${r.outwardNormals} degenerate=${r.degenerateTriangles}`);
    assert.ok(r.volumeMm3 > 0);
  });
}

test('a flat roof emits nothing', () => {
  const { emitted, mesh } = roofMesh(rect(12, 8), 'flat');
  assert.equal(emitted, false);
  assert.equal(mesh.indices.length, 0);
});

test('a square footprint still produces a valid hip', () => {
  // halfLong === halfShort, so the ridge collapses and it must fall back to a
  // pyramid rather than emitting degenerate triangles.
  const { mesh } = roofMesh(rect(10, 10), 'hipped');
  const r = validateMesh(mesh);
  assert.ok(isPrintable(r), `degenerate=${r.degenerateTriangles} boundary=${r.boundaryEdges}`);
});

test('the bounding box finds the true long axis of a rotated footprint', () => {
  // A 20x6 rectangle rotated 30 degrees.
  const a = (30 * Math.PI) / 180;
  const rot = ([x, y]: Pt): Pt => [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
  const obb = orientedBoundingBox(rect(20, 6).map(rot))!;

  assert.ok(Math.abs(obb.halfLong - 10) < 1e-6, `halfLong ${obb.halfLong}`);
  assert.ok(Math.abs(obb.halfShort - 3) < 1e-6, `halfShort ${obb.halfShort}`);
  // The long axis should point along the rotated x direction.
  assert.ok(Math.abs(Math.abs(obb.ux) - Math.cos(a)) < 1e-6, `ux ${obb.ux}`);
});

test('the bounding box encloses every footprint vertex', () => {
  const ring: Pt[] = [[0, 0], [14, 2], [16, 9], [6, 12], [-2, 7]];
  const obb = orientedBoundingBox(ring)!;
  const vx = -obb.uy, vy = obb.ux;
  for (const [x, y] of ring) {
    const du = (x - obb.cx) * obb.ux + (y - obb.cy) * obb.uy;
    const dv = (x - obb.cx) * vx + (y - obb.cy) * vy;
    assert.ok(Math.abs(du) <= obb.halfLong + 1e-6, `point escapes along the long axis`);
    assert.ok(Math.abs(dv) <= obb.halfShort + 1e-6, `point escapes across it`);
  }
});

test('roof rise follows the pitch and the narrow dimension', () => {
  // 30 degrees over a 5 m half width.
  assert.ok(Math.abs(roofRiseM(5, null) - 5 * Math.tan(Math.PI / 6)) < 1e-6);
  // A wider building needs a taller roof to hold the same pitch.
  assert.ok(roofRiseM(9, null) > roofRiseM(4, null));
  // A tagged height wins outright.
  assert.equal(roofRiseM(5, 1.2), 1.2);
  // And nothing runs away.
  assert.ok(roofRiseM(200, null) <= 6);
});

test('roofs sit on the eaves, not through them', () => {
  const eaveZ = 10, rise = 3;
  const { mesh } = roofMesh(rect(12, 8), 'gabled', rise);
  let lowest = Infinity, highest = -Infinity;
  for (let i = 2; i < mesh.positions.length; i += 3) {
    lowest = Math.min(lowest, mesh.positions[i]);
    highest = Math.max(highest, mesh.positions[i]);
  }
  assert.equal(lowest, eaveZ);
  assert.ok(Math.abs(highest - (eaveZ + rise)) < 1e-6);
});
