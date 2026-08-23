export * from './types.ts';
export * from './png.ts';
export * from './clean.ts';
export * from './terrarium.ts';
export * from './overpass.ts';

import { TerrariumSource } from './terrarium.ts';
import { OverpassBuildingSource } from './overpass.ts';
import type { BuildingSource, ElevationSource } from './types.ts';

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
export const buildingSources: Record<string, () => BuildingSource> = {
  overpass: () => new OverpassBuildingSource(),
};

export function getBuildingSource(id: string): BuildingSource {
  const factory = buildingSources[id];
  if (!factory) throw new Error(`unknown building source: ${id}`);
  return factory();
}
