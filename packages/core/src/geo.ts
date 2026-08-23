import type { BBox } from '@street-print/spec';

/** Web Mercator ground resolution at the equator, metres per pixel at z0/256px. */
export const EQUATOR_RES = 156543.033928;

const D2R = Math.PI / 180;

/**
 * Metres per degree of latitude/longitude on the WGS84 ellipsoid.
 *
 * This is the correction that matters most: Web Mercator stretches by 1/cos(lat),
 * so a bbox that looks square on screen is NOT square on the ground. Skipping this
 * makes the printed model's scale bar a lie -- badly so above ~45 degrees.
 */
export function metersPerDegreeLat(lat: number): number {
  const r = lat * D2R;
  return 111132.92 - 559.82 * Math.cos(2 * r) + 1.175 * Math.cos(4 * r) - 0.0023 * Math.cos(6 * r);
}

export function metersPerDegreeLon(lat: number): number {
  const r = lat * D2R;
  return 111412.84 * Math.cos(r) - 93.5 * Math.cos(3 * r) + 0.118 * Math.cos(5 * r);
}

export interface GroundExtent {
  widthM: number;
  heightM: number;
  centerLat: number;
  centerLon: number;
  /** widthM / heightM -- how far off square the bbox really is. */
  aspect: number;
}

export function groundExtent(bbox: BBox): GroundExtent {
  const centerLat = (bbox.north + bbox.south) / 2;
  const centerLon = (bbox.east + bbox.west) / 2;
  const widthM = (bbox.east - bbox.west) * metersPerDegreeLon(centerLat);
  const heightM = (bbox.north - bbox.south) * metersPerDegreeLat(centerLat);
  return { widthM, heightM, centerLat, centerLon, aspect: widthM / heightM };
}

/* ---- Web Mercator, normalised to the unit square (0,0 = NW) ---- */

export function lonToMercX(lon: number): number {
  return (lon + 180) / 360;
}

export function latToMercY(lat: number): number {
  const s = Math.sin(Math.max(-85.05112878, Math.min(85.05112878, lat)) * D2R);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

export function mercXToLon(x: number): number {
  return x * 360 - 180;
}

export function mercYToLat(y: number): number {
  const n = Math.PI * (1 - 2 * y);
  return (Math.atan(Math.sinh(n)) * 180) / Math.PI;
}

/** Metres per tile-pixel at a given zoom and latitude. */
export function groundResolution(zoom: number, lat: number): number {
  return (EQUATOR_RES * Math.cos(lat * D2R)) / Math.pow(2, zoom);
}

/**
 * Smallest zoom whose pixels are at least as fine as the sampling we want,
 * so we never fetch more tiles than the output grid can actually use.
 */
export function zoomForSampling(bbox: BBox, samplesAcross: number, maxZoom = 15): number {
  const { widthM, centerLat } = groundExtent(bbox);
  const wanted = widthM / samplesAcross;
  const z = Math.ceil(Math.log2((EQUATOR_RES * Math.cos(centerLat * D2R)) / wanted));
  return Math.max(0, Math.min(maxZoom, z));
}
