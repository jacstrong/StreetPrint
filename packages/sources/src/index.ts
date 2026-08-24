export * from './types.ts';
export * from './png.ts';
export * from './clean.ts';
export * from './terrarium.ts';
export * from './overpass.ts';
export * from './osm-cache.ts';
export * from './overture-http.ts';
export * from './geocode.ts';

import { TerrariumSource } from './terrarium.ts';
import { OverpassSource } from './overpass.ts';
import { CachedOsmSource, createBrowserStore, type CachedOsmOptions } from './osm-cache.ts';
import type { ElevationSource, OsmSource } from './types.ts';

/** Registry keyed by ModelSpec.sources.elevation -- add new providers here. */
export const elevationSources: Record<string, () => ElevationSource> = {
  terrarium: () => new TerrariumSource(),
};

export function getElevationSource(id: string): ElevationSource {
  const factory = elevationSources[id];
  if (!factory) throw new Error(`unknown elevation source: ${id}`);
  return factory();
}

/** Registry keyed by ModelSpec.sources.buildings. */
export const osmSources: Record<string, () => OsmSource> = {
  overpass: () => new OverpassSource(),
};

/**
 * An OSM source wrapped in the full caching, coalescing and throttling stack.
 *
 * Always prefer this over constructing OverpassSource directly -- the bare
 * source has no protection against the request rates that get clients blocked.
 * Instances are memoised so the cache is shared across callers.
 */
const cached = new Map<string, OsmSource>();

export function getOsmSource(id: string, options: CachedOsmOptions = {}): OsmSource {
  const memo = cached.get(id);
  if (memo) return memo;

  const factory = osmSources[id];
  if (!factory) throw new Error(`unknown OSM source: ${id}`);

  const source = new CachedOsmSource(factory(), {
    store: options.store ?? createBrowserStore(),
    ...options,
  });
  cached.set(id, source);
  return source;
}
