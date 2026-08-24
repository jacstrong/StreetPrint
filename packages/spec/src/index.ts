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
  /** Lakes and sea, plus canals, streams and ditches drawn as centrelines. */
  water: boolean;
  roads: boolean;
  railways: boolean;
  /** Runways, taxiways and aprons. */
  aeroways: boolean;
  /** Parks, woods and other green space. */
  green: boolean;
  /** Engraved contour lines on the land. */
  contours: boolean;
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
  /**
   * Extra multiplier on building heights, applied on top of zExaggeration.
   * Terrain often wants exaggerating while buildings do not, so this dials
   * them back independently.
   */
  buildingHeightScale: number;
  /** What to do with footprints too narrow to print at the chosen scale. */
  thinBuildings: 'widen' | 'drop' | 'keep';
  /**
   * Emit water, roads, rail and paved areas as separate solids filling their own
   * recesses, so a multi-material printer can give each its own filament. The
   * single-material geometry is unchanged either way -- this adds parts, it does
   * not remove the impressions.
   */
  multiMaterial: boolean;
  /**
   * Roof handling. 'auto' infers a shape from size and type where none is
   * mapped, which is nearly everywhere; 'tagged' uses only what the data says;
   * 'flat' keeps every building a box.
   */
  roofs: 'auto' | 'tagged' | 'flat';
  /** Pitch used for inferred roofs, in radians. */
  roofPitchRad: number;
}

/** How the map layers are rendered into the printed surface. */
export interface SurfaceSettings {
  /** Treat everything at or below sea level as ocean. Coastlines are linear in
   *  OSM, not polygons, so the elevation raster is the practical way to find
   *  the sea. Inland water still comes from OSM polygons. */
  seaFromElevation: boolean;
  /** How far the water surface sits below its shoreline, in printed mm. */
  waterDropMm: number;
  /** Height of the shoreline-following ripples, in printed mm. 0 for flat water. */
  waveAmplitudeMm: number;
  /** Distance between ripple crests, in printed mm. */
  waveSpacingMm: number;
  /** Depth of a road groove, in printed mm. */
  roadDepthMm: number;
  /** Narrow roads widen to this so the groove survives the nozzle. */
  minRoadWidthMm: number;
  /** Highest road rank to include: 0 motorway only, 6 every mapped street. */
  maxRoadRank: number;
  /** Depth of a railway groove. Deeper than roads so the two read apart. */
  railDepthMm: number;
  /** Depth of paved airport surfaces, which are areas rather than channels. */
  pavedDepthMm: number;
  /** Depth of parks and woods. Shallow, so it reads as texture not a hole. */
  greenDepthMm: number;
  /**
   * How far a road or railway crossing water rides above it, in printed mm.
   *
   * A real bridge deck with a gap beneath would be a sub-millimetre span and
   * would snap, so crossings are causeways. 0 leaves them out.
   */
  bridgeClearanceMm: number;
  /** Contour spacing in real metres. 0 turns contours off. */
  contourIntervalM: number;
  contourDepthMm: number;
  contourWidthMm: number;
}

export interface SourceSettings {
  elevation: string;
  /** Provider for OSM vector data: water, roads, and OSM-sourced footprints. */
  osm: string;
  /**
   * Where building footprints come from. Water and roads always come from OSM
   * regardless -- Overture's other themes are not wired up.
   */
  buildings: 'overpass' | 'overture';
}

export interface ModelSpec {
  version: typeof SPEC_VERSION;
  bbox: BBox;
  /** Samples across the longest axis. Preview ~192, print ~512+. */
  resolution: number;
  layers: LayerFlags;
  print: PrintSettings;
  sources: SourceSettings;
  surface: SurfaceSettings;
  /** Title on the nameplate. Also names the exported file. */
  label?: string;
  /** Second line on the nameplate. Defaults to the centre coordinates. */
  labelSubtitle?: string;
  /**
   * Caps how deep water is allowed to go, in metres below zero. null leaves the
   * source bathymetry alone.
   *
   * Global terrain tiles carry ocean depth from very coarse datasets -- the
   * Hudson beside Manhattan comes through as 169 m deep when it is nearer 20 --
   * and one deep cell drags the whole model's vertical range down, thickening
   * the base and flattening the land. Left off by default because plenty of
   * genuine land sits below sea level (Death Valley at -86 m), and clamping
   * would quietly erase it.
   */
  waterDepthM?: number | null;
}

export const DEFAULT_SPEC: Omit<ModelSpec, 'bbox'> = {
  version: SPEC_VERSION,
  resolution: 192,
  layers: {
    terrain: true, buildings: false, water: false, roads: false,
    railways: false, aeroways: false, green: false, contours: false, label: false,
  },
  print: {
    sizeMm: 150,
    baseThicknessMm: 3,
    zExaggeration: 1.5,
    nozzleMm: 0.4,
    minPerimeters: 2,
    buildingHeightScale: 1,
    thinBuildings: 'widen',
    multiMaterial: false,
    roofs: 'auto',
    roofPitchRad: (30 * Math.PI) / 180,
  },
  sources: { elevation: 'terrarium', osm: 'overpass', buildings: 'overture' },
  surface: {
    seaFromElevation: true,
    waterDropMm: 0.9,
    waveAmplitudeMm: 0.22,
    waveSpacingMm: 3,
    roadDepthMm: 0.5,
    minRoadWidthMm: 1,
    maxRoadRank: 5,
    railDepthMm: 0.7,
    pavedDepthMm: 0.25,
    greenDepthMm: 0.2,
    bridgeClearanceMm: 0.4,
    contourIntervalM: 0,
    contourDepthMm: 0.3,
    contourWidthMm: 0.6,
  },
  waterDepthM: null,
};

export function makeSpec(bbox: BBox, overrides: Partial<ModelSpec> = {}): ModelSpec {
  return {
    ...DEFAULT_SPEC,
    bbox,
    ...overrides,
    layers: { ...DEFAULT_SPEC.layers, ...overrides.layers },
    print: { ...DEFAULT_SPEC.print, ...overrides.print },
    sources: { ...DEFAULT_SPEC.sources, ...overrides.sources },
    surface: { ...DEFAULT_SPEC.surface, ...overrides.surface },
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
