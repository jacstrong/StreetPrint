/**
 * ModelSpec is the single serializable description of a printable model.
 *
 * Everything downstream is a pure function of it: the browser renders a preview
 * from a spec, and (later) a server renders the paid high-res model from the
 * *same* spec. Persist it, put it in a URL, attach it to an order.
 */

export const SPEC_VERSION = 1 as const;

export interface BBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** Which optional layers to include. Only `terrain` is implemented in v1. */
export interface LayerFlags {
  terrain: boolean;
  buildings: boolean;
  water: boolean;
  roads: boolean;
  label: boolean;
}

export interface PrintSettings {
  /** Longest horizontal dimension of the finished print, in mm. */
  sizeMm: number;
  /** Solid slab beneath the lowest terrain point, in mm. */
  baseThicknessMm: number;
  /** Vertical exaggeration. 1 = true scale. Cities usually want 1.5-2. */
  zExaggeration: number;
  /** Nozzle diameter, drives the minimum-feature warnings. */
  nozzleMm: number;
  /** Perimeters at minimum; wall must be >= nozzleMm * this to print. */
  minPerimeters: number;
}

export interface SourceSettings {
  elevation: string;
  buildings: string;
}

export interface ModelSpec {
  version: typeof SPEC_VERSION;
  bbox: BBox;
  /** Samples across the longest axis. Preview ~192, print ~512+. */
  resolution: number;
  layers: LayerFlags;
  print: PrintSettings;
  sources: SourceSettings;
  /** Free text engraved on the base rim once the label layer lands. */
  label?: string;
}

export const DEFAULT_SPEC: Omit<ModelSpec, 'bbox'> = {
  version: SPEC_VERSION,
  resolution: 192,
  layers: { terrain: true, buildings: false, water: false, roads: false, label: false },
  print: {
    sizeMm: 150,
    baseThicknessMm: 3,
    zExaggeration: 1.5,
    nozzleMm: 0.4,
    minPerimeters: 2,
  },
  sources: { elevation: 'terrarium', buildings: 'overpass' },
};

export function makeSpec(bbox: BBox, overrides: Partial<ModelSpec> = {}): ModelSpec {
  return {
    ...DEFAULT_SPEC,
    bbox,
    ...overrides,
    layers: { ...DEFAULT_SPEC.layers, ...overrides.layers },
    print: { ...DEFAULT_SPEC.print, ...overrides.print },
    sources: { ...DEFAULT_SPEC.sources, ...overrides.sources },
  };
}

/* ---- URL round-tripping, so any model is a shareable permalink ---- */

export function specToHash(spec: ModelSpec): string {
  return encodeURIComponent(JSON.stringify(spec));
}

export function specFromHash(hash: string): ModelSpec | null {
  try {
    const parsed = JSON.parse(decodeURIComponent(hash.replace(/^#/, '')));
    if (parsed?.version !== SPEC_VERSION || !parsed.bbox) return null;
    return makeSpec(parsed.bbox, parsed);
  } catch {
    return null;
  }
}

export function isValidBBox(b: BBox): boolean {
  return (
    b.east > b.west &&
    b.north > b.south &&
    b.west >= -180 && b.east <= 180 &&
    b.south >= -85 && b.north <= 85
  );
}
