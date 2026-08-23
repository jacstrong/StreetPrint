import type { BBox } from '@street-print/spec';
import { latToMercY, lonToMercX, groundResolution, zoomForSampling, groundExtent } from '@street-print/core';
import { decodePng } from './png.ts';
import { despikeGrid } from './clean.ts';
import type { ElevationGrid, ElevationSource, FetchOptions } from './types.ts';

const TILE = 256;
const MAX_ZOOM = 15;
/** Guard rail: keeps a careless bbox from trying to pull thousands of tiles. */
const MAX_TILES = 96;
const CONCURRENCY = 8;

/**
 * Mapzen/Tilezen "Terrarium" terrain tiles on AWS Open Data.
 *
 * Global, free, no API key, CORS-enabled -- which is what makes a fully
 * client-side v1 possible. Encoding is elevation = R*256 + G + B/256 - 32768,
 * giving 1/256 m precision. Underlying data is ~30 m globally, ~10 m over the US.
 */
export class TerrariumSource implements ElevationSource {
  readonly id = 'terrarium';
  readonly name = 'AWS Terrain Tiles (Terrarium)';
  readonly attribution =
    'Elevation: Mapzen Terrain Tiles / AWS Open Data (SRTM, USGS 3DEP, and others)';
  readonly nominalResolutionM = 30;

  constructor(
    private urlTemplate = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
  ) {}

  async fetchGrid(bbox: BBox, samplesAcross: number, opts: FetchOptions = {}): Promise<ElevationGrid> {
    const { centerLat, aspect } = groundExtent(bbox);
    const zoom = this.pickZoom(bbox, samplesAcross);

    const scale = Math.pow(2, zoom);
    const x0 = lonToMercX(bbox.west) * scale;
    const x1 = lonToMercX(bbox.east) * scale;
    const y0 = latToMercY(bbox.north) * scale;
    const y1 = latToMercY(bbox.south) * scale;

    const tx0 = Math.floor(x0), tx1 = Math.floor(x1 - 1e-9);
    const ty0 = Math.floor(y0), ty1 = Math.floor(y1 - 1e-9);
    const cols = tx1 - tx0 + 1, rows = ty1 - ty0 + 1;

    // Assemble every needed tile into one contiguous mosaic, then sample it.
    const mosaicW = cols * TILE, mosaicH = rows * TILE;
    const mosaic = new Float32Array(mosaicW * mosaicH);

    const jobs: Array<{ tx: number; ty: number }> = [];
    for (let ty = ty0; ty <= ty1; ty++) {
      for (let tx = tx0; tx <= tx1; tx++) jobs.push({ tx, ty });
    }

    let done = 0;
    const worker = async () => {
      for (;;) {
        const job = jobs.pop();
        if (!job) return;
        await this.blitTile(job.tx, job.ty, zoom, mosaic, mosaicW, (job.tx - tx0) * TILE, (job.ty - ty0) * TILE, opts.signal);
        opts.onProgress?.(++done, cols * rows);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker));

    // Output grid dimensions preserve true ground aspect, not screen aspect.
    const width = samplesAcross;
    const height = Math.max(2, Math.round(samplesAcross / aspect));
    const data = new Float32Array(width * height);

    for (let j = 0; j < height; j++) {
      // Sample in Mercator space, which is where the tile pixels live.
      const my = y0 + ((y1 - y0) * j) / (height - 1);
      const py = my * TILE - ty0 * TILE;
      for (let i = 0; i < width; i++) {
        const mx = x0 + ((x1 - x0) * i) / (width - 1);
        const px = mx * TILE - tx0 * TILE;
        data[j * width + i] = bilinear(mosaic, mosaicW, mosaicH, px, py);
      }
    }

    // Repair before computing the range: one bad sample otherwise sets minM.
    const { repaired, minM, maxM } = despikeGrid(data, width, height);

    return {
      width, height, data, bbox, minM, maxM, repairedSamples: repaired,
      resolutionM: groundResolution(zoom, centerLat),
      attribution: this.attribution,
    };
  }

  private pickZoom(bbox: BBox, samplesAcross: number): number {
    let z = zoomForSampling(bbox, samplesAcross, MAX_ZOOM);
    while (z > 0 && tileCount(bbox, z) > MAX_TILES) z--;
    return z;
  }

  private async blitTile(
    tx: number, ty: number, z: number,
    mosaic: Float32Array, mosaicW: number,
    ox: number, oy: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const n = 1 << z;
    // Wrap in x, clamp in y -- out-of-range y is beyond the poles.
    const wx = ((tx % n) + n) % n;
    if (ty < 0 || ty >= n) return;

    const url = this.urlTemplate
      .replace('{z}', String(z))
      .replace('{x}', String(wx))
      .replace('{y}', String(ty));

    let img;
    try {
      const res = await fetch(url, { signal });
      // 404 over open ocean is normal for some tile sets; treat as sea level.
      if (!res.ok) return;
      img = await decodePng(new Uint8Array(await res.arrayBuffer()));
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') throw err;
      return;
    }

    const { data, channels } = img;
    for (let y = 0; y < TILE; y++) {
      const dst = (oy + y) * mosaicW + ox;
      const src = y * TILE * channels;
      for (let x = 0; x < TILE; x++) {
        const s = src + x * channels;
        mosaic[dst + x] = data[s] * 256 + data[s + 1] + data[s + 2] / 256 - 32768;
      }
    }
  }
}

function tileCount(bbox: BBox, z: number): number {
  const scale = Math.pow(2, z);
  const cols = Math.floor(lonToMercX(bbox.east) * scale - 1e-9) - Math.floor(lonToMercX(bbox.west) * scale) + 1;
  const rows = Math.floor(latToMercY(bbox.south) * scale - 1e-9) - Math.floor(latToMercY(bbox.north) * scale) + 1;
  return cols * rows;
}

function bilinear(buf: Float32Array, w: number, h: number, x: number, y: number): number {
  const cx = Math.max(0, Math.min(w - 1.001, x));
  const cy = Math.max(0, Math.min(h - 1.001, y));
  const x0 = Math.floor(cx), y0 = Math.floor(cy);
  const fx = cx - x0, fy = cy - y0;
  const a = buf[y0 * w + x0];
  const b = buf[y0 * w + x0 + 1];
  const c = buf[(y0 + 1) * w + x0];
  const d = buf[(y0 + 1) * w + x0 + 1];
  return a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy;
}
