import type { BBox } from '@street-print/spec';

/** A north-up, row-major raster of elevations in metres, sampled over `bbox`. */
export interface ElevationGrid {
  width: number;
  height: number;
  /** Row-major, row 0 = north edge. Length === width * height. */
  data: Float32Array;
  bbox: BBox;
  minM: number;
  maxM: number;
  /** Ground sample distance actually achieved, metres. */
  resolutionM: number;
  /** Samples replaced by the outlier repair pass. Non-zero is normal; large is not. */
  repairedSamples: number;
  attribution: string;
}

export interface FetchOptions {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
}

/**
 * Every elevation provider implements this. Swapping Terrarium for USGS 3DEP
 * lidar or Copernicus is a one-line change at the call site -- no geometry code
 * knows or cares which one produced the grid.
 */
export interface ElevationSource {
  readonly id: string;
  readonly name: string;
  readonly attribution: string;
  /** Coarsest ground sample distance this source can deliver, metres. */
  readonly nominalResolutionM: number;
  fetchGrid(bbox: BBox, samplesAcross: number, opts?: FetchOptions): Promise<ElevationGrid>;
}

/** Reserved for the buildings slice -- defined now so the seam exists. */
export interface BuildingFeature {
  /** Outer ring, [lon, lat] pairs, closed. */
  ring: number[][];
  holes?: number[][][];
  heightM: number;
  /** How the height was determined -- drives the confidence overlay in the UI. */
  heightSource: 'tag' | 'levels' | 'inferred';
  kind?: string;
  name?: string;
}

export interface BuildingSource {
  readonly id: string;
  readonly name: string;
  readonly attribution: string;
  fetchBuildings(bbox: BBox, opts?: FetchOptions): Promise<BuildingFeature[]>;
}
