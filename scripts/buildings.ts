import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { getBuildingSource, type BuildingFeature } from '@street-print/sources';
import { makeSpec, DEFAULT_SPEC } from '@street-print/spec';
import { buildModel, exportModel } from '@street-print/pipeline';
import { isPrintable } from '@street-print/core';

const PLACES = [
  { label: 'Downtown Seattle', bbox: { west: -122.3420, south: 47.6000, east: -122.3260, north: 47.6130 }, zExaggeration: 2 },
  { label: 'Lower Manhattan',  bbox: { west:  -74.0170, south:  40.7020, east:  -74.0020, north:  40.7160 }, zExaggeration: 2 },
];

mkdirSync('out', { recursive: true });

mkdirSync('out/.cache', { recursive: true });

/**
 * Footprints are cached on disk between runs.
 *
 * Overpass is a free public service, and repeatedly re-fetching the same area
 * while iterating on geometry is both slow and rude -- enough of it earns a
 * connection-level block. Delete out/.cache to force a refresh.
 */
async function footprints(label: string, bbox: Parameters<typeof makeSpec>[0]): Promise<BuildingFeature[]> {
  const path = `out/.cache/${label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.json`;
  if (existsSync(path)) {
    const cached = JSON.parse(readFileSync(path, 'utf8')) as BuildingFeature[];
    console.log(`  (using ${cached.length} cached footprints from ${path})`);
    return cached;
  }
  const fetched = await getBuildingSource('overpass').fetchBuildings(bbox);
  writeFileSync(path, JSON.stringify(fetched));
  return fetched;
}

/** Overpass rate-limits hard; give it room between areas. */
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
let first = true;

for (const place of PLACES) {
  const spec = makeSpec(place.bbox, {
    label: place.label,
    resolution: 256,
    layers: { ...DEFAULT_SPEC.layers, buildings: true },
    print: { ...DEFAULT_SPEC.print, zExaggeration: place.zExaggeration, sizeMm: 180 },
    // Both are coastal, and raw tile bathymetry would dominate the vertical range.
    waterDepthM: 8,
  });

  console.log(`\n=== ${place.label} ===`);
  if (!first) await pause(5_000);
  first = false;
  const cached = await footprints(place.label, place.bbox).catch((e) => {
    console.log(`  (footprint fetch failed: ${(e as Error).message.slice(0, 120)})`);
    return undefined;
  });

  const t0 = Date.now();
  const r = await buildModel(spec, {
    buildingFeatures: cached,
    onProgress: (p) => { if (p.stage === 'buildings') process.stdout.write(`  ...${p.message}\r`); },
  });
  const b = r.buildings;

  console.log(`  ground        ${(r.frame.widthM/1000).toFixed(2)} x ${(r.frame.heightM/1000).toFixed(2)} km  @ 1:${Math.round(r.analysis.scale).toLocaleString()}`);
  console.log(`  min feature   ${r.analysis.minFeatureM.toFixed(1)} m`);
  if (b) {
    console.log(`  footprints    ${b.input.toLocaleString()} fetched -> ${b.placed.toLocaleString()} placed`);
    console.log(`    heights     ${b.byHeightSource.tag} tagged | ${b.byHeightSource.levels} from levels | ${b.byHeightSource.inferred} inferred`);
    console.log(`    adjusted    ${b.widened} widened | ${b.droppedTiny} too small | ${b.droppedOutside} outside | ${b.droppedBadGeometry} bad geometry`);
    console.log(`    tallest     ${b.tallestM.toFixed(0)} m  (${(b.tallestM * r.frame.mmPerMeter * spec.print.zExaggeration).toFixed(1)} mm printed)`);
    console.log(`    narrowest   ${b.narrowestM.toFixed(1)} m placed`);
  } else {
    console.log(`  footprints    UNAVAILABLE (terrain only) -- see warning below`);
  }
  for (const part of r.parts) {
    console.log(`  part ${part.name.padEnd(10)} ${part.report.triangles.toLocaleString().padStart(9)} tris | ` +
      `watertight=${part.report.watertight} manifold=${part.report.manifold} outward=${part.report.outwardNormals} ` +
      `PRINTABLE=${isPrintable(part.report)}` +
      (part.report.boundaryEdges ? `  [${part.report.boundaryEdges} boundary edges]` : ''));
  }
  console.log(`  total time    ${Date.now() - t0} ms`);
  for (const w of r.analysis.warnings) console.log(`  [${w.level}] ${w.message}`);

  const file = exportModel(r, '3mf');
  writeFileSync(`out/${file.filename}`, file.bytes);
  console.log(`  -> out/${file.filename} (${(file.bytes.byteLength/1024).toFixed(0)} KB)`);
}
