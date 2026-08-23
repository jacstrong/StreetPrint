import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SPEC } from '@street-print/spec';
import { buildTerrainSolid, type HeightGrid } from './terrain.ts';
import { validateMesh } from './validate.ts';
import type { TriMesh } from './mesh.ts';

const bbox = { west: -122.345, south: 47.6, east: -122.325, north: 47.615 };

function grid(W: number, H: number): HeightGrid {
  const data = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) data[j * W + i] = 100 * Math.sin(i / 3) * Math.cos(j / 4);
  }
  let minM = Infinity, maxM = -Infinity;
  for (const v of data) { if (v < minM) minM = v; if (v > maxM) maxM = v; }
  return { width: W, height: H, data, minM, maxM, bbox };
}

const good = () => buildTerrainSolid(grid(20, 16), DEFAULT_SPEC.print).mesh;

test('baseline solid passes every check', () => {
  const r = validateMesh(good());
  assert.ok(r.watertight && r.manifold && r.consistentWinding && r.outwardNormals);
  assert.equal(r.boundaryEdges, 0);
  assert.equal(r.nonManifoldEdges, 0);
});

test('detects a hole left by a deleted triangle', () => {
  const m = good();
  const trimmed: TriMesh = { positions: m.positions, indices: m.indices.slice(0, m.indices.length - 3) };
  const r = validateMesh(trimmed);
  assert.equal(r.watertight, false);
  assert.equal(r.boundaryEdges, 3, 'a missing triangle leaves exactly three unpaired edges');
});

test('detects one flipped triangle', () => {
  const m = good();
  const indices = Uint32Array.from(m.indices);
  [indices[1], indices[2]] = [indices[2], indices[1]];
  const r = validateMesh({ positions: m.positions, indices });
  assert.equal(r.consistentWinding, false);
  assert.ok(r.nonManifoldEdges > 0 || r.reversedEdges > 0);
});

test('detects normals pointing inward', () => {
  const m = good();
  const indices = Uint32Array.from(m.indices);
  for (let i = 0; i < indices.length; i += 3) {
    [indices[i + 1], indices[i + 2]] = [indices[i + 2], indices[i + 1]];
  }
  const r = validateMesh({ positions: m.positions, indices });
  // Still a closed surface, but inside out.
  assert.equal(r.watertight, true);
  assert.equal(r.outwardNormals, false);
});

test('detects a non-manifold edge shared by three faces', () => {
  const m = good();
  const extra = Uint32Array.from([...m.indices, m.indices[0], m.indices[1], m.indices[2]]);
  const r = validateMesh({ positions: m.positions, indices: extra });
  assert.equal(r.manifold, false);
  assert.ok(r.nonManifoldEdges >= 3);
});

test('volume and area are stable under a winding flip', () => {
  const m = good();
  const a = validateMesh(m);
  const indices = Uint32Array.from(m.indices);
  for (let i = 0; i < indices.length; i += 3) {
    [indices[i + 1], indices[i + 2]] = [indices[i + 2], indices[i + 1]];
  }
  const b = validateMesh({ positions: m.positions, indices });
  assert.ok(Math.abs(a.volumeMm3 - b.volumeMm3) < 1e-6);
  assert.ok(Math.abs(a.surfaceAreaMm2 - b.surfaceAreaMm2) < 1e-6);
});

test('handles hash collisions across a large mesh', () => {
  // 400x400 exercises tens of thousands of probes; a broken table shows up here.
  const r = validateMesh(buildTerrainSolid(grid(400, 400), DEFAULT_SPEC.print).mesh);
  assert.ok(r.watertight && r.manifold && r.consistentWinding && r.outwardNormals);
});
