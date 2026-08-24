import type { MeshBuilder } from './mesh.ts';

/**
 * Pitched roofs, as separate closed solids sitting on top of each building.
 *
 * Why separate rather than shaping the building's top cap: a roof is a height
 * function over the footprint, and giving a footprint's earcut triangulation a
 * ridge would need constrained edges that earcut does not support. Emitting a
 * small closed prism over the footprint's oriented bounding box sidesteps that
 * entirely -- each roof is trivially watertight, and the slicer unions it with
 * the walls the same way it already unions buildings with terrain.
 *
 * The box overhangs an irregular footprint slightly, which reads as eaves.
 *
 * This matters most in exactly the places OSM is thinnest. A small-town house is
 * a 4 m pad at print scale; the same house with a pitched roof reads as a house.
 */

export type RoofShape = 'flat' | 'gabled' | 'hipped' | 'pyramidal' | 'skillion';

export type Pt = [number, number];

/** Minimum-area rectangle enclosing a footprint, in model millimetres. */
export interface Obb {
  cx: number;
  cy: number;
  /** Unit vector along the longer axis. */
  ux: number;
  uy: number;
  halfLong: number;
  halfShort: number;
}

/** Default residential pitch. 30 degrees is the common compromise. */
const DEFAULT_PITCH_RAD = (30 * Math.PI) / 180;
/** Absolute ceiling so a big shed does not sprout a cathedral roof. */
const MAX_ROOF_M = 6;

/**
 * Minimum-area enclosing rectangle, by rotating calipers over the convex hull.
 *
 * The minimum-area rectangle always has a side flush with a hull edge, so
 * testing every edge direction finds it exactly.
 */
export function orientedBoundingBox(ring: Pt[]): Obb | null {
  const hull = convexHull(ring);
  if (hull.length < 3) return null;

  let best: Obb | null = null;
  let bestArea = Infinity;

  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const len = Math.hypot(ex, ey);
    if (len < 1e-9) continue;

    const ux = ex / len, uy = ey / len;      // along the edge
    const vx = -uy, vy = ux;                 // across it

    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const [px, py] of hull) {
      const u = px * ux + py * uy;
      const v = px * vx + py * vy;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    const w = maxU - minU, h = maxV - minV;
    const area = w * h;
    if (area >= bestArea) continue;
    bestArea = area;

    const cu = (minU + maxU) / 2, cv = (minV + maxV) / 2;
    const cx = cu * ux + cv * vx;
    const cy = cu * uy + cv * vy;

    // Normalise so the long axis is always `u`.
    best = w >= h
      ? { cx, cy, ux, uy, halfLong: w / 2, halfShort: h / 2 }
      : { cx, cy, ux: vx, uy: vy, halfLong: h / 2, halfShort: w / 2 };
  }
  return best;
}

/**
 * Roof rise in metres.
 *
 * A tagged `roof:height` wins. Otherwise the pitch and the building's narrow
 * dimension set it, the way a real roof works -- a wide house needs a taller
 * roof to hold the same pitch.
 */
export function roofRiseM(
  halfShortM: number, taggedM: number | null, pitchRad = DEFAULT_PITCH_RAD,
): number {
  if (taggedM !== null && taggedM > 0) return Math.min(taggedM, MAX_ROOF_M * 2);
  return Math.min(Math.tan(pitchRad) * halfShortM, MAX_ROOF_M);
}

/**
 * Emits a closed roof solid. Returns false for shapes that add no geometry,
 * or when the box is too degenerate to build one.
 */
export function emitRoof(
  mb: MeshBuilder, obb: Obb, eaveZ: number, riseMm: number, shape: RoofShape,
): boolean {
  if (shape === 'flat' || riseMm <= 0) return false;
  if (obb.halfLong < 1e-6 || obb.halfShort < 1e-6) return false;

  const { cx, cy, ux, uy, halfLong: L, halfShort: S } = obb;
  const vx = -uy, vy = ux;
  const at = (u: number, v: number): [number, number] => [cx + ux * u + vx * v, cy + uy * u + vy * v];

  // Base corners, counter-clockwise seen from above.
  const base: Array<[number, number]> = [at(-L, -S), at(L, -S), at(L, S), at(-L, S)];
  const b = base.map(([x, y]) => mb.addVertex(x, y, eaveZ));

  // Underside, wound so it faces down. It is buried in the building below, but
  // the solid still has to be closed for the mesh to validate.
  mb.addTriangle(b[0], b[2], b[1]);
  mb.addTriangle(b[0], b[3], b[2]);

  if (shape === 'pyramidal') {
    const apex = mb.addVertex(cx, cy, eaveZ + riseMm);
    for (let k = 0; k < 4; k++) mb.addTriangle(b[k], b[(k + 1) % 4], apex);
    return true;
  }

  if (shape === 'skillion') {
    // A triangular prism on its side: one long edge stays at the eaves and the
    // opposite one lifts. The low edge reuses the base vertices -- adding a
    // second set at the same height would leave four zero-area faces.
    const t2 = mb.addVertex(base[2][0], base[2][1], eaveZ + riseMm);
    const t3 = mb.addVertex(base[3][0], base[3][1], eaveZ + riseMm);

    mb.addTriangle(b[0], b[1], t2);          // sloping face
    mb.addTriangle(b[0], t2, t3);
    mb.addTriangle(b[2], b[3], t3);          // tall vertical face
    mb.addTriangle(b[2], t3, t2);
    mb.addTriangle(b[1], b[2], t2);          // triangular ends
    mb.addTriangle(b[3], b[0], t3);
    return true;
  }

  // Gabled and hipped share one topology and differ only in ridge length:
  // the gable runs the full length, the hip pulls in by the roof's half width.
  const ridgeHalf = shape === 'hipped' ? Math.max(0, L - S) : L;
  if (ridgeHalf < 1e-6) {
    const apex = mb.addVertex(cx, cy, eaveZ + riseMm);
    for (let k = 0; k < 4; k++) mb.addTriangle(b[k], b[(k + 1) % 4], apex);
    return true;
  }

  const [r0x, r0y] = at(-ridgeHalf, 0);
  const [r1x, r1y] = at(ridgeHalf, 0);
  const r0 = mb.addVertex(r0x, r0y, eaveZ + riseMm);
  const r1 = mb.addVertex(r1x, r1y, eaveZ + riseMm);

  // Long slopes.
  mb.addTriangle(b[0], b[1], r1);
  mb.addTriangle(b[0], r1, r0);
  mb.addTriangle(b[2], b[3], r0);
  mb.addTriangle(b[2], r0, r1);

  // End faces. Both shapes close with a single triangle: vertical for a gable,
  // sloping inward for a hip, depending only on where the ridge ends.
  mb.addTriangle(b[1], b[2], r1);
  mb.addTriangle(b[3], b[0], r0);
  return true;
}

/** Andrew's monotone chain. Returns the hull counter-clockwise. */
function convexHull(points: Pt[]): Pt[] {
  if (points.length < 3) return points.slice();
  const sorted = points.slice().sort((p, q) => (p[0] - q[0]) || (p[1] - q[1]));
  const cross = (o: Pt, a: Pt, b: Pt) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const build = (pts: Pt[]): Pt[] => {
    const chain: Pt[] = [];
    for (const p of pts) {
      while (chain.length >= 2 && cross(chain[chain.length - 2], chain[chain.length - 1], p) <= 0) {
        chain.pop();
      }
      chain.push(p);
    }
    chain.pop();
    return chain;
  };
  return [...build(sorted), ...build(sorted.reverse())];
}
