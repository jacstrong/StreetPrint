/** End-to-end smoke test against live data. Writes real files to out/. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { makeSpec } from '@street-print/spec';
import { buildModel, exportModel } from '@street-print/pipeline';
import { isPrintable } from '@street-print/core';

const PLACES = [
  { label: 'Mount Rainier', bbox: { west: -121.85, south: 46.78, east: -121.65, north: 46.90 }, zExaggeration: 1 },
  { label: 'Downtown Seattle', bbox: { west: -122.345, south: 47.598, east: -122.325, north: 47.615 }, zExaggeration: 2 },
  { label: 'Grand Canyon', bbox: { west: -112.20, south: 36.03, east: -112.02, north: 36.15 }, zExaggeration: 1 },
];

mkdirSync('out', { recursive: true });

for (const place of PLACES) {
  const spec = makeSpec(place.bbox, {
    label: place.label,
    resolution: 256,
    print: { ...makeSpec(place.bbox).print, zExaggeration: place.zExaggeration },
  });

  const t0 = Date.now();
  const result = await buildModel(spec);
  const part = result.parts[0];
  const a = result.analysis;
  const f = result.frame;

  console.log(`\n=== ${place.label} ===`);
  console.log(`  grid          ${result.grid.width}x${result.grid.height} @ ${result.grid.resolutionM.toFixed(1)} m/sample (${result.grid.repairedSamples} samples repaired)`);
  console.log(`  ground        ${(f.widthM / 1000).toFixed(2)} x ${(f.heightM / 1000).toFixed(2)} km`);
  console.log(`  elevation     ${f.minElevM.toFixed(0)} to ${f.maxElevM.toFixed(0)} m  (relief ${a.reliefM.toFixed(0)} m)`);
  console.log(`  print         ${f.widthMm.toFixed(1)} x ${f.heightMm.toFixed(1)} x ${(f.baseThicknessMm + a.reliefMm).toFixed(1)} mm`);
  console.log(`  scale         1:${Math.round(a.scale).toLocaleString()}  (${a.mmPerMeter.toFixed(4)} mm/m, ${place.zExaggeration}x vertical)`);
  console.log(`  min feature   ${a.minFeatureM.toFixed(1)} m to make a ${a.minWallMm} mm wall`);
  console.log(`  mesh          ${part.report.triangles.toLocaleString()} tris | watertight=${part.report.watertight} manifold=${part.report.manifold} outward=${part.report.outwardNormals} PRINTABLE=${isPrintable(part.report)}`);
  console.log(`  material      ${a.volumeCm3.toFixed(1)} cm3 -> ~${a.massTypicalG.toFixed(0)} g PLA`);
  console.log(`  time          ${Date.now() - t0} ms`);
  for (const w of a.warnings) console.log(`  [${w.level}] ${w.message}`);

  for (const fmt of ['stl', '3mf'] as const) {
    const file = exportModel(result, fmt);
    writeFileSync(`out/${file.filename}`, file.bytes);
    console.log(`  -> out/${file.filename} (${(file.bytes.byteLength / 1024).toFixed(0)} KB)`);
  }
}
