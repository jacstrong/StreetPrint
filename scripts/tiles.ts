/** A model too big for one bed, split into printable pieces. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_SPEC, makeSpec } from '@street-print/spec';
import { buildTiles, exportTileBundle } from '@street-print/pipeline';
import { isPrintable } from '@street-print/core';

// Mount Rainier at 400 mm: far past any bed.
const bbox = { west: -121.85, south: 46.78, east: -121.65, north: 46.90 };
const spec = makeSpec(bbox, {
  label: 'Mount Rainier',
  resolution: 256,
  layers: { ...DEFAULT_SPEC.layers, terrain: true },
  print: { ...DEFAULT_SPEC.print, sizeMm: 400, zExaggeration: 1.2 },
});

mkdirSync('out', { recursive: true });
const t0 = Date.now();
const { plan, results } = await buildTiles(spec, 200);

console.log(`plan: ${plan.cols} x ${plan.rows} = ${plan.tiles.length} tiles`);
console.log(`whole model ${plan.totalMm[0].toFixed(0)} x ${plan.totalMm[1].toFixed(0)} mm at ${plan.mmPerMeter.toFixed(5)} mm/m`);

let minZ = Infinity, maxZ = -Infinity;
for (const { tile, result } of results) {
  const part = result.parts[0];
  const printable = isPrintable(part.report);
  let lo = Infinity, hi = -Infinity;
  for (let i = 2; i < part.mesh.positions.length; i += 3) {
    lo = Math.min(lo, part.mesh.positions[i]);
    hi = Math.max(hi, part.mesh.positions[i]);
  }
  minZ = Math.min(minZ, lo); maxZ = Math.max(maxZ, hi);
  console.log(`  ${tile.label}  ${tile.widthMm.toFixed(0)}x${tile.heightMm.toFixed(0)} mm  ` +
    `z ${lo.toFixed(1)}..${hi.toFixed(1)}  ${part.report.triangles.toLocaleString().padStart(7)} tris  PRINTABLE=${printable}` +
    `  mates=${Object.entries(tile.mates).filter(([, v]) => v).map(([k]) => k[0]).join('') || '-'}`);
}

// Every tile must share one datum, or the surfaces will not meet.
console.log(`\nshared datum check: all tiles span z ${minZ.toFixed(2)}..${maxZ.toFixed(2)} mm`);
const scales = new Set(results.map(({ result }) => result.frame.mmPerMeter.toFixed(9)));
const floors = new Set(results.map(({ result }) => result.frame.minElevM.toFixed(4)));
console.log(`  distinct scales: ${scales.size} (must be 1)`);
console.log(`  distinct elevation floors: ${floors.size} (must be 1)`);

const bundle = exportTileBundle(results, 'mount_rainier');
writeFileSync(`out/${bundle.filename}`, bundle.bytes);
console.log(`\n-> out/${bundle.filename} (${(bundle.bytes.byteLength / 1024).toFixed(0)} KB) in ${((Date.now()-t0)/1000).toFixed(1)}s`);
