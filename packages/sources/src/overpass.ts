import type { BBox } from '@street-print/spec';
import type { RoofShape } from '@street-print/core';
import type {
  BuildingFeature, FetchOptions, LineFeature, OsmFeatures, OsmSource,
  RoadFeature, WaterFeature,
} from './types.ts';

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

/**
 * Overpass reports transient trouble as 429 and 5xx.
 *
 * 504 is deliberately absent: it means the server itself gave up part way
 * through, so the query was too expensive for it. Re-running exactly that query
 * -- here or against a mirror -- just makes more machines grind through the same
 * work before failing the same way.
 */
const RETRYABLE = new Set([429, 500, 502, 503]);
const TOO_HEAVY = 504;
const ROUNDS = 2;
const BACKOFF_MS = [1500];

/**
 * Server-side query budget, in seconds, and the matching client ceiling.
 *
 * These must agree. An earlier version told Overpass `[timeout:60]` while
 * aborting at 25s, so a heavy query was cancelled just as the server finished
 * the expensive part -- then retried, making it do the same work again. Giving
 * the client a little more room than the server means the server is always the
 * one to decide a query is too much.
 */
const QUERY_TIMEOUT_S = 55;
const ATTEMPT_TIMEOUT_MS = (QUERY_TIMEOUT_S + 10) * 1000;

/**
 * Ceiling on the whole fetch, across every retry and mirror.
 *
 * Without this, a full outage costs rounds x endpoints x connect-timeout before
 * the caller hears anything -- minutes of a spinner for a model whose terrain
 * was ready in under a second. Bounded failure beats exhaustive retrying.
 */
const TOTAL_BUDGET_MS = 140_000;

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

/**
 * Road classes worth printing, with fallback widths in metres.
 *
 * Service roads, footpaths and cycleways are excluded at the query: they are
 * never resolvable at these scales and they dominate the response size in a
 * city. Rank orders importance so the UI can thin the network down as the
 * printed scale gets coarser.
 */
const ROAD_CLASSES: Record<string, { rank: number; widthM: number }> = {
  motorway: { rank: 0, widthM: 24 },  motorway_link: { rank: 1, widthM: 9 },
  trunk: { rank: 1, widthM: 18 },     trunk_link: { rank: 2, widthM: 8 },
  primary: { rank: 2, widthM: 15 },   primary_link: { rank: 3, widthM: 7 },
  secondary: { rank: 3, widthM: 12 }, secondary_link: { rank: 4, widthM: 7 },
  tertiary: { rank: 4, widthM: 10 },  tertiary_link: { rank: 5, widthM: 6 },
  residential: { rank: 5, widthM: 8 },
  unclassified: { rank: 5, widthM: 7 },
  living_street: { rank: 6, widthM: 6 },
  pedestrian: { rank: 6, widthM: 5 },
};

const ROAD_FILTER = Object.keys(ROAD_CLASSES).join('|');

/**
 * Railway corridors worth drawing, with typical corridor widths in metres.
 *
 * A single standard-gauge track occupies far more than its 1.435 m gauge once
 * ballast and clearance are counted, so these are corridor widths rather than
 * track widths. Yards and sidings are narrower per track but there are more of
 * them; `tracks` refines it where mapped.
 */
const RAIL_CLASSES: Record<string, number> = {
  rail: 6, light_rail: 5, tram: 4, narrow_gauge: 4,
  subway: 5, preserved: 5, funicular: 4, monorail: 4,
};
const RAIL_FILTER = Object.keys(RAIL_CLASSES).join('|');
/** Sidings and yard tracks: same gauge, much less clearance around them. */
const RAIL_SERVICE_WIDTH_M = 4;
const TRACK_WIDTH_M = 4.5;

/** Linear waterways, with default widths where none is tagged. */
const WATERWAY_CLASSES: Record<string, number> = {
  canal: 8, river: 16, stream: 3, ditch: 2, drain: 2,
};
const WATERWAY_FILTER = Object.keys(WATERWAY_CLASSES).join('|');

/** Airport surfaces. Runways almost always carry a real `width`. */
const AEROWAY_CLASSES: Record<string, number> = {
  runway: 45, taxiway: 23, taxilane: 15,
};
const AEROWAY_FILTER = Object.keys(AEROWAY_CLASSES).join('|');

/**
 * Green space, as a single filter. Parks and woods are the last large blank
 * areas on a city model once buildings, water and roads are in.
 */
const GREEN_TAGS: Array<[string, string[]]> = [
  ['leisure', ['park', 'garden', 'recreation_ground', 'golf_course', 'pitch', 'common']],
  ['landuse', ['grass', 'forest', 'meadow', 'village_green', 'cemetery', 'orchard', 'allotments']],
  ['natural', ['wood', 'scrub', 'grassland', 'heath']],
];

/** Typical width of one traffic lane, for deriving width from a lane count. */
const LANE_WIDTH_M = 3.2;

interface OverpassNode { lat: number; lon: number }
interface OverpassElement {
  type: 'way' | 'relation' | 'node';
  id: number;
  tags?: Record<string, string>;
  geometry?: OverpassNode[];
  members?: Array<{ type: string; role: string; geometry?: OverpassNode[] }>;
}

export class OverpassSource implements OsmSource {
  readonly id = 'overpass';
  readonly name = 'OpenStreetMap (Overpass)';
  readonly attribution = 'Buildings: (c) OpenStreetMap contributors (ODbL)';

  constructor(private endpoints = ENDPOINTS, private timeoutS = QUERY_TIMEOUT_S) {}

  async fetchFeatures(bbox: BBox, opts: FetchOptions = {}): Promise<OsmFeatures> {
    const bb = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;

    // One round trip for every layer. Three separate queries tripled the
    // request rate against a free service for no benefit.
    const query =
      `[out:json][timeout:${this.timeoutS}];(` +
        `way["building"](${bb});` +
        `relation["building"]["type"="multipolygon"](${bb});` +
        `way["natural"="water"](${bb});` +
        `relation["natural"="water"]["type"="multipolygon"](${bb});` +
        `way["landuse"="reservoir"](${bb});` +
        `way["waterway"="riverbank"](${bb});` +
        `way["highway"~"^(${ROAD_FILTER})$"](${bb});` +
        `way["railway"~"^(${RAIL_FILTER})$"](${bb});` +
        `way["waterway"~"^(${WATERWAY_FILTER})$"](${bb});` +
        `way["aeroway"~"^(${AEROWAY_FILTER}|apron)$"](${bb});` +
        `relation["aeroway"="apron"]["type"="multipolygon"](${bb});` +
        GREEN_TAGS.map(([key, values]) =>
          `way["${key}"~"^(${values.join('|')})$"](${bb});` +
          `relation["${key}"~"^(${values.join('|')})$"]["type"="multipolygon"](${bb});`).join('') +
        `way["building:part"](${bb});` +
      `);out tags geom;`;

    opts.onProgress?.(0, 1);
    const json = await this.request(query, opts.signal);
    opts.onProgress?.(1, 1);

    const buildings: BuildingFeature[] = [];
    const water: WaterFeature[] = [];
    const waterways: LineFeature[] = [];
    const roads: RoadFeature[] = [];
    const railways: LineFeature[] = [];
    const aeroways: LineFeature[] = [];
    const pavedAreas: WaterFeature[] = [];
    const greenAreas: WaterFeature[] = [];
    const buildingParts: BuildingFeature[] = [];

    const asArea = (el: OverpassElement, tags: Record<string, string>) => {
      const f = el.type === 'way' ? fromWay(el) : fromRelation(el);
      return f ? { ring: f.ring, holes: f.holes, kind: tags.aeroway ?? waterKind(tags), name: f.name } : null;
    };

    for (const el of (json.elements ?? []) as OverpassElement[]) {
      const tags = el.tags ?? {};

      if (tags.highway) {
        const road = toRoad(el, tags);
        if (road) roads.push(road);

      } else if (tags.railway) {
        const line = toLine(el, tags.railway, railWidth(tags));
        if (line) railways.push(line);

      } else if (tags.aeroway === 'apron') {
        const area = asArea(el, tags);
        if (area) pavedAreas.push(area);

      } else if (tags.aeroway && AEROWAY_CLASSES[tags.aeroway] !== undefined) {
        // Runways are usually centrelines but are sometimes drawn as areas.
        if (isClosed(el)) {
          const area = asArea(el, tags);
          if (area) pavedAreas.push(area);
        } else {
          const line = toLine(el, tags.aeroway, widthFrom(tags, AEROWAY_CLASSES[tags.aeroway]));
          if (line) aeroways.push(line);
        }

      } else if (tags['building:part'] && tags['building:part'] !== 'no') {
        const b = el.type === 'way' ? fromWay(el) : fromRelation(el);
        if (b) buildingParts.push(b);

      } else if (tags.building) {
        const b = el.type === 'way' ? fromWay(el) : fromRelation(el);
        if (b) buildings.push(b);

      } else if (isWater(tags)) {
        const w = el.type === 'way' ? fromWay(el) : fromRelation(el);
        if (w) water.push({ ring: w.ring, holes: w.holes, kind: waterKind(tags), name: w.name });

      } else if (greenKind(tags)) {
        const area = asArea(el, tags);
        if (area) greenAreas.push({ ...area, kind: greenKind(tags)! });

      } else if (tags.waterway && WATERWAY_CLASSES[tags.waterway] !== undefined) {
        // A closed waterway is the bank of a wide one, so treat it as an area.
        if (isClosed(el)) {
          const w = el.type === 'way' ? fromWay(el) : fromRelation(el);
          if (w) water.push({ ring: w.ring, holes: w.holes, kind: tags.waterway, name: w.name });
        } else {
          const line = toLine(el, tags.waterway, widthFrom(tags, WATERWAY_CLASSES[tags.waterway]));
          if (line) waterways.push(line);
        }
      }
    }

    return {
      buildings, buildingParts, water, waterways, roads, railways,
      aeroways, pavedAreas, greenAreas,
      bbox, fetchedAt: Date.now(),
    };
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
            if (res.status === TOO_HEAVY) throw new Error(tooHeavy());
            // 4xx other than rate limiting means the query itself is wrong;
            // retrying it repeatedly across hosts helps nobody.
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
          if (signal?.aborted) throw err;
          if ((err as Error)?.message?.startsWith('Overpass rejected')) throw err;
          if ((err as Error)?.message?.startsWith(TOO_HEAVY_PREFIX)) throw err;
          // A timeout means the query was too heavy, not that the host is bad.
          // Retrying it against every mirror just makes several servers grind
          // through the same work, so stop and tell the user something useful.
          if ((err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError') {
            throw new Error(tooHeavy());
          }
          failures.set(host(endpoint), `unreachable (${(err as Error).message})`);
        }
      }

      const wait = BACKOFF_MS[round];
      if (wait !== undefined && Date.now() + wait < deadline) await delay(wait, signal);
    }

    throw new Error(describe(failures));
  }
}

const TOO_HEAVY_PREFIX = 'OpenStreetMap could not return this area';

function tooHeavy(): string {
  return `${TOO_HEAVY_PREFIX} within ${QUERY_TIMEOUT_S}s. Either it holds an unusual amount ` +
    `of map data, or the public servers are busy. Try a smaller area, or the same one again ` +
    `in a minute.`;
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
  const tags = el.tags ?? {};
  return {
    ring, ...heightOf(tags), ...roofOf(tags),
    kind: tags.building, name: tags.name,
  };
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

  const tags = el.tags ?? {};
  return {
    ring,
    holes: inners.filter((h) => h.length >= 4),
    ...heightOf(tags),
    ...roofOf(tags),
    kind: tags.building,
    name: tags.name,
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

/**
 * OSM roof:shape values mapped onto the shapes we can actually build.
 *
 * The tag has a long tail of decorative forms. Anything domed or conical
 * becomes a pyramid, anything with a ridge becomes a gable: at 1:10,000 the
 * distinction between a gambrel and a saltbox is well under a nozzle width.
 */
const ROOF_SHAPES: Record<string, RoofShape> = {
  flat: 'flat',
  skillion: 'skillion', lean_to: 'skillion', shed: 'skillion',
  gabled: 'gabled', gambrel: 'gabled', saltbox: 'gabled',
  'half-hipped': 'gabled', 'side_hipped': 'gabled',
  hipped: 'hipped', mansard: 'hipped', 'hipped-and-gabled': 'hipped',
  pyramidal: 'pyramidal', dome: 'pyramidal', onion: 'pyramidal',
  cone: 'pyramidal', round: 'pyramidal', conical: 'pyramidal',
};

function roofOf(tags: Record<string, string>): {
  roofShape: RoofShape | null;
  roofHeightM: number | null;
} {
  const shape = ROOF_SHAPES[tags['roof:shape'] ?? ''] ?? null;

  let roofHeightM = parseLength(tags['roof:height']);
  if (roofHeightM === null) {
    const levels = parseNumber(tags['roof:levels']);
    if (levels !== null && levels > 0) roofHeightM = levels * 2.5;
  }
  return { roofShape: shape, roofHeightM: roofHeightM && roofHeightM > 0 ? roofHeightM : null };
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

function greenKind(tags: Record<string, string>): string | null {
  for (const [key, values] of GREEN_TAGS) {
    const v = tags[key];
    if (v && values.includes(v)) return v;
  }
  return null;
}

function isClosed(el: OverpassElement): boolean {
  const g = el.geometry;
  if (el.type !== 'way' || !g || g.length < 4) return el.type === 'relation';
  return Math.abs(g[0].lat - g[g.length - 1].lat) < 1e-9
    && Math.abs(g[0].lon - g[g.length - 1].lon) < 1e-9;
}

function toLine(el: OverpassElement, kind: string, width: {
  widthM: number; widthSource: LineFeature['widthSource'];
}): LineFeature | null {
  if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) return null;
  return {
    line: el.geometry.map((n) => [n.lon, n.lat]),
    widthM: width.widthM,
    widthSource: width.widthSource,
    kind,
    name: el.tags?.name,
  };
}

function widthFrom(tags: Record<string, string>, fallbackM: number): {
  widthM: number; widthSource: LineFeature['widthSource'];
} {
  const tagged = parseLength(tags.width);
  if (tagged !== null && tagged > 0.3 && tagged < 200) {
    return { widthM: tagged, widthSource: 'tag' };
  }
  return { widthM: fallbackM, widthSource: 'default' };
}

/** Rail corridors widen with track count, and narrow for sidings and yards. */
function railWidth(tags: Record<string, string>): {
  widthM: number; widthSource: LineFeature['widthSource'];
} {
  const tagged = parseLength(tags.width);
  if (tagged !== null && tagged > 0.3 && tagged < 200) {
    return { widthM: tagged, widthSource: 'tag' };
  }

  const tracks = parseNumber(tags.tracks);
  if (tracks !== null && tracks >= 1 && tracks <= 40) {
    return { widthM: Math.max(3, tracks * TRACK_WIDTH_M), widthSource: 'lanes' };
  }

  if (tags.service) return { widthM: RAIL_SERVICE_WIDTH_M, widthSource: 'default' };
  return { widthM: RAIL_CLASSES[tags.railway] ?? 5, widthSource: 'default' };
}

function isWater(tags: Record<string, string>): boolean {
  return tags.natural === 'water'
    || tags.landuse === 'reservoir'
    || tags.waterway === 'riverbank';
}

function waterKind(tags: Record<string, string>): string {
  return tags.water ?? tags.natural ?? tags.landuse ?? tags.waterway ?? 'water';
}

function toRoad(el: OverpassElement, tags: Record<string, string>): RoadFeature | null {
  if (el.type !== 'way' || !el.geometry || el.geometry.length < 2) return null;
  const spec = ROAD_CLASSES[tags.highway];
  if (!spec) return null;

  const { widthM, widthSource } = roadWidth(tags, spec.widthM);
  return {
    line: el.geometry.map((n) => [n.lon, n.lat]),
    widthM,
    widthSource,
    kind: tags.highway,
    rank: spec.rank,
    name: tags.name,
  };
}

/**
 * Road width, preferring what the data says over what the class implies.
 *
 * A tagged `width` wins; failing that a lane count is a good proxy, since a
 * six-lane secondary really is twice a two-lane one and that difference is
 * visible at print scale.
 */
function roadWidth(
  tags: Record<string, string>, fallbackM: number,
): { widthM: number; widthSource: RoadFeature['widthSource'] } {
  const tagged = parseLength(tags.width ?? tags['carriageway_width']);
  if (tagged !== null && tagged > 0.5 && tagged < 100) {
    return { widthM: tagged, widthSource: 'tag' };
  }

  const lanes = parseNumber(tags.lanes);
  if (lanes !== null && lanes >= 1 && lanes <= 24) {
    return { widthM: lanes * LANE_WIDTH_M, widthSource: 'lanes' };
  }

  return { widthM: fallbackM, widthSource: 'default' };
}
