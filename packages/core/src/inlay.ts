import { MeshBuilder, type TriMesh } from './mesh.ts';
import { elevToMm, type ModelFrame } from './frame.ts';
import type { HeightGrid } from './terrain.ts';
import { CLASS_NAMES, SURFACE_CLASSES } from './surface.ts';

/**
 * Coloured inlays that fill the recesses carved by the surface stage.
 *
 * A single-material print reads water and roads as impressions. Give each recess
 * a solid of exactly its own shape and the same geometry serves a multi-material
 * printer instead: terrain in one filament, inlays in others. Because an inlay's
 * top sits at the pre-recess surface, the result is flush rather than proud or
 * sunken, and the two meet without a seam to tune.
 *
 * Each inlay is a heightfield patch over the cells of one class -- top at the
 * reference surface, bottom at the carved one, walls around the region boundary.
 * A box per cell would be far simpler and would duplicate an internal face on
 * every shared wall, which is exactly the non-manifold geometry the validator
 * exists to catch.
 *
 * Node positions are derived from the same frame the terrain uses, so an inlay
 * seats in its groove exactly rather than nearly.
 */

export interface InlayPart {
  cls: number;
  name: string;
  mesh: TriMesh;
  cells: number;
}

export function buildInlaySolids(
  carved: HeightGrid,
  reference: Float32Array,
  classes: Uint8Array,
  frame: ModelFrame,
): InlayPart[] {
  const parts: InlayPart[] = [];
  for (const cls of SURFACE_CLASSES) {
    const part = buildOne(carved, reference, classes, cls, frame);
    if (part) parts.push(part);
  }
  return parts;
}

function buildOne(
  carved: HeightGrid,
  reference: Float32Array,
  classes: Uint8Array,
  cls: number,
  frame: ModelFrame,
): InlayPart | null {
  const { width: W, height: H } = carved;

  let cells = 0;
  for (let i = 0; i < classes.length; i++) if (classes[i] === cls) cells++;
  if (cells === 0) return null;

  // Must match buildTerrainSolid's top grid exactly.
  const originX = -frame.widthMm / 2;
  const originY = frame.heightMm / 2;
  const stepX = frame.widthMm / (W - 1);
  const stepY = frame.heightMm / (H - 1);

  /** A quad belongs to the region only when all four of its corners do. */
  const inQuad = (i: number, j: number): boolean =>
    i >= 0 && j >= 0 && i < W - 1 && j < H - 1
    && classes[j * W + i] === cls
    && classes[j * W + i + 1] === cls
    && classes[(j + 1) * W + i] === cls
    && classes[(j + 1) * W + i + 1] === cls;

  /**
   * Which side of a pinch a node belongs to, as seen from one quad.
   *
   * Where two patches of the same class touch at only a corner, the quads around
   * that node form a checkerboard. Sharing one vertex there puts four wall
   * triangles on a single vertical edge, which is non-manifold -- watertight,
   * but the sort of thing that makes a slicer guess. Splitting the node into one
   * vertex per diagonal branch keeps every edge on exactly two faces.
   *
   * Real data is full of these: 272 of them along Price's railway alone.
   */
  const pinchGroup = (ni: number, nj: number, qi: number, qj: number): number => {
    const q00 = inQuad(ni - 1, nj - 1), q10 = inQuad(ni, nj - 1);
    const q01 = inQuad(ni - 1, nj), q11 = inQuad(ni, nj);
    if (q00 && q11 && !q10 && !q01) return qi === ni - 1 && qj === nj - 1 ? 0 : 1;
    if (q10 && q01 && !q00 && !q11) return qi === ni && qj === nj - 1 ? 0 : 1;
    return 0;
  };

  const mb = new MeshBuilder();
  // Allocated per grid node and only where used, so an inlay covering 2% of the
  // map does not carry vertices for the other 98%. Two slots per node, for the
  // two sides of a pinch.
  const topIndex = new Int32Array(W * H * 2).fill(-1);
  const botIndex = new Int32Array(W * H * 2).fill(-1);

  let qi = 0, qj = 0;                        // the quad currently being emitted

  const node = (
    store: Int32Array, heights: Float32Array,
  ) => (i: number, j: number): number => {
    const k = j * W + i;
    const slot = k * 2 + pinchGroup(i, j, qi, qj);
    if (store[slot] < 0) {
      store[slot] = mb.addVertex(
        originX + i * stepX, originY - j * stepY, elevToMm(frame, heights[k]));
    }
    return store[slot];
  };

  const top = node(topIndex, reference);
  const bottom = node(botIndex, carved.data);

  const wall = (i0: number, j0: number, i1: number, j1: number): void => {
    const t0 = top(i0, j0), t1 = top(i1, j1);
    const b0 = bottom(i0, j0), b1 = bottom(i1, j1);
    mb.addTriangle(t0, b0, b1);
    mb.addTriangle(t0, b1, t1);
  };

  for (let j = 0; j < H - 1; j++) {
    for (let i = 0; i < W - 1; i++) {
      if (!inQuad(i, j)) continue;
      qi = i; qj = j;

      const a = top(i, j), b = top(i + 1, j), c = top(i, j + 1), d = top(i + 1, j + 1);
      mb.addTriangle(a, c, b);
      mb.addTriangle(b, c, d);

      const pa = bottom(i, j), pb = bottom(i + 1, j);
      const pc = bottom(i, j + 1), pd = bottom(i + 1, j + 1);
      mb.addTriangle(pa, pb, pc);
      mb.addTriangle(pb, pd, pc);

      // Walls wherever the neighbouring quad is outside the region. Each edge is
      // ordered so the interior lies to its left, the same convention the
      // terrain skirt uses, which makes the normals point outward.
      if (!inQuad(i, j - 1)) wall(i + 1, j, i, j);
      if (!inQuad(i, j + 1)) wall(i, j + 1, i + 1, j + 1);
      if (!inQuad(i - 1, j)) wall(i, j, i, j + 1);
      if (!inQuad(i + 1, j)) wall(i + 1, j + 1, i + 1, j);
    }
  }

  const mesh = mb.build();
  if (mesh.indices.length === 0) return null;

  return { cls, name: CLASS_NAMES[cls] ?? `class-${cls}`, mesh, cells };
}
