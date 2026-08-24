import type { BBox } from '@street-print/spec';
import type { BuildingFeature, FetchOptions } from './types.ts';

/**
 * Browser-side client for the Overture extractor.
 *
 * Talks to whatever is serving `/api/overture` -- the Vite dev plugin today, a
 * real service later. Deliberately incurious about which: it asks, and if the
 * answer is anything other than footprints it says so and lets the caller fall
 * back to OpenStreetMap.
 */

export interface OvertureBuildings {
  buildings: BuildingFeature[];
  attribution: string;
  fromCache: boolean;
  elapsedMs: number;
}

export const OVERTURE_ENDPOINT = '/api/overture';

/** No service is present, as opposed to one that is present and broken. */
export class OvertureUnavailable extends Error {
  readonly code = 'overture-unavailable';
}

export class OvertureHttpSource {
  readonly id = 'overture';
  readonly name = 'Overture Maps';

  constructor(private endpoint = OVERTURE_ENDPOINT) {}

  async fetchBuildings(bbox: BBox, opts: FetchOptions = {}): Promise<OvertureBuildings> {
    const url = `${this.endpoint}?w=${bbox.west}&s=${bbox.south}&e=${bbox.east}&n=${bbox.north}`;

    let res: Response;
    try {
      res = await fetch(url, { signal: opts.signal });
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      throw new Error(`the Overture service is not reachable (${(err as Error).message})`);
    }

    if (res.status === 404) {
      throw new OvertureUnavailable(
        'no Overture service is running, so footprints come from OpenStreetMap. ' +
        'The extractor runs under `pnpm dev`; a production build needs a real service.',
      );
    }
    if (!res.ok) {
      const detail = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(String((detail as { error?: string }).error ?? `HTTP ${res.status}`));
    }

    return await res.json() as OvertureBuildings;
  }
}
