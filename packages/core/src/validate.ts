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
export function validateMesh(mesh: TriMesh): MeshReport {
  const { positions: p, indices: idx } = mesh;
  const triangles = idx.length / 3;

  // Directed edge counts, keyed on the ordered vertex pair.
  const directed = new Map<number, number>();
  const bump = (a: number, b: number) => {
    const key = a * 4294967296 + b;
    directed.set(key, (directed.get(key) ?? 0) + 1);
  };

  let volume6 = 0;
  let area2 = 0;
  let degenerate = 0;

  for (let t = 0; t < triangles; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    if (a === b || b === c || a === c) { degenerate++; continue; }
    bump(a, b); bump(b, c); bump(c, a);

    const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2];
    const bx = p[b * 3], by = p[b * 3 + 1], bz = p[b * 3 + 2];
    const cx = p[c * 3], cy = p[c * 3 + 1], cz = p[c * 3 + 2];

    // Signed volume of the tetrahedron to the origin: sum gives mesh volume.
    volume6 += ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx);

    const ux = bx - ax, uy = by - ay, uz = bz - az;
    const vx = cx - ax, vy = cy - ay, vz = cz - az;
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const n = Math.hypot(nx, ny, nz);
    if (n < 1e-12) degenerate++;
    area2 += n;
  }

  let boundaryEdges = 0;
  let nonManifoldEdges = 0;
  let reversedEdges = 0;

  for (const [key, count] of directed) {
    if (count > 1) nonManifoldEdges++;              // same direction twice
    const a = Math.floor(key / 4294967296);
    const b = key % 4294967296;
    const opposite = directed.get(b * 4294967296 + a) ?? 0;
    if (opposite === 0) boundaryEdges++;            // unpaired -> hole
    else if (opposite > 1) reversedEdges++;
  }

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
