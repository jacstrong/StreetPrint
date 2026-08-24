import type { BBox, PrintSettings } from '@street-print/spec';
import { groundExtent, metersPerDegreeLat, metersPerDegreeLon } from './geo.ts';

/**
 * The one mapping from geography to printed millimetres.
 *
 * Terrain builds it; buildings, water, roads and the base label all consume the
 * same instance. That is what keeps layers registered with each other -- there is
 * exactly one place where "where does this go in the print" is decided.
 *
 * Model space: X east, Y north, Z up. Origin at the horizontal centre of the
 * model, with Z=0 at the bottom of the base slab.
 */
export interface ModelFrame {
  bbox: BBox;
  centerLat: number;
  centerLon: number;
  widthM: number;
  heightM: number;
  widthMm: number;
  heightMm: number;
  /** Horizontal scale factor. Multiply real metres by this to get model mm. */
  mmPerMeter: number;
  minElevM: number;
  maxElevM: number;
  baseThicknessMm: number;
  zExaggeration: number;
}

/**
 * Forces a frame onto a scale and elevation datum it would not choose itself.
 *
 * Tiles of one model must share both. Left to itself each tile would scale to
 * its own longest side and zero its own lowest point, so neighbouring tiles
 * would come out at different scales with their surfaces at different heights,
 * and nothing would line up at the seams.
 */
export interface FrameDatum {
  mmPerMeter: number;
  minElevM: number;
  maxElevM: number;
}

export function makeFrame(
  bbox: BBox,
  minElevM: number,
  maxElevM: number,
  print: PrintSettings,
  datum?: FrameDatum,
): ModelFrame {
  const { widthM, heightM, centerLat, centerLon } = groundExtent(bbox);
  // sizeMm is the longest horizontal dimension; the other follows true ground aspect.
  const mmPerMeter = datum?.mmPerMeter ?? print.sizeMm / Math.max(widthM, heightM);
  if (datum) {
    minElevM = datum.minElevM;
    maxElevM = datum.maxElevM;
  }
  return {
    bbox, centerLat, centerLon, widthM, heightM,
    widthMm: widthM * mmPerMeter,
    heightMm: heightM * mmPerMeter,
    mmPerMeter,
    minElevM, maxElevM,
    baseThicknessMm: print.baseThicknessMm,
    zExaggeration: print.zExaggeration,
  };
}

/** Geographic coordinate to model millimetres in the XY plane. */
export function lonLatToMm(f: ModelFrame, lon: number, lat: number): [number, number] {
  const x = (lon - f.centerLon) * metersPerDegreeLon(f.centerLat) * f.mmPerMeter;
  const y = (lat - f.centerLat) * metersPerDegreeLat(f.centerLat) * f.mmPerMeter;
  return [x, y];
}

/** Inverse of lonLatToMm, for reading ground height back under clipped geometry. */
export function mmToLonLat(f: ModelFrame, x: number, y: number): [number, number] {
  const lon = f.centerLon + x / (metersPerDegreeLon(f.centerLat) * f.mmPerMeter);
  const lat = f.centerLat + y / (metersPerDegreeLat(f.centerLat) * f.mmPerMeter);
  return [lon, lat];
}

/** Real-world elevation in metres to model Z in millimetres. */
export function elevToMm(f: ModelFrame, elevM: number): number {
  return f.baseThicknessMm + (elevM - f.minElevM) * f.mmPerMeter * f.zExaggeration;
}

/** Real-world vertical distance (e.g. a building height) to model millimetres. */
export function heightToMm(f: ModelFrame, meters: number): number {
  return meters * f.mmPerMeter * f.zExaggeration;
}

/** Representative-fraction denominator, i.e. the N in 1:N. */
export function scaleDenominator(f: ModelFrame): number {
  return 1000 / f.mmPerMeter;
}
