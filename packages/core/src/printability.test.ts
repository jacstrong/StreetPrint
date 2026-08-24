import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SPEC } from '@street-print/spec';
import { DEFAULT_JOB, estimateJob } from './printability.ts';

const print = DEFAULT_SPEC.print;

/** A 100 mm cube: 1,000,000 mm3 of volume and 60,000 mm2 of surface. */
const cube = { volume: 1e6, area: 6e4, height: 100 };

test('a hollow-walled model uses far less than its solid volume', () => {
  const e = estimateJob(cube.volume, cube.area, cube.height, print, DEFAULT_JOB);
  assert.ok(e.fillFraction > 0.1 && e.fillFraction < 0.7,
    `fill fraction ${e.fillFraction.toFixed(3)} should be well under solid`);
  assert.ok(e.massG > 0 && e.massG < 1240, 'must be lighter than a solid PLA cube');
});

test('shell dominates for a crinkled model, infill for a blocky one', () => {
  // Same volume, ten times the surface area: terrain against a brick.
  const blocky = estimateJob(cube.volume, cube.area, cube.height, print, DEFAULT_JOB);
  const crinkled = estimateJob(cube.volume, cube.area * 8, cube.height, print, DEFAULT_JOB);
  assert.ok(crinkled.fillFraction > blocky.fillFraction,
    'more surface for the same volume means more material');
  assert.ok(crinkled.massG > blocky.massG);
});

test('shell volume can never exceed the model itself', () => {
  // Absurd surface area for the volume, as a very thin sheet would have.
  const e = estimateJob(1000, 1e7, 10, print, DEFAULT_JOB);
  assert.ok(e.fillFraction <= 1.0000001, `fill fraction ran away to ${e.fillFraction}`);
  assert.ok(e.extrudedCm3 <= 1000 / 1000 + 1e-9);
});

test('more infill costs more time and filament', () => {
  const light = estimateJob(cube.volume, cube.area, cube.height, print, { ...DEFAULT_JOB, infill: 0.1 });
  const heavy = estimateJob(cube.volume, cube.area, cube.height, print, { ...DEFAULT_JOB, infill: 0.6 });
  assert.ok(heavy.massG > light.massG);
  assert.ok(heavy.hours > light.hours);
  assert.ok(heavy.cost > light.cost);
});

test('a coarser layer height prints faster', () => {
  const fine = estimateJob(cube.volume, cube.area, cube.height, print, { ...DEFAULT_JOB, layerHeightMm: 0.12 });
  const coarse = estimateJob(cube.volume, cube.area, cube.height, print, { ...DEFAULT_JOB, layerHeightMm: 0.28 });
  assert.ok(coarse.hours < fine.hours, `${coarse.hours} should beat ${fine.hours}`);
  assert.ok(coarse.layers < fine.layers);
  // Same material either way: layer height changes speed, not volume.
  assert.ok(Math.abs(coarse.massG - fine.massG) < 1e-6);
});

test('filament length matches the extruded volume', () => {
  const e = estimateJob(cube.volume, cube.area, cube.height, print, DEFAULT_JOB);
  const area = Math.PI * (DEFAULT_JOB.filamentDiameterMm / 2) ** 2;
  assert.ok(Math.abs(e.filamentM - (e.extrudedCm3 * 1000) / area / 1000) < 1e-9);
});

test('cost follows mass and the filament price', () => {
  const e = estimateJob(cube.volume, cube.area, cube.height, print, DEFAULT_JOB);
  assert.ok(Math.abs(e.cost - (e.massG / 1000) * DEFAULT_JOB.filamentPricePerKg) < 1e-9);
  const pricey = estimateJob(cube.volume, cube.area, cube.height, print,
    { ...DEFAULT_JOB, filamentPricePerKg: 48 });
  assert.ok(Math.abs(pricey.cost - e.cost * 2) < 1e-6);
});

test('an empty model estimates nothing rather than dividing by zero', () => {
  const e = estimateJob(0, 0, 0, print, DEFAULT_JOB);
  assert.equal(e.fillFraction, 0);
  assert.ok(Number.isFinite(e.hours) && e.hours >= 0);
  assert.equal(e.massG, 0);
});
