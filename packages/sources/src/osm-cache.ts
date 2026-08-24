import type { BBox } from '@street-print/spec';
import type { FetchOptions, OsmFeatures, OsmSource } from './types.ts';

/**
 * Everything that keeps this project from getting blocked by Overpass again.
 *
 * Overpass is free infrastructure run on donated hardware. During development a
 * few hundred test requests earned a connection-level ban that outlasted several
 * minutes of backoff, which is a fair response on their part. Five mechanisms,
 * each addressing a different way a naive client misbehaves:
 *
 *  1. Snapping   -- requests land on a coarse grid, so nudging the map reuses
 *                   one fetch instead of issuing a new one per pixel.
 *  2. Persistence-- results survive reloads and restarts. OSM changes over days,
 *                   not seconds, so a two-week TTL costs nothing in freshness.
 *  3. Coalescing -- concurrent requests for the same area share one round trip.
 *  4. Throttling -- a hard floor on the gap between network calls.
 *  5. Breaking   -- after repeated failures, stop calling entirely for a cooldown
 *                   rather than hammering a service that is already struggling.
 *
 * A production deployment should not rely on the public instances at all: run
 * your own Overpass, or preprocess Overture into your own tiles.
 */

/**
 * Bumped whenever the shape of OsmFeatures changes.
 *
 * Without it, adding a field means every cached entry silently serves data
 * missing that field -- railways and canals came back empty for anyone with a
 * warm cache, with nothing in the UI to suggest why. A stale schema has to look
 * like a miss, not like an empty result.
 */
const SCHEMA = 3;

/** Cache entries older than this are refetched. OSM moves slowly. */
const TTL_MS = 14 * 24 * 60 * 60 * 1000;
/** Hard floor on the interval between outbound requests. */
const MIN_REQUEST_GAP_MS = 1_000;
/** Consecutive failures before the breaker opens. */
const FAILURES_TO_TRIP = 2;
/** How long the breaker stays open, refusing to call out at all. */
const COOLDOWN_MS = 2 * 60 * 1000;

/**
 * Grid sizes in degrees that requests snap to.
 *
 * A fixed global lattice rather than one derived from the request, so that
 * changing the area size does not shift every boundary and invalidate the whole
 * cache. The ladder has to reach well below the smallest area anyone would
 * print -- an earlier version bottomed out at 0.0025 deg and inflated a 200 m
 * request by 2.5x, fetching far more than it saved.
 *
 * Picking the largest step at or under a quarter of the span bounds the
 * overshoot at 1.5x per axis, and typically lands nearer 1.2x.
 */
const SNAP_LADDER = [
  0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1,
];

export interface FeatureStore {
  get(key: string): Promise<OsmFeatures | undefined>;
  set(key: string, value: OsmFeatures): Promise<void>;
}

export interface CachedOsmOptions {
  /** Survives reloads. Omit for memory-only caching. */
  store?: FeatureStore;
  ttlMs?: number;
  minGapMs?: number;
  memoryEntries?: number;
}

export class CachedOsmSource implements OsmSource {
  readonly id: string;
  readonly name: string;
  readonly attribution: string;

  private readonly memory = new Map<string, OsmFeatures>();
  private readonly inFlight = new Map<string, Promise<OsmFeatures>>();
  private readonly ttlMs: number;
  private readonly minGapMs: number;
  private readonly memoryEntries: number;

  private lastRequestAt = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private consecutiveFailures = 0;
  private breakerOpenUntil = 0;

  constructor(private readonly upstream: OsmSource, private readonly opts: CachedOsmOptions = {}) {
    this.id = upstream.id;
    this.name = upstream.name;
    this.attribution = upstream.attribution;
    this.ttlMs = opts.ttlMs ?? TTL_MS;
    this.minGapMs = opts.minGapMs ?? MIN_REQUEST_GAP_MS;
    this.memoryEntries = opts.memoryEntries ?? 12;
  }

  async fetchFeatures(bbox: BBox, opts: FetchOptions = {}): Promise<OsmFeatures> {
    const snapped = snapBBox(bbox);
    const key = cacheKey(snapped);

    const hit = this.memory.get(key) ?? await this.opts.store?.get(key).catch(() => undefined);
    if (hit && Date.now() - hit.fetchedAt < this.ttlMs) {
      this.remember(key, hit);
      opts.onProgress?.(1, 1);
      return subsetFeatures(hit, bbox);
    }

    // Share one round trip between concurrent callers wanting the same cell.
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = this.fetchThrottled(snapped, key, opts);
      this.inFlight.set(key, pending);
      // The bookkeeping chain must swallow its own rejection. `.finally` passes
      // the failure through, and with nothing attached that becomes an unhandled
      // rejection on every failed fetch -- console noise in the browser, and a
      // hard crash in Node, entirely separate from the caller's own handling.
      void pending
        .finally(() => this.inFlight.delete(key))
        .catch(() => undefined);
    }
    return subsetFeatures(await pending, bbox);
  }

  private async fetchThrottled(snapped: BBox, key: string, opts: FetchOptions): Promise<OsmFeatures> {
    if (Date.now() < this.breakerOpenUntil) {
      const seconds = Math.ceil((this.breakerOpenUntil - Date.now()) / 1000);
      throw new Error(
        `Holding off on OpenStreetMap requests for another ${seconds}s. ` +
        `The last ${this.consecutiveFailures} attempts failed, and hammering a struggling ` +
        `free service makes it worse. Cached areas still work.`,
      );
    }

    // Serialise outbound calls and space them out.
    const run = this.queue.then(async () => {
      const wait = this.lastRequestAt + this.minGapMs - Date.now();
      if (wait > 0) await delay(wait, opts.signal);
      this.lastRequestAt = Date.now();
      return this.upstream.fetchFeatures(snapped, opts);
    });
    this.queue = run.catch(() => undefined);

    try {
      const features = await run;
      this.consecutiveFailures = 0;
      this.remember(key, features);
      void this.opts.store?.set(key, features).catch(() => undefined);
      return features;
    } catch (err) {
      if ((err as Error)?.name !== 'AbortError') {
        this.consecutiveFailures++;
        if (this.consecutiveFailures >= FAILURES_TO_TRIP) {
          this.breakerOpenUntil = Date.now() + COOLDOWN_MS;
        }
      }
      throw err;
    }
  }

  private remember(key: string, features: OsmFeatures): void {
    this.memory.delete(key);
    this.memory.set(key, features);
    while (this.memory.size > this.memoryEntries) {
      this.memory.delete(this.memory.keys().next().value!);
    }
  }
}

/** Expands a bbox out to the next grid cell so nearby requests share a key. */
export function snapBBox(bbox: BBox): BBox {
  const span = Math.max(bbox.east - bbox.west, bbox.north - bbox.south);
  const target = span / 4;
  let cell = SNAP_LADDER[0];
  for (const step of SNAP_LADDER) if (step <= target) cell = step;

  return {
    west: Math.floor(bbox.west / cell) * cell,
    south: Math.floor(bbox.south / cell) * cell,
    east: Math.ceil(bbox.east / cell) * cell,
    north: Math.ceil(bbox.north / cell) * cell,
  };
}

export function cacheKey(bbox: BBox): string {
  const r = (n: number) => n.toFixed(6);
  return `osm/v${SCHEMA}:${r(bbox.west)},${r(bbox.south)},${r(bbox.east)},${r(bbox.north)}`;
}

/**
 * Narrows a snapped superset back to what the caller asked for.
 *
 * A cheap bounding-box overlap test, so downstream work stays proportional to
 * the model rather than to whatever the snapping happened to pull in.
 */
export function subsetFeatures(features: OsmFeatures, bbox: BBox): OsmFeatures {
  const overlaps = (points: number[][]) => {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of points) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    return maxX >= bbox.west && minX <= bbox.east && maxY >= bbox.south && minY <= bbox.north;
  };

  return {
    ...features,
    buildings: features.buildings.filter((b) => overlaps(b.ring)),
    buildingParts: features.buildingParts.filter((b) => overlaps(b.ring)),
    greenAreas: features.greenAreas.filter((a) => overlaps(a.ring)),
    water: features.water.filter((w) => overlaps(w.ring)),
    pavedAreas: features.pavedAreas.filter((a) => overlaps(a.ring)),
    waterways: features.waterways.filter((w) => overlaps(w.line)),
    roads: features.roads.filter((r) => overlaps(r.line)),
    railways: features.railways.filter((r) => overlaps(r.line)),
    aeroways: features.aeroways.filter((a) => overlaps(a.line)),
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * IndexedDB-backed store for the browser. Returns undefined where IndexedDB is
 * unavailable (Node, private-mode quirks), leaving memory caching in place.
 */
export function createBrowserStore(dbName = 'street-print', storeName = 'osm'): FeatureStore | undefined {
  if (typeof indexedDB === 'undefined') return undefined;

  const open = () => new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(storeName);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  const run = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> =>
    open().then((db) => new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction(storeName, mode).objectStore(storeName));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error);
    }));

  return {
    get: (key) => run<OsmFeatures | undefined>('readonly', (s) => s.get(key)),
    set: (key, value) => run<unknown>('readwrite', (s) => s.put(value, key)).then(() => undefined),
  };
}
