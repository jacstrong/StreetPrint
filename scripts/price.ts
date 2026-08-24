/** Price, Utah: the case that motivated Overture support. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_SPEC, makeSpec } from '@street-print/spec';
import { buildModel, exportModel } from '@street-print/pipeline';
import { getOsmSource, type OsmFeatures } from '@street-print/sources';
import { isPrintable } from '@street-print/core';
import { createFileStore } from '../packages/sources/src/store-node.ts';
import { fetchOvertureBuildings } from '../packages/sources/src/overture-node.ts';

const bbox = { west: -110.8280, south: 39.5880, east: -110.7930, north: 39.6110 };
mkdirSync('out', { recursive: true });

const osm: OsmFeatures | undefined = await getOsmSource('overpass', {
  store: createFileStore('out/.cache/osm'),
}).fetchFeatures(bbox).catch((e) => {
  console.log(`osm failed: ${(e as Error).message.slice(0, 120)}`);
  return undefined;
});

const overture = await fetchOvertureBuildings(bbox, {
  cacheDir: 'out/.cache/overture',
  onProgress: (m) => console.log(`  overture: ${m}`),
});

if (osm) {
  console.log(`\nother OSM features here`);
  console.log(`  railways  ${osm.railways.length} (${osm.railways.map((r) => r.kind).filter((v, i, a) => a.indexOf(v) === i).join(', ') || 'none'})`);
  console.log(`  waterways ${osm.waterways.length} (${osm.waterways.map((w) => w.kind).filter((v, i, a) => a.indexOf(v) === i).join(', ') || 'none'})`);
  console.log(`  aeroways  ${osm.aeroways.length} lines, ${osm.pavedAreas.length} areas`);
}

console.log(`\nfootprint coverage`);
console.log(`  OSM       ${(osm?.buildings.length ?? 0).toString().padStart(5)}`);
console.log(`  Overture  ${overture.buildings.length.toString().padStart(5)}  (cell ${overture.bbox.west.toFixed(2)},${overture.bbox.south.toFixed(2)} to ${overture.bbox.east.toFixed(2)},${overture.bbox.north.toFixed(2)})`);

const heights = { tag: 0, levels: 0, inferred: 0 };
for (const b of overture.buildings) heights[b.heightSource]++;
console.log(`  overture heights: ${heights.tag} measured, ${heights.levels} from floors, ${heights.inferred} guessed`);

for (const [label, buildings] of [
  ['OSM only', osm?.buildings ?? []],
  ['Overture', overture.buildings],
] as const) {
  const spec = makeSpec(bbox, {
    label: `Price Utah (${label})`,
    resolution: 384,
    layers: {
      terrain: true, buildings: true, water: true, roads: true,
      railways: true, aeroways: true, green: true, contours: false, label: false,
    },
    print: { ...DEFAULT_SPEC.print, sizeMm: 180, zExaggeration: 1.5 },
  });
  const r = await buildModel(spec, {
    features: osm ? { ...osm, buildings } : undefined,
  });
  const b = r.buildings;
  console.log(`\n=== ${label} ===`);
  if (b) {
    console.log(`  placed        ${b.placed.toLocaleString()} of ${b.input.toLocaleString()}`);
    console.log(`  roofs         ${Object.entries(b.roofs).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ')}`);
    console.log(`  tallest       ${b.tallestM.toFixed(1)} m`);
  }
  if (r.surface) {
    const s2 = r.surface;
    const pct = (n: number) => ((n / s2.totalCells) * 100).toFixed(1);
    console.log(`  surface       water ${pct(s2.waterCells)}%  roads ${pct(s2.roadCells)}%  rail ${pct(s2.railCells)}%  paved ${pct(s2.pavedCells)}%`);
    console.log(`                ${s2.roadSegments.toLocaleString()} road segments, ${s2.railSegments.toLocaleString()} rail segments`);
  }
  for (const part of r.parts) {
    console.log(`  part ${part.name.padEnd(10)} ${part.report.triangles.toLocaleString().padStart(9)} tris | PRINTABLE=${isPrintable(part.report)}`);
  }
  const file = exportModel(r, '3mf');
  writeFileSync(`out/${file.filename}`, file.bytes);
  console.log(`  -> out/${file.filename} (${(file.bytes.byteLength / 1024).toFixed(0)} KB)`);
}
