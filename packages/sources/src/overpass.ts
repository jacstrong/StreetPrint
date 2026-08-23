import type { BBox } from '@street-print/spec';
import type { BuildingFeature, BuildingSource, FetchOptions } from './types.ts';

/**
 * Public Overpass instances, tried in order. All are CORS-enabled.
 *
 * Mirror availability genuinely fluctuates -- during development kumi returned
 * HTTP 500 for every request while the main instance was healthy, and at other
 * times the main instance reports "too busy" while mirrors answer fine. So the
 * client walks the whole list and then retries the list, rather than trusting
 * any single host.
 */
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

/**
 * Identifies the client to Overpass, which is expected of anything hitting a
 * free public service. Keep it simple: the instance runs a mod_security rule
 * that answers 406 to a User-Agent containing a URL, so no contact link here.
 * Browsers ignore attempts to set this header, which is fine -- they send their
 * own, and this only matters for Node-side use.
 */
const USER_AGENT = 'street-print/0.1';

/** Overpass reports overload as 429 and its own internal timeouts as 5xx. */
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const ROUNDS = 3;
const BACKOFF_MS = [1000, 3000];
/** Ceiling on one attempt. Real queries take seconds; a dead host takes forever. */
const ATTEMPT_TIMEOUT_MS = 25_000;
/**
 * Ceiling on the whole fetch, across every retry and mirror.
 *
 * Without this, a full outage costs rounds x endpoints x connect-timeout before
 * the caller hears anything -- minutes of a spinner for a model whose terrain
 * was ready in under a second. Bounded failure beats exhaustive retrying.
 */
const TOTAL_BUDGET_MS = 45_000;

/**
 * Storey heights by building type, in metres.
 *
 * Only ~14% of buildings carry an explicit `height` even in a dense downtown, so
 * most of what gets printed comes out of this table via `building:levels`.
 * Commercial floors are genuinely taller than residential ones and the
 * difference is visible at print scale, so it is worth distinguishing.
 */
const LEVEL_HEIGHT_M: Record<string, number> = {
  house: 3.0, detached: 3.0, semidetached_house: 3.0, terrace: 3.0,
  bungalow: 3.0, apartments: 3.0, residential: 3.0, dormitory: 3.0,
  office: 3.9, commercial: 3.9, retail: 4.2, supermarket: 5.0,
  industrial: 5.0, warehouse: 6.0, hangar: 8.0,
  church: 6.0, cathedral: 8.0, chapel: 5.0, mosque: 6.0, temple: 6.0,
  hospital: 3.6, school: 3.6, university: 3.6, civic: 3.8, public: 3.8,
  train_station: 5.0, parking: 2.8, garage: 2.6, garages: 2.6,
  hotel: 3.2, stadium: 8.0,
};
const DEFAULT_LEVEL_HEIGHT_M = 3.2;

/**
 * Storey counts for buildings tagged with neither a height nor a level count --
 * about 27% of a dense downtown, and far more in suburbs. These are guesses, and
 * every feature built from them is marked `heightSource: 'inferred'` so the UI
 * can be honest about it.
 */
const DEFAULT_LEVELS: Record<string, number> = {
  house: 2, detached: 2, semidetached_house: 2, terrace: 2, bungalow: 1,
  garage: 1, garages: 1, shed: 1, hut: 1, carport: 1, roof: 1, canopy: 1,
  apartments: 4, residential: 3, dormitory: 4, hotel: 6,
  commercial: 3, retail: 2, office: 6, industrial: 2, warehouse: 1,
  supermarket: 1, school: 2, university: 4, hospital: 5,
  church: 2, cathedral: 3, chapel: 1, mosque: 2, temple: 2,
  civic: 3, public: 3, government: 4, train_station: 2, parking: 3,
  stadium: 3, construction: 2, yes: 2,
};
const FALLBACK_LEVELS = 2;

interface OverpassNode { lat: number; lon: number }
interface OverpassElement {
  type: 'way' | 'relation' | 'node';
  id: number;
  tags?: Record<string, string>;
  geometry?: OverpassNode[];
  members?: Array<{ type: string; role: string; geometry?: OverpassNode[] }>;
}

export class OverpassBuildingSource implements BuildingSource {
  readonly id = 'overpass';
  readonly name = 'OpenStreetMap (Overpass)';
  readonly attribution = 'Buildings: (c) OpenStreetMap contributors (ODbL)';

  constructor(private endpoints = ENDPOINTS, private timeoutS = 60) {}

  async fetchBuildings(bbox: BBox, opts: FetchOptions = {}): Promise<BuildingFeature[]> {
    const bb = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
    const query =
      `[out:json][timeout:${this.timeoutS}];` +
      `(way["building"](${bb});relation["building"]["type"="multipolygon"](${bb}););` +
      `out tags geom;`;

    opts.onProgress?.(0, 1);
    const json = await this.request(query, opts.signal);
    opts.onProgress?.(1, 1);

    const features: BuildingFeature[] = [];
    for (const el of (json.elements ?? []) as OverpassElement[]) {
      const feature = el.type === 'way' ? fromWay(el) : fromRelation(el);
      if (feature) features.push(feature);
    }
    return features;
  }

  private async request(query: string, signal?: AbortSignal): Promise<{ elements?: unknown[]; remark?: string }> {
    // Keyed by host: mirrors fail in different ways and reporting only the last
    // one makes an outage look like a rate limit, which sends you chasing the
    // wrong problem.
    const failures = new Map<string, string>();
    const deadline = Date.now() + TOTAL_BUDGET_MS;

    for (let round = 0; round < ROUNDS; round++) {
      for (const endpoint of this.endpoints) {
        signal?.throwIfAborted();
        if (Date.now() >= deadline) {
          failures.set('(gave up)', `no answer within ${TOTAL_BUDGET_MS / 1000}s`);
          throw new Error(describe(failures));
        }

        const attempt = AbortSignal.timeout(
          Math.min(ATTEMPT_TIMEOUT_MS, Math.max(1000, deadline - Date.now())),
        );
        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              'User-Agent': USER_AGENT,
            },
            body: new URLSearchParams({ data: query }).toString(),
            signal: signal ? AbortSignal.any([signal, attempt]) : attempt,
          });

          if (!res.ok) {
            // 4xx other than rate limiting means the query itself is wrong;
            // retrying it nine times across three hosts helps nobody.
            if (!RETRYABLE.has(res.status)) {
              const body = (await res.text()).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
              throw new Error(`Overpass rejected the query (HTTP ${res.status}): ${body.slice(0, 200)}`);
            }
            failures.set(host(endpoint), `HTTP ${res.status}`);
            continue;
          }

          const json = await res.json();
          // A 200 can still carry a partial failure in `remark`.
          if (json.remark && !json.elements?.length) {
            failures.set(host(endpoint), json.remark);
            continue;
          }
          return json;
        } catch (err) {
          // Our own budget firing looks like an abort; the caller's does not.
          if ((err as Error)?.name === 'AbortError' && signal?.aborted) throw err;
          if ((err as Error)?.message?.startsWith('Overpass rejected')) throw err;
          const why = (err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError'
            ? 'timed out'
            : `unreachable (${(err as Error).message})`;
          failures.set(host(endpoint), why);
        }
      }

      const wait = BACKOFF_MS[round];
      if (wait !== undefined && Date.now() + wait < deadline) await delay(wait, signal);
    }

    throw new Error(describe(failures));
  }
}

function describe(failures: Map<string, string>): string {
  const detail = [...failures].map(([h, why]) => `${h}: ${why}`).join('; ');
  return `No Overpass server answered -- ${detail}. These are free public services ` +
    `that rate-limit and occasionally go down. Try a smaller area, or wait a few minutes.`;
}

const host = (url: string) => {
  try { return new URL(url).host; } catch { return url; }
};

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal!.reason); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function fromWay(el: OverpassElement): BuildingFeature | null {
  if (!el.geometry || el.geometry.length < 4) return null;
  const ring = closeRing(el.geometry.map((n) => [n.lon, n.lat] as [number, number]));
  if (ring.length < 4) return null;
  return { ring, ...heightOf(el.tags ?? {}), kind: el.tags?.building, name: el.tags?.name };
}

function fromRelation(el: OverpassElement): BuildingFeature | null {
  if (!el.members) return null;

  const outers = stitchRings(collect(el.members, 'outer'));
  if (outers.length === 0) return null;
  const inners = stitchRings(collect(el.members, 'inner'));

  // Keep the largest outer ring; a relation with several disjoint outers is rare
  // enough that treating them as one building is not worth the complexity.
  outers.sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)));
  const ring = outers[0];

  return {
    ring,
    holes: inners.filter((h) => h.length >= 4),
    ...heightOf(el.tags ?? {}),
    kind: el.tags?.building,
    name: el.tags?.name,
  };
}

function collect(
  members: NonNullable<OverpassElement['members']>, role: string,
): Array<Array<[number, number]>> {
  return members
    .filter((m) => m.role === role && m.geometry && m.geometry.length >= 2)
    .map((m) => m.geometry!.map((n) => [n.lon, n.lat] as [number, number]));
}

/**
 * Joins way fragments end-to-end into closed rings.
 *
 * A multipolygon's outline is usually split across several ways, in arbitrary
 * order and arbitrary direction, so each fragment has to be matched against the
 * open ring's current endpoints and possibly reversed before it fits.
 */
function stitchRings(segments: Array<Array<[number, number]>>): Array<Array<[number, number]>> {
  const pending = segments.slice();
  const rings: Array<Array<[number, number]>> = [];

  while (pending.length > 0) {
    let ring = pending.shift()!.slice();

    for (let guard = 0; guard < segments.length + 1; guard++) {
      if (samePoint(ring[0], ring[ring.length - 1])) break;   // closed

      const tail = ring[ring.length - 1];
      const i = pending.findIndex(
        (s) => samePoint(s[0], tail) || samePoint(s[s.length - 1], tail),
      );
      if (i === -1) break;                                    // dangling; give up on this ring

      const next = pending.splice(i, 1)[0];
      const oriented = samePoint(next[0], tail) ? next : next.slice().reverse();
      ring = ring.concat(oriented.slice(1));
    }

    if (samePoint(ring[0], ring[ring.length - 1]) && ring.length >= 4) rings.push(ring);
  }
  return rings;
}

const samePoint = (a: [number, number], b: [number, number]) =>
  Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;

function closeRing(ring: Array<[number, number]>): Array<[number, number]> {
  if (ring.length === 0) return ring;
  if (!samePoint(ring[0], ring[ring.length - 1])) ring.push([...ring[0]] as [number, number]);
  return ring;
}

function signedArea(ring: Array<[number, number]>): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += (ring[j][0] - ring[i][0]) * (ring[j][1] + ring[i][1]);
  }
  return sum / 2;
}

/* ---- Height inference ---- */

export interface HeightResult {
  heightM: number;
  heightSource: 'tag' | 'levels' | 'inferred';
}

export function heightOf(tags: Record<string, string>): HeightResult {
  const explicit = parseLength(tags.height ?? tags['building:height']);
  if (explicit !== null && explicit > 0) {
    return { heightM: clampHeight(explicit), heightSource: 'tag' };
  }

  const kind = tags.building ?? 'yes';
  const perLevel = LEVEL_HEIGHT_M[kind] ?? DEFAULT_LEVEL_HEIGHT_M;

  const levels = parseNumber(tags['building:levels']);
  if (levels !== null && levels > 0) {
    const roof = parseNumber(tags['roof:levels']) ?? 0;
    return { heightM: clampHeight((levels + roof * 0.6) * perLevel), heightSource: 'levels' };
  }

  const assumed = DEFAULT_LEVELS[kind] ?? FALLBACK_LEVELS;
  return { heightM: clampHeight(assumed * perLevel), heightSource: 'inferred' };
}

/** Handles "24", "24 m", "24m", "80'", "80 ft" -- all of which appear in OSM. */
function parseLength(raw: string | undefined): number | null {
  if (!raw) return null;
  const text = raw.trim().toLowerCase();

  const feet = text.match(/^([\d.]+)\s*(?:'|ft|feet)$/);
  if (feet) return Number(feet[1]) * 0.3048;

  const metres = text.match(/^([\d.]+)\s*(?:m|metres?|meters?)?$/);
  if (metres) {
    const v = Number(metres[1]);
    return Number.isFinite(v) ? v : null;
  }
  return null;
}

function parseNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const v = Number(raw.trim());
  return Number.isFinite(v) ? v : null;
}

/** Guards against typos like `height=1000` on a corner shop. */
const clampHeight = (m: number) => Math.max(1.5, Math.min(830, m));
