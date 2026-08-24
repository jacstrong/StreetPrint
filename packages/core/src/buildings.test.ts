import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SPEC, makeSpec } from '@street-print/spec';
import {
  buildBuildingSolids, inferRoofShape, minimumWidth, resolveBuildingParts,
  type BuildingInput,
} from './buildings.ts';
import { buildTerrainSolid, type HeightGrid } from './terrain.ts';
import { validateMesh, isPrintable } from './validate.ts';
import { mmToLonLat, lonLatToMm } from './frame.ts';

const bbox = { west: -122.34, south: 47.60, east: -122.32, north: 47.615 };

/** Flat ground, so building geometry is the only thing under test. */
function flatGrid(): HeightGrid {
  const W = 32, H = 32;
  return { width: W, height: H, data: new Float32Array(W * H), minM: 0, maxM: 0, bbox };
}

function sloped(): HeightGrid {
  const W = 32, H = 32;
  const data = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) data[j * W + i] = i * 4;
  return { width: W, height: H, data, minM: 0, maxM: (W - 1) * 4, bbox };
}

const print = { ...DEFAULT_SPEC.print, sizeMm: 200 };
const frameOf = (g: HeightGrid) => buildTerrainSolid(g, print).frame;

/** Builds a lon/lat ring from model-millimetre coordinates. */
function ringAt(g: HeightGrid, pts: Array<[number, number]>): number[][] {
  const frame = frameOf(g);
  return pts.map(([x, y]) => mmToLonLat(frame, x, y) as number[]);
}

function check(mesh: { positions: Float32Array; indices: Uint32Array }, label: string) {
  const r = validateMesh(mesh);
  assert.ok(isPrintable(r), `${label}: boundary=${r.boundaryEdges} nonManifold=${r.nonManifoldEdges} outward=${r.outwardNormals}`);
  return r;
}

test('a simple footprint becomes a watertight solid', () => {
  const g = flatGrid();
  const b: BuildingInput = {
    ring: ringAt(g, [[-20, -20], [20, -20], [20, 20], [-20, 20]]),
    heightM: 30, heightSource: 'tag',
  };
  const { mesh, stats } = buildBuildingSolids([b], frameOf(g), g, print);
  assert.equal(stats.placed, 1);
  check(mesh, 'square');
});

test('a footprint with a courtyard keeps its hole and stays watertight', () => {
  const g = flatGrid();
  const b: BuildingInput = {
    ring: ringAt(g, [[-30, -30], [30, -30], [30, 30], [-30, 30]]),
    holes: [ringAt(g, [[-10, -10], [-10, 10], [10, 10], [10, -10]])],
    heightM: 25, heightSource: 'levels',
  };
  const { mesh, stats } = buildBuildingSolids([b], frameOf(g), g, print);
  assert.equal(stats.placed, 1);
  const r = check(mesh, 'courtyard');
  // A hole means more wall area than a plain box of the same outline.
  assert.ok(r.triangles > 24);
});

test('a concave footprint crossing the edge splits into watertight pieces', () => {
  // A U shape straddling the east edge: the opening leaves the model, so the
  // trimmed result is two separate solids. Sutherland-Hodgman bridged these
  // with a zero-width sliver and produced a leaking mesh.
  const g = flatGrid();
  const frame = frameOf(g);
  const halfW = frame.widthMm / 2;
  const b: BuildingInput = {
    ring: ringAt(g, [
      [halfW - 30, -40], [halfW + 20, -40], [halfW + 20, -10], [halfW - 5, -10],
      [halfW - 5, 10], [halfW + 20, 10], [halfW + 20, 40], [halfW - 30, 40],
    ]),
    heightM: 20, heightSource: 'tag',
  };
  const { mesh, stats } = buildBuildingSolids([b], frame, g, print);
  assert.equal(stats.placed, 1);
  assert.equal(stats.droppedBadGeometry, 0);
  check(mesh, 'clipped U');
});

test('a footprint entirely outside the model is dropped, not mangled', () => {
  const g = flatGrid();
  const frame = frameOf(g);
  const halfW = frame.widthMm / 2;
  const b: BuildingInput = {
    ring: ringAt(g, [[halfW + 50, 0], [halfW + 80, 0], [halfW + 80, 30], [halfW + 50, 30]]),
    heightM: 20, heightSource: 'tag',
  };
  const { mesh, stats } = buildBuildingSolids([b], frame, g, print);
  assert.equal(stats.placed, 0);
  assert.equal(stats.droppedOutside, 1);
  assert.equal(mesh.indices.length, 0);
});

test('buildings sink into sloping ground rather than floating above it', () => {
  const g = sloped();
  const frame = frameOf(g);
  const b: BuildingInput = {
    ring: ringAt(g, [[-40, -10], [40, -10], [40, 10], [-40, 10]]),
    heightM: 10, heightSource: 'tag',
  };
  const { mesh } = buildBuildingSolids([b], frame, g, print);
  const terrain = buildTerrainSolid(g, print).mesh;

  let buildingMinZ = Infinity;
  for (let i = 2; i < mesh.positions.length; i += 3) buildingMinZ = Math.min(buildingMinZ, mesh.positions[i]);

  // Lowest terrain vertex anywhere under the footprint's span.
  let terrainMinZ = Infinity;
  for (let i = 0; i < terrain.positions.length; i += 3) {
    const x = terrain.positions[i], y = terrain.positions[i + 1], z = terrain.positions[i + 2];
    if (x >= -40 && x <= 40 && y >= -10 && y <= 10 && z > 0) terrainMinZ = Math.min(terrainMinZ, z);
  }
  assert.ok(buildingMinZ < terrainMinZ, `building base ${buildingMinZ} should sit below terrain ${terrainMinZ}`);
});

test('many real-shaped buildings all stay printable together', () => {
  const g = flatGrid();
  const frame = frameOf(g);
  const buildings: BuildingInput[] = [];
  for (let i = 0; i < 60; i++) {
    const x = -80 + (i % 10) * 18;
    const y = -60 + Math.floor(i / 10) * 22;
    buildings.push({
      ring: ringAt(g, [[x, y], [x + 12, y], [x + 12, y + 15], [x + 6, y + 18], [x, y + 15]]),
      heightM: 8 + (i % 7) * 6,
      heightSource: 'levels',
    });
  }
  const { mesh, stats } = buildBuildingSolids(buildings, frame, g, print);
  assert.equal(stats.placed, 60);
  check(mesh, '60 buildings');
});

test('minimumWidth measures the narrow dimension, not half of it', () => {
  const square: Array<[number, number]> = [[0, 0], [10, 0], [10, 10], [0, 10]];
  assert.ok(Math.abs(minimumWidth(square) - 10) < 1e-6, `square: ${minimumWidth(square)}`);

  const slab: Array<[number, number]> = [[0, 0], [100, 0], [100, 4], [0, 4]];
  assert.ok(Math.abs(minimumWidth(slab) - 4) < 1e-6, `slab: ${minimumWidth(slab)}`);

  // Rotated 45 degrees: still 10 wide.
  const d = 10 / Math.SQRT2;
  const diamond: Array<[number, number]> = [[0, -d], [d, 0], [0, d], [-d, 0]];
  assert.ok(Math.abs(minimumWidth(diamond) - 10) < 1e-3, `diamond: ${minimumWidth(diamond)}`);
});

test('geo round-trip through model space is stable', () => {
  const g = flatGrid();
  const frame = frameOf(g);
  const [lon, lat] = [-122.333, 47.607];
  const [x, y] = lonLatToMm(frame, lon, lat);
  const [lon2, lat2] = mmToLonLat(frame, x, y);
  assert.ok(Math.abs(lon - lon2) < 1e-9 && Math.abs(lat - lat2) < 1e-9);
});


/* ---- Roofs ---- */

test('roof shape is inferred from size and type', () => {
  // A small footprint with nothing else known is a house.
  assert.equal(inferRoofShape(undefined, 160), 'gabled');
  // Something the size of a supermarket is not.
  assert.equal(inferRoofShape(undefined, 4000), 'flat');
  // An explicit type overrides size in both directions.
  assert.equal(inferRoofShape('warehouse', 100), 'flat');
  assert.equal(inferRoofShape('church', 900), 'gabled');
  assert.equal(inferRoofShape('shed', 20), 'skillion');
  // Even a pitched type gives up once it is enormous.
  assert.equal(inferRoofShape('residential', 5000), 'flat');
});

/** A rectangle of the given real-world metres, centred on the model. */
function houseRing(g: HeightGrid, widthM: number, depthM: number): number[][] {
  const mm = frameOf(g).mmPerMeter;
  const w = (widthM * mm) / 2, d = (depthM * mm) / 2;
  return ringAt(g, [[-w, -d], [w, -d], [w, d], [-w, d]]);
}

test('a roof is carved out of the stated height, not stacked on top', () => {
  const g = flatGrid();
  const frame = frameOf(g);
  const ring = houseRing(g, 20, 14);        // 280 m2, house-sized
  const heightM = 12;

  const withRoof = buildBuildingSolids(
    [{ ring, heightM, heightSource: 'tag' }], frame, g, { ...print, roofs: 'auto' });
  const flat = buildBuildingSolids(
    [{ ring, heightM, heightSource: 'tag' }], frame, g, { ...print, roofs: 'flat' });

  const peak = (m: { positions: Float32Array }) => {
    let z = -Infinity;
    for (let i = 2; i < m.positions.length; i += 3) z = Math.max(z, m.positions[i]);
    return z;
  };

  assert.equal(withRoof.stats.roofs.gabled, 1, 'a 280 m2 footprint should get a gable');
  // The silhouette must match: OSM height means total height including roof.
  assert.ok(Math.abs(peak(withRoof.mesh) - peak(flat.mesh)) < 1e-3,
    `roofed peak ${peak(withRoof.mesh)} should equal flat peak ${peak(flat.mesh)}`);
  check(withRoof.mesh, 'roofed building');
});

test('a tagged roof shape overrides the inferred one', () => {
  const g = flatGrid();
  const frame = frameOf(g);
  const ring = houseRing(g, 20, 14);
  const { stats } = buildBuildingSolids(
    [{ ring, heightM: 12, heightSource: 'tag', roofShape: 'pyramidal' }],
    frame, g, { ...print, roofs: 'auto' });
  assert.equal(stats.roofs.pyramidal, 1);
  assert.equal(stats.roofs.gabled, 0);
});

test('roofs never break watertightness across a mixed block', () => {
  const g = flatGrid();
  const frame = frameOf(g);
  const shapes = ['gabled', 'hipped', 'pyramidal', 'skillion', 'flat'] as const;
  const buildings: BuildingInput[] = shapes.map((roofShape, i) => {
    const x = -70 + i * 30;
    return {
      ring: ringAt(g, [[x, -10], [x + 22, -10], [x + 22, 14], [x, 14]]),
      heightM: 9 + i * 3,
      heightSource: 'tag' as const,
      roofShape,
    };
  });
  const { mesh, stats } = buildBuildingSolids(buildings, frame, g, { ...print, roofs: 'auto' });
  assert.equal(stats.placed, shapes.length);
  check(mesh, 'mixed roof shapes');
});

/* ---- building:part ---- */

test('a building covered by its parts is replaced by them', () => {
  const outline: BuildingInput = {
    ring: [[0, 0], [10, 0], [10, 10], [0, 10]], heightM: 100, heightSource: 'tag', name: 'Tower',
  };
  const parts: BuildingInput[] = [
    { ring: [[0, 0], [10, 0], [10, 6], [0, 6]], heightM: 40, heightSource: 'tag' },
    { ring: [[2, 6], [8, 6], [8, 10], [2, 10]], heightM: 120, heightSource: 'tag' },
  ];
  const r = resolveBuildingParts([outline], parts);
  assert.equal(r.replaced, 1);
  assert.equal(r.buildings.length, 2, 'the outline goes, the parts stay');
  assert.ok(r.buildings.every((b) => b.name === 'Tower'), 'parts inherit the parent name');
  assert.deepEqual(r.buildings.map((b) => b.heightM).sort((a, b) => a - b), [40, 120]);
});

test('a building barely covered keeps its outline', () => {
  const outline: BuildingInput = {
    ring: [[0, 0], [10, 0], [10, 10], [0, 10]], heightM: 30, heightSource: 'tag',
  };
  // An entrance canopy: 4% of the footprint. Dropping the building for this
  // would leave a hole in the street.
  const canopy: BuildingInput = {
    ring: [[4, 0], [6, 0], [6, 1], [4, 1]], heightM: 4, heightSource: 'tag',
  };
  const r = resolveBuildingParts([outline], [canopy]);
  assert.equal(r.replaced, 0);
  assert.equal(r.buildings.length, 1);
  assert.equal(r.buildings[0].heightM, 30);
});

test('a part inside two nested outlines goes to the smaller one', () => {
  const big: BuildingInput = {
    ring: [[0, 0], [20, 0], [20, 20], [0, 20]], heightM: 10, heightSource: 'tag', name: 'big',
  };
  const small: BuildingInput = {
    ring: [[2, 2], [8, 2], [8, 8], [2, 8]], heightM: 10, heightSource: 'tag', name: 'small',
  };
  const part: BuildingInput = {
    ring: [[2, 2], [8, 2], [8, 8], [2, 8]], heightM: 55, heightSource: 'tag',
  };
  const r = resolveBuildingParts([big, small], [part]);
  assert.equal(r.replaced, 1);
  assert.ok(r.buildings.some((b) => b.name === 'big' && b.heightM === 10), 'the big one survives');
  assert.ok(r.buildings.some((b) => b.heightM === 55), 'the part replaced the small one');
  assert.ok(!r.buildings.some((b) => b.name === 'small' && b.heightM === 10));
});

test('a part outside every outline is counted, not dropped silently', () => {
  const outline: BuildingInput = {
    ring: [[0, 0], [5, 0], [5, 5], [0, 5]], heightM: 10, heightSource: 'tag',
  };
  const stray: BuildingInput = {
    ring: [[50, 50], [55, 50], [55, 55], [50, 55]], heightM: 10, heightSource: 'tag',
  };
  const r = resolveBuildingParts([outline], [stray]);
  assert.equal(r.orphanParts, 1);
  assert.equal(r.buildings.length, 1);
});

test('no parts means nothing changes', () => {
  const outline: BuildingInput = {
    ring: [[0, 0], [5, 0], [5, 5], [0, 5]], heightM: 10, heightSource: 'tag',
  };
  const r = resolveBuildingParts([outline], []);
  assert.equal(r.replaced, 0);
  assert.equal(r.buildings[0], outline);
});
