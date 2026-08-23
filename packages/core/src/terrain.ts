import type { PrintSettings } from '@street-print/spec';
import { MeshBuilder, type TriMesh } from './mesh.ts';
import { elevToMm, makeFrame, type ModelFrame } from './frame.ts';
import { latToMercY } from './geo.ts';
import { SIDE } from './surface.ts';

/** Minimal shape terrain needs; ElevationGrid from @street-print/sources satisfies it. */
export interface HeightGrid {
  width: number;
  height: number;
  data: Float32Array;
  minM: number;
  maxM: number;
  bbox: { west: number; south: number; east: number; north: number };
}

export interface TerrainSolid {
  mesh: TriMesh;
  frame: ModelFrame;
  /**
   * Per-vertex LAND / WATER / ROAD / SIDE, when surface classes were supplied.
   * Carries the map layers through to the preview so it can colour them; the
   * printed geometry is unaffected.
   */
  vertexClasses?: Uint8Array;
}

/**
 * Turn a heightfield into a closed, printable solid.
 *
 * Watertight by construction rather than by repair: the top is a full W x H
 * grid, the sides are a skirt hung from the top's own perimeter vertices, and
 * the base is a fan over a ring that sits directly beneath them. Every wall
 * vertex is shared with either the surface or the base, so no seam can open.
 */
export function buildTerrainSolid(
  grid: HeightGrid, print: PrintSettings, cellClasses?: Uint8Array,
): TerrainSolid {
  const { width: W, height: H, data } = grid;
  if (W < 2 || H < 2) throw new Error('grid must be at least 2x2');
  if (print.baseThicknessMm <= 0) throw new Error('baseThicknessMm must be positive');

  const frame = makeFrame(grid.bbox, grid.minM, grid.maxM, print);
  const mb = new MeshBuilder();

  const halfW = frame.widthMm / 2;
  const halfH = frame.heightMm / 2;

  // --- Top surface. Row j=0 is the north edge, so Y descends as j increases.
  for (let j = 0; j < H; j++) {
    const y = halfH - (frame.heightMm * j) / (H - 1);
    for (let i = 0; i < W; i++) {
      const x = -halfW + (frame.widthMm * i) / (W - 1);
      mb.addVertex(x, y, elevToMm(frame, data[j * W + i]));
    }
  }

  const top = (i: number, j: number) => j * W + i;

  for (let j = 0; j < H - 1; j++) {
    for (let i = 0; i < W - 1; i++) {
      const a = top(i, j), b = top(i + 1, j);
      const c = top(i, j + 1), d = top(i + 1, j + 1);
      // Wound CCW seen from +Z so the surface faces up.
      mb.addTriangle(a, c, b);
      mb.addTriangle(b, c, d);
    }
  }

  // --- Perimeter ring, CCW seen from above, starting at the SW corner.
  const ring: number[] = [];
  for (let i = 0; i < W; i++) ring.push(top(i, H - 1));        // south edge, W->E
  for (let j = H - 2; j >= 0; j--) ring.push(top(W - 1, j));   // east edge,  S->N
  for (let i = W - 2; i >= 0; i--) ring.push(top(i, 0));       // north edge, E->W
  for (let j = 1; j <= H - 2; j++) ring.push(top(0, j));       // west edge,  N->S

  // --- Matching ring at Z=0, sharing the top ring's XY exactly.
  const base = ring.map((v) => {
    const [x, y] = mb.getVertex(v);
    return mb.addVertex(x, y, 0);
  });

  // --- Skirt. Interior lies to the left along a CCW ring, so this winding
  //     puts the wall normal to the right, i.e. facing outward.
  const n = ring.length;
  for (let k = 0; k < n; k++) {
    const k2 = (k + 1) % n;
    mb.addTriangle(ring[k], base[k], base[k2]);
    mb.addTriangle(ring[k], base[k2], ring[k2]);
  }

  // --- Bottom cap. Fanned from a centre vertex, not a corner: a corner fan
  //     makes every triangle along the two adjacent edges collinear, which
  //     yields zero-area faces that some slicers choke on.
  const centre = mb.addVertex(0, 0, 0);
  for (let k = 0; k < n; k++) {
    mb.addTriangle(centre, base[(k + 1) % n], base[k]);
  }

  let vertexClasses: Uint8Array | undefined;
  if (cellClasses) {
    // Top vertices map one-to-one onto grid cells; the skirt and base do not
    // belong to any map layer, so they get their own class.
    vertexClasses = new Uint8Array(mb.vertexCount).fill(SIDE);
    vertexClasses.set(cellClasses.subarray(0, W * H), 0);
  }

  return { mesh: mb.build(), frame, vertexClasses };
}

/**
 * Elevation in metres at an arbitrary coordinate inside the grid.
 *
 * Rows are spaced evenly in Web Mercator Y, not in latitude -- that is how the
 * tiles were sampled -- so the row index has to be found through the Mercator
 * projection rather than by interpolating latitude directly. Columns are linear
 * in longitude, which Mercator does preserve.
 */
export function sampleGridElevation(grid: HeightGrid, lon: number, lat: number): number {
  const { west, east, north, south } = grid.bbox;
  const yTop = latToMercY(north);
  const yBottom = latToMercY(south);

  const fx = ((lon - west) / (east - west)) * (grid.width - 1);
  const fy = ((latToMercY(lat) - yTop) / (yBottom - yTop)) * (grid.height - 1);

  const cx = Math.max(0, Math.min(grid.width - 1.001, fx));
  const cy = Math.max(0, Math.min(grid.height - 1.001, fy));
  const x0 = Math.floor(cx), y0 = Math.floor(cy);
  const tx = cx - x0, ty = cy - y0;

  const a = grid.data[y0 * grid.width + x0];
  const b = grid.data[y0 * grid.width + x0 + 1];
  const c = grid.data[(y0 + 1) * grid.width + x0];
  const d = grid.data[(y0 + 1) * grid.width + x0 + 1];
  return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
}
