import type { BBox } from '@street-print/spec';
import type { RoofShape } from '@street-print/core';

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

export interface BuildingFeature {
  /** Outer ring, [lon, lat] pairs, closed. */
  ring: number[][];
  holes?: number[][][];
  heightM: number;
  /** How the height was determined -- drives the confidence overlay in the UI. */
  heightSource: 'tag' | 'levels' | 'inferred';
  kind?: string;
  name?: string;
  /** From roof:shape where mapped; null means infer one. */
  roofShape?: RoofShape | null;
  roofHeightM?: number | null;
}

/** A closed water area: lake, reservoir, river polygon. Rings are [lon, lat]. */
export interface WaterFeature {
  ring: number[][];
  holes?: number[][][];
  kind?: string;
  name?: string;
}

/** A road centreline. Width is real metres, however it was determined. */
export interface RoadFeature {
  /** Polyline of [lon, lat] pairs. */
  line: number[][];
  widthM: number;
  /** OSM highway value, so the UI can filter by importance. */
  kind: string;
  /** Rank 0 = motorway, rising to minor streets. Drives which roads survive. */
  rank: number;
  name?: string;
  widthSource: 'tag' | 'lanes' | 'default';
}

/**
 * A linear feature with a real-world width: canal, railway, runway.
 *
 * Most of what a map shows is mapped as a centreline, not an area. Price's
 * canals, streams and railway are all lines; so are runways and taxiways.
 */
export interface LineFeature {
  line: number[][];
  widthM: number;
  kind: string;
  name?: string;
  widthSource: 'tag' | 'lanes' | 'default';
}

/** Everything one Overpass round trip returns. */
export interface OsmFeatures {
  buildings: BuildingFeature[];
  /**
   * `building:part` polygons, which carry the setbacks on towers that a single
   * outline flattens into a box.
   */
  buildingParts: BuildingFeature[];
  /** Closed water: lakes, reservoirs, wide rivers drawn as polygons. */
  water: WaterFeature[];
  /** Water drawn as a centreline: canals, streams, ditches. */
  waterways: LineFeature[];
  roads: RoadFeature[];
  railways: LineFeature[];
  /** Runways and taxiways, drawn as centrelines. */
  aeroways: LineFeature[];
  /** Aprons and other paved airport areas. */
  pavedAreas: WaterFeature[];
  /** Parks, woods, grass and other green space. */
  greenAreas: WaterFeature[];
  /** Bbox actually fetched, which is a superset of the one requested. */
  bbox: BBox;
  fetchedAt: number;
}

/**
 * One source for every OSM-derived layer.
 *
 * Deliberately not one source per layer: three layers meant three Overpass
 * round trips per rebuild, and Overpass is a free service that blocks clients
 * who behave like that.
 */
export interface OsmSource {
  readonly id: string;
  readonly name: string;
  readonly attribution: string;
  fetchFeatures(bbox: BBox, opts?: FetchOptions): Promise<OsmFeatures>;
}
