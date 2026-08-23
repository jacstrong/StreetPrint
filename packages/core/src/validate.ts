import type { TriMesh } from './mesh.ts';

export interface MeshReport {
  triangles: number;
  vertices: number;
  /** Every edge shared by exactly two triangles -- no holes. */
  watertight: boolean;
  /** No edge shared by three or more triangles. */
  manifold: boolean;
  /** Every shared edge traversed in opposite directions -- normals agree. */
  consistentWinding: boolean;
  /** Signed volume > 0, i.e. normals point outward rather than inward. */
  outwardNormals: boolean;
  volumeMm3: number;
  surfaceAreaMm2: number;
  degenerateTriangles: number;
  boundaryEdges: number;
  nonManifoldEdges: number;
  reversedEdges: number;
}

export function isPrintable(r: MeshReport): boolean {
  return r.watertight && r.manifold && r.consistentWinding && r.outwardNormals
    && r.degenerateTriangles === 0;
}

/**
 * Full topological check of a mesh destined for a slicer.
 *
 * Slicers will paper over a lot of this, but silently -- a non-watertight model
 * usually prints as something subtly wrong rather than failing loudly. Catching
 * it here is the difference between a product and a toy.
 */
/**
 * Full topological check of a mesh destined for a slicer.
 *
 * Slicers will paper over a lot of this, but silently -- a non-watertight model
 * usually prints as something subtly wrong rather than failing loudly. Catching
 * it here is the difference between a product and a toy.
 *
 * Edge bookkeeping runs through an open-addressed hash table built on typed
 * arrays. The obvious `Map` keyed on `a * 2**32 + b` costs about 850 ms on an
 * 800k-triangle mesh because every key is a boxed double; this is the same
 * check with no allocation per edge, and it runs on every interactive rebuild.
 */
export function validateMesh(mesh: TriMesh): MeshReport {
  const { positions: p, indices: idx } = mesh;
  const triangles = idx.length / 3;

  let volume6 = 0;
  let area2 = 0;
  let degenerate = 0;

  for (let t = 0; t < triangles; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    if (a === b || b === c || a === c) { degenerate++; continue; }

    const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
    const bx = p[b * 3], by = p[b * 3 + 1], bz = p[b * 3 + 2];
    const cx = p[c * 3], cy = p[c * 3 + 1], cz = p[c * 3 + 2];

    // Signed volume of the tetrahedron to the origin; the sum is the mesh volume.
    volume6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);

    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const n = Math.hypot(nx, ny, nz);
    if (n < 1e-12) degenerate++;
    area2 += n;
  }

  const edges = new EdgeTable(idx, triangles);
  const { boundaryEdges, nonManifoldEdges, reversedEdges } = edges.audit();

  return {
    triangles,
    vertices: p.length / 3,
    watertight: boundaryEdges === 0,
    manifold: nonManifoldEdges === 0,
    consistentWinding: nonManifoldEdges === 0 && reversedEdges === 0,
    outwardNormals: volume6 > 0,
    volumeMm3: Math.abs(volume6) / 6,
    surfaceAreaMm2: area2 / 2,
    degenerateTriangles: degenerate,
    boundaryEdges,
    nonManifoldEdges,
    reversedEdges,
  };
}

/**
 * Counts directed edges without materialising them.
 *
 * Each of a triangle's three corners implies one directed edge, so edge index e
 * maps to triangle `e / 3` corner `e % 3`. Endpoints are read back from the
 * index buffer on demand, which keeps the table to one Uint32Array of slots
 * plus one Uint8Array of counts.
 */
class EdgeTable {
  private readonly slots: Uint32Array;   // edge index + 1, or 0 when empty
  private readonly counts: Uint8Array;   // saturating; anything above 1 is already a fault
  private readonly mask: number;

  constructor(private readonly idx: Uint32Array, private readonly triangles: number) {
    const total = triangles * 3;
    let capacity = 16;
    while (capacity < total * 1.45) capacity <<= 1;   // load factor ~0.7
    this.slots = new Uint32Array(capacity);
    this.counts = new Uint8Array(capacity);
    this.mask = capacity - 1;

    for (let e = 0; e < total; e++) {
      const t = (e / 3) | 0;
      const a = idx[e];
      const b = idx[t * 3 + ((e % 3) + 1) % 3];
      if (a !== b) this.insert(e, a, b);
    }
  }

  private tail(e: number): number {
    const t = (e / 3) | 0;
    return this.idx[t * 3 + ((e % 3) + 1) % 3];
  }

  private insert(e: number, a: number, b: number): void {
    let i = hashPair(a, b) & this.mask;
    for (;;) {
      const slot = this.slots[i];
      if (slot === 0) {
        this.slots[i] = e + 1;
        this.counts[i] = 1;
        return;
      }
      const other = slot - 1;
      if (this.idx[other] === a && this.tail(other) === b) {
        if (this.counts[i] < 255) this.counts[i]++;
        return;
      }
      i = (i + 1) & this.mask;
    }
  }

  private count(a: number, b: number): number {
    let i = hashPair(a, b) & this.mask;
    for (;;) {
      const slot = this.slots[i];
      if (slot === 0) return 0;
      const other = slot - 1;
      if (this.idx[other] === a && this.tail(other) === b) return this.counts[i];
      i = (i + 1) & this.mask;
    }
  }

  audit(): { boundaryEdges: number; nonManifoldEdges: number; reversedEdges: number } {
    let boundaryEdges = 0, nonManifoldEdges = 0, reversedEdges = 0;
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot === 0) continue;
      if (this.counts[i] > 1) nonManifoldEdges++;      // same direction traversed twice
      const e = slot - 1;
      const opposite = this.count(this.tail(e), this.idx[e]);
      if (opposite === 0) boundaryEdges++;             // unpaired, so the surface has a hole
      else if (opposite > 1) reversedEdges++;
    }
    return { boundaryEdges, nonManifoldEdges, reversedEdges };
  }
}

function hashPair(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b);
  h = Math.imul((h ^ (h >>> 15)) ^ b, 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
}
