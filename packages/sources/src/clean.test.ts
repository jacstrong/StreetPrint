import { test } from 'node:test';
import assert from 'node:assert/strict';
import { despikeGrid } from './clean.ts';

/** Smooth synthetic terrain: a broad dome, which is what real terrain looks like. */
function dome(W: number, H: number, peak: number): Float32Array {
  const d = new Float32Array(W * H);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const dx = (i / (W - 1)) * 2 - 1, dy = (j / (H - 1)) * 2 - 1;
      d[j * W + i] = peak * Math.max(0, 1 - Math.hypot(dx, dy));
    }
  }
  return d;
}

test('leaves clean terrain untouched', () => {
  const W = 64, H = 64;
  const d = dome(W, H, 3000);
  const before = Float32Array.from(d);
  const r = despikeGrid(d, W, H);
  assert.equal(r.repaired, 0);
  for (let i = 0; i < d.length; i++) assert.equal(d[i], before[i]);
});

test('removes the Terrarium-style deep spikes seen over Seattle', () => {
  const W = 64, H = 64;
  const d = dome(W, H, 100);
  // The real failure mode: a short run of very negative samples at a corner.
  for (const k of [0, 1, 2, W, W + 1, 5 * W + 3]) d[k] = -16432;
  const r = despikeGrid(d, W, H);
  assert.equal(r.repaired, 6);
  assert.ok(r.minM > -10, `min ${r.minM} should be back in range`);
  assert.ok(r.maxM <= 100.001);
});

test('keeps a genuine summit, which is a local extreme but continuous', () => {
  const W = 64, H = 64;
  const d = dome(W, H, 4400);
  const peakIdx = 32 * W + 32;
  const peak = d[peakIdx];
  const r = despikeGrid(d, W, H);
  assert.equal(r.repaired, 0);
  assert.equal(d[peakIdx], peak);
  assert.ok(Math.abs(r.maxM - peak) < 1e-3);
});

test('keeps legitimate bathymetry next to land', () => {
  const W = 64, H = 64;
  const d = new Float32Array(W * H);
  // A shelf sloping from +200 m down to -900 m: steep, but continuous.
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) d[j * W + i] = 200 - (i / (W - 1)) * 1100;
  }
  const r = despikeGrid(d, W, H);
  assert.equal(r.repaired, 0);
  assert.ok(r.minM < -890 && r.maxM > 190);
});

test('survives a grid that is entirely garbage', () => {
  const W = 8, H = 8;
  const d = new Float32Array(W * H).fill(-99999);
  const r = despikeGrid(d, W, H);
  assert.equal(r.repaired, W * H);
  assert.ok(Number.isFinite(r.minM) && Number.isFinite(r.maxM));
});
