/** Every layer at once, on the town that prompted most of them. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_SPEC, makeSpec } from '@street-print/spec';
import { buildModel, exportModel } from '@street-print/pipeline';
import { getOsmSource } from '@street-print/sources';
import { isPrintable } from '@street-print/core';
import { createFileStore } from '../packages/sources/src/store-node.ts';

const bbox = { west: -110.8280, south: 39.5880, east: -110.7930, north: 39.6110 };
mkdirSync('out', { recursive: true });

const features = await getOsmSource('overpass', { store: createFileStore('out/.cache/osm') })
  .fetchFeatures(bbox);
console.log(`osm: ${features.buildings.length} buildings, ${features.buildingParts.length} parts, ` +
  `${features.greenAreas.length} green areas, ${features.railways.length} railways, ` +
  `${features.waterways.length} waterways`);

const spec = makeSpec(bbox, {
  label: 'Price, Utah',
  resolution: 448,
  layers: {
    terrain: true, buildings: true, water: true, roads: true,
    railways: true, aeroways: true, green: true, contours: true, label: true,
  },
  print: { ...DEFAULT_SPEC.print, sizeMm: 180, zExaggeration: 1.5 },
  surface: { ...DEFAULT_SPEC.surface, contourIntervalM: 10 },
  sources: { ...DEFAULT_SPEC.sources, buildings: 'overpass' },
});

const t0 = Date.now();
const r = await buildModel(spec);
const a = r.analysis;
const s = r.surface!;
const pct = (n: number) => ((n / s.totalCells) * 100).toFixed(1);

console.log(`\nsurface  water ${pct(s.waterCells)}%  green ${pct(s.greenCells)}%  roads ${pct(s.roadCells)}%  ` +
  `rail ${pct(s.railCells)}%  contours ${pct(s.contourCells)}%  bridges ${s.bridgeCells}`);
console.log(`scale    1:${Math.round(a.scale).toLocaleString()}  model ${r.frame.widthMm.toFixed(0)} x ${r.frame.heightMm.toFixed(0)} mm`);
console.log(`estimate ${a.job.hours.toFixed(1)} h, ${a.job.filamentM.toFixed(1)} m of filament, ` +
  `${a.job.massG.toFixed(0)} g, $${a.job.cost.toFixed(2)} (${(a.job.fillFraction * 100).toFixed(0)}% fill, ${a.job.layers} layers)`);

for (const part of r.parts) {
  console.log(`  ${part.name.padEnd(10)} ${part.report.triangles.toLocaleString().padStart(8)} tris  PRINTABLE=${isPrintable(part.report)}`);
}
for (const w of a.warnings) console.log(`  [${w.level}] ${w.message.slice(0, 120)}`);

const file = exportModel(r, '3mf');
writeFileSync(`out/${file.filename}`, file.bytes);
console.log(`\n-> out/${file.filename} (${(file.bytes.byteLength / 1024).toFixed(0)} KB) in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
