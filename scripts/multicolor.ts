/** Multi-material output: one carve, two uses. */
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

for (const multiMaterial of [false, true]) {
  const spec = makeSpec(bbox, {
    label: `Price Utah ${multiMaterial ? 'multicolor' : 'single'}`,
    resolution: 384,
    layers: {
      terrain: true, buildings: true, water: true, roads: true,
      railways: true, aeroways: true, green: true, contours: false, label: false,
    },
    print: { ...DEFAULT_SPEC.print, sizeMm: 180, zExaggeration: 1.5, multiMaterial },
    sources: { ...DEFAULT_SPEC.sources, buildings: 'overpass' },
  });

  const r = await buildModel(spec, { features });
  console.log(`\n=== ${multiMaterial ? 'multi-material' : 'single material'} ===`);
  for (const part of r.parts) {
    console.log(`  ${part.name.padEnd(10)} ${part.report.triangles.toLocaleString().padStart(8)} tris | PRINTABLE=${isPrintable(part.report)}` +
      (part.report.boundaryEdges ? `  [${part.report.boundaryEdges} boundary]` : ''));
  }
  const file = exportModel(r, '3mf');
  writeFileSync(`out/${file.filename}`, file.bytes);
  console.log(`  -> out/${file.filename} (${(file.bytes.byteLength / 1024).toFixed(0)} KB)`);
}
