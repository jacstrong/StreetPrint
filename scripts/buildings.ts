/**
 * End-to-end city models: terrain + water + roads + buildings.
 *
 * OSM responses are cached to out/.cache/osm, so re-running while iterating on
 * geometry costs nothing and does not touch the network.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { DEFAULT_SPEC, makeSpec } from '@street-print/spec';
import { buildModel, exportModel } from '@street-print/pipeline';
import { getOsmSource, type OsmFeatures } from '@street-print/sources';
import { isPrintable } from '@street-print/core';
import { createFileStore } from '../packages/sources/src/store-node.ts';

const PLACES = [
  { label: 'Downtown Seattle', bbox: { west: -122.3420, south: 47.6000, east: -122.3260, north: 47.6130 } },
  { label: 'Lower Manhattan',  bbox: { west:  -74.0170, south:  40.7020, east:  -74.0020, north:  40.7160 } },
  { label: 'Venice',           bbox: { west:   12.3216, south:  45.4262, east:   12.3484, north:  45.4478 } },
];

mkdirSync('out', { recursive: true });
const store = createFileStore('out/.cache/osm');

for (const place of PLACES) {
  const spec = makeSpec(place.bbox, {
    label: place.label,
    resolution: 512,
    layers: {
      terrain: true, buildings: true, water: true, roads: true,
      railways: true, aeroways: true, green: true, contours: false, label: false,
    },
    print: { ...DEFAULT_SPEC.print, sizeMm: 180, zExaggeration: 2 },
    waterDepthM: 8,
  });

  console.log(`\n=== ${place.label} ===`);

  let features: OsmFeatures | undefined;
  try {
    features = await getOsmSource('overpass', { store }).fetchFeatures(place.bbox);
    console.log(`  osm           ${features.buildings.length} buildings, ` +
      `${features.water.length} water bodies, ${features.roads.length} roads`);
  } catch (e) {
    console.log(`  osm           FAILED: ${(e as Error).message.slice(0, 140)}`);
  }

  const t0 = Date.now();
  const r = await buildModel(spec, { features });
  const a = r.analysis;

  console.log(`  ground        ${(r.frame.widthM / 1000).toFixed(2)} x ${(r.frame.heightM / 1000).toFixed(2)} km  @ 1:${Math.round(a.scale).toLocaleString()}`);
  console.log(`  min feature   ${a.minFeatureM.toFixed(1)} m`);

  if (r.surface) {
    const s = r.surface;
    const pct = (n: number) => ((n / s.totalCells) * 100).toFixed(1);
    console.log(`  surface       ${s.cellMm.toFixed(3)} mm per cell`);
    console.log(`    water       ${s.waterCells.toLocaleString()} cells (${pct(s.waterCells)}%) from ${s.waterPolygons} polygons${s.seaLevelUsed ? ' + sea level' : ''}`);
    console.log(`    roads       ${s.roadCells.toLocaleString()} cells (${pct(s.roadCells)}%) from ${s.roadSegments.toLocaleString()} segments`);
  }
  if (r.buildings) {
    const b = r.buildings;
    console.log(`  buildings     ${b.placed.toLocaleString()} placed | ${b.byHeightSource.tag} tagged, ${b.byHeightSource.levels} levels, ${b.byHeightSource.inferred} inferred | tallest ${b.tallestM.toFixed(0)} m`);
  }
  for (const part of r.parts) {
    console.log(`  part ${part.name.padEnd(10)} ${part.report.triangles.toLocaleString().padStart(9)} tris | ` +
      `PRINTABLE=${isPrintable(part.report)}` +
      (part.report.boundaryEdges ? `  [${part.report.boundaryEdges} boundary edges]` : ''));
  }
  console.log(`  model         ${r.frame.widthMm.toFixed(0)} x ${r.frame.heightMm.toFixed(0)} x ${(r.frame.baseThicknessMm + a.reliefMm).toFixed(1)} mm | ~${a.massTypicalG.toFixed(0)} g PLA`);
  console.log(`  time          ${Date.now() - t0} ms`);
  for (const w of a.warnings) console.log(`  [${w.level}] ${w.message}`);

  const file = exportModel(r, '3mf');
  writeFileSync(`out/${file.filename}`, file.bytes);
  console.log(`  -> out/${file.filename} (${(file.bytes.byteLength / 1024).toFixed(0)} KB)`);
}
