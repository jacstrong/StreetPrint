export * from './types.ts';
export * from './png.ts';
export * from './clean.ts';
export * from './terrarium.ts';

import { TerrariumSource } from './terrarium.ts';
import type { ElevationSource } from './types.ts';

/** Registry keyed by ModelSpec.sources.elevation -- add new providers here. */
export const elevationSources: Record<string, () => ElevationSource> = {
  terrarium: () => new TerrariumSource(),
};

export function getElevationSource(id: string): ElevationSource {
  const factory = elevationSources[id];
  if (!factory) throw new Error(`unknown elevation source: ${id}`);
  return factory();
}
