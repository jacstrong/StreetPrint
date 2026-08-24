import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BBox } from '@street-print/spec';
import { CachedOsmSource, cacheKey, snapBBox, subsetFeatures, type FeatureStore } from './osm-cache.ts';
import type { OsmFeatures, OsmSource } from './types.ts';

const empty = (bbox: BBox): OsmFeatures => ({
  buildings: [], buildingParts: [], water: [], waterways: [], roads: [],
  railways: [], aeroways: [], pavedAreas: [], greenAreas: [],
  bbox, fetchedAt: Date.now(),
});

/** Upstream stub that counts calls and can be told to fail. */
function stub(behaviour: { fail?: boolean; delayMs?: number } = {}) {
  let calls = 0;
  const source: OsmSource = {
    id: 'stub', name: 'stub', attribution: 'stub',
    async fetchFeatures(bbox) {
      calls++;
      if (behaviour.delayMs) await new Promise((r) => setTimeout(r, behaviour.delayMs));
      if (behaviour.fail) throw new Error('upstream down');
      return empty(bbox);
    },
  };
  return { source, calls: () => calls };
}

function memoryStore(): FeatureStore & { size: () => number } {
  const map = new Map<string, OsmFeatures>();
  return {
    async get(k) { return map.get(k); },
    async set(k, v) { map.set(k, v); },
    size: () => map.size,
  };
}

const around = (lon: number, lat: number, span: number): BBox => ({
  west: lon - span / 2, east: lon + span / 2, south: lat - span / 2, north: lat + span / 2,
});

test('a small pan usually reuses the cached area', () => {
  // Crossing a cell boundary is unavoidable sometimes; what matters is the rate.
  // Averaged over start positions, since a box whose edges happen to sit exactly
  // on the lattice is the worst case rather than the typical one.
  const span = 0.02;
  const pan = span * 0.05;                 // a nudge, not a jump
  let reused = 0;
  const trials = 400;

  for (let i = 0; i < trials; i++) {
    const lon = -122.34 + (i / trials) * span;      // sweep every alignment
    const before = cacheKey(snapBBox(around(lon, 47.606, span)));
    const after = cacheKey(snapBBox(around(lon + pan, 47.606, span)));
    if (before === after) reused++;
  }

  const rate = reused / trials;
  assert.ok(rate > 0.6, `only ${(rate * 100).toFixed(0)}% of small pans reused the cache`);
});

test('snapping never shrinks the requested area', () => {
  for (const span of [0.002, 0.01, 0.05, 0.3]) {
    const want = around(13.4, 52.5, span);
    const got = snapBBox(want);
    assert.ok(got.west <= want.west && got.east >= want.east, `span ${span}: longitude shrank`);
    assert.ok(got.south <= want.south && got.north >= want.north, `span ${span}: latitude shrank`);

    // And it must not balloon: the extra data is fetched on the user's behalf.
    const grow = (got.east - got.west) / (want.east - want.west);
    assert.ok(grow <= 1.6, `span ${span}: snapped box grew ${grow.toFixed(2)}x`);
  }
});

test('a second request for the same area does not reach the network', async () => {
  const { source, calls } = stub();
  const cached = new CachedOsmSource(source, { minGapMs: 0 });
  const bbox = around(-122.34, 47.606, 0.02);

  await cached.fetchFeatures(bbox);
  await cached.fetchFeatures(bbox);
  assert.equal(calls(), 1, 'a repeated request should not refetch');

  // A pan small enough to stay inside the snapped cell is also free.
  const snapped = snapBBox(bbox);
  const inside = {
    west: bbox.west + (snapped.east - bbox.east) / 2,
    east: bbox.east + (snapped.east - bbox.east) / 2,
    south: bbox.south, north: bbox.north,
  };
  await cached.fetchFeatures(inside);
  assert.equal(calls(), 1, 'a pan within the cell should not refetch');
});

test('concurrent requests share a single round trip', async () => {
  const { source, calls } = stub({ delayMs: 20 });
  const cached = new CachedOsmSource(source, { minGapMs: 0 });
  const bbox = around(2.3364, 48.86, 0.02);

  await Promise.all([
    cached.fetchFeatures(bbox), cached.fetchFeatures(bbox),
    cached.fetchFeatures(bbox), cached.fetchFeatures(bbox),
  ]);
  assert.equal(calls(), 1, 'four concurrent callers should not be four fetches');
});

test('results survive through a persistent store', async () => {
  const store = memoryStore();
  const bbox = around(-0.1276, 51.5072, 0.02);

  const first = stub();
  await new CachedOsmSource(first.source, { store, minGapMs: 0 }).fetchFeatures(bbox);
  assert.equal(first.calls(), 1);
  assert.equal(store.size(), 1);

  // A fresh instance, as if the page had been reloaded.
  const second = stub();
  await new CachedOsmSource(second.source, { store, minGapMs: 0 }).fetchFeatures(bbox);
  assert.equal(second.calls(), 0, 'a reload should reuse what is on disk');
});

test('stale entries are refetched', async () => {
  const store = memoryStore();
  const bbox = around(139.7, 35.68, 0.02);

  const first = stub();
  await new CachedOsmSource(first.source, { store, minGapMs: 0 }).fetchFeatures(bbox);

  const second = stub();
  await new CachedOsmSource(second.source, { store, minGapMs: 0, ttlMs: -1 }).fetchFeatures(bbox);
  assert.equal(second.calls(), 1, 'an expired entry must not be served');
});

test('the breaker stops calling out after repeated failures', async () => {
  const { source, calls } = stub({ fail: true });
  const cached = new CachedOsmSource(source, { minGapMs: 0 });

  // Distinct areas, so nothing is served from cache.
  for (let i = 0; i < 5; i++) {
    await cached.fetchFeatures(around(-122.34 + i * 0.5, 47.6, 0.02)).catch(() => undefined);
  }
  assert.equal(calls(), 2, `expected the breaker to trip after 2 failures, got ${calls()} calls`);

  const err = await cached.fetchFeatures(around(-100, 40, 0.02)).then(() => null, (e) => e as Error);
  assert.match(err!.message, /Holding off/, 'the refusal should explain itself');
});

test('requests are spaced out', async () => {
  const { source } = stub();
  const cached = new CachedOsmSource(source, { minGapMs: 60 });

  const started = Date.now();
  await cached.fetchFeatures(around(0, 0, 0.02));
  await cached.fetchFeatures(around(10, 0, 0.02));
  await cached.fetchFeatures(around(20, 0, 0.02));
  assert.ok(Date.now() - started >= 120, 'three fetches should be spaced by at least two gaps');
});

test('a snapped superset is narrowed back to what was asked for', () => {
  const wide: OsmFeatures = {
    bbox: { west: 0, south: 0, east: 10, north: 10 },
    fetchedAt: Date.now(),
    buildings: [
      { ring: [[1, 1], [2, 1], [2, 2]], heightM: 10, heightSource: 'tag' },
      { ring: [[8, 8], [9, 8], [9, 9]], heightM: 10, heightSource: 'tag' },
    ],
    water: [{ ring: [[0.5, 0.5], [1.5, 0.5], [1.5, 1.5]] }],
    roads: [{ line: [[7, 7], [9, 9]], widthM: 8, kind: 'residential', rank: 5, widthSource: 'default' }],
    waterways: [{ line: [[0.2, 0.2], [2, 2]], widthM: 8, kind: 'canal', widthSource: 'default' }],
    railways: [{ line: [[8, 1], [9, 2]], widthM: 6, kind: 'rail', widthSource: 'default' }],
    aeroways: [], pavedAreas: [], buildingParts: [], greenAreas: [],
  };

  const near = subsetFeatures(wide, { west: 0, south: 0, east: 3, north: 3 });
  assert.equal(near.buildings.length, 1);
  assert.equal(near.water.length, 1);
  assert.equal(near.waterways.length, 1, 'the canal crosses the window');
  assert.equal(near.roads.length, 0);
  assert.equal(near.railways.length, 0, 'the railway is outside it');
});


test('a cache entry from an older feature shape is not served', () => {
  // Adding a field to OsmFeatures must invalidate what is already stored, or
  // warm caches quietly return data missing the new layers.
  const key = cacheKey(snapBBox(around(7.65, 45.97, 0.02)));
  assert.match(key, /^osm\/v\d+:/, 'the key must carry a schema version');
});
