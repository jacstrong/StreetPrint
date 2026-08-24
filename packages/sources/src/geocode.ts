import type { BBox } from '@street-print/spec';

/**
 * Place search, so you can type "Price, Utah" instead of hunting for it.
 *
 * Nominatim is OpenStreetMap's geocoder, and like Overpass it is donated
 * infrastructure with a published usage policy: at most one request per second,
 * an identifiable client, and results cached rather than refetched.
 *
 * The policy also rules out autocomplete -- firing a query per keystroke is
 * exactly the traffic pattern it forbids. So this searches on submit only. If
 * type-ahead is wanted later, Photon is built for it and is the right service to
 * add rather than bending this one.
 */

const ENDPOINT = 'https://nominatim.openstreetmap.org/search';
const MIN_GAP_MS = 1_100;
const USER_AGENT = 'street-print/0.1';

export const NOMINATIM_ATTRIBUTION = 'Search: Nominatim / OpenStreetMap contributors';

export interface Place {
  /** Full display name, e.g. "Price, Carbon County, Utah, United States". */
  name: string;
  /** Shorter leading portion, for a compact list. */
  short: string;
  lat: number;
  lon: number;
  /** Extent of the place where Nominatim reports one. */
  bbox?: BBox;
  kind?: string;
}

interface NominatimResult {
  display_name: string;
  lat: string;
  lon: string;
  boundingbox?: [string, string, string, string];
  type?: string;
  addresstype?: string;
}

export class NominatimGeocoder {
  private readonly cache = new Map<string, Place[]>();
  private queue: Promise<unknown> = Promise.resolve();
  private lastRequestAt = 0;

  constructor(private endpoint = ENDPOINT) {}

  async search(query: string, opts: { signal?: AbortSignal; limit?: number } = {}): Promise<Place[]> {
    const trimmed = query.trim();
    if (trimmed.length < 2) return [];

    const key = `${trimmed.toLowerCase()}|${opts.limit ?? 6}`;
    const hit = this.cache.get(key);
    if (hit) return hit;

    // Serialised and spaced, the same discipline the Overpass client uses.
    const run = this.queue.then(async () => {
      const wait = this.lastRequestAt + MIN_GAP_MS - Date.now();
      if (wait > 0) await delay(wait, opts.signal);
      this.lastRequestAt = Date.now();

      const url = `${this.endpoint}?q=${encodeURIComponent(trimmed)}` +
        `&format=jsonv2&limit=${opts.limit ?? 6}&addressdetails=0`;

      const res = await fetch(url, {
        signal: opts.signal,
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`place search failed (HTTP ${res.status})`);
      return await res.json() as NominatimResult[];
    });
    this.queue = run.catch(() => undefined);

    const places = (await run).map(toPlace);
    this.cache.set(key, places);
    return places;
  }
}

function toPlace(r: NominatimResult): Place {
  const lat = Number(r.lat);
  const lon = Number(r.lon);

  let bbox: BBox | undefined;
  if (r.boundingbox && r.boundingbox.length === 4) {
    const [south, north, west, east] = r.boundingbox.map(Number);
    if ([south, north, west, east].every(Number.isFinite) && north > south && east > west) {
      bbox = { south, north, west, east };
    }
  }

  return {
    name: r.display_name,
    short: r.display_name.split(',').slice(0, 2).join(',').trim(),
    lat, lon, bbox,
    kind: r.addresstype ?? r.type,
  };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
