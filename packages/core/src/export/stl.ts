import type { TriMesh } from '../mesh.ts';

/** Binary STL. Universally accepted, but carries no units and no structure. */
export function exportStl(mesh: TriMesh, header = 'street-print'): Uint8Array {
  const { positions: p, indices: idx } = mesh;
  const tris = idx.length / 3;
  const buf = new ArrayBuffer(84 + tris * 50);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  bytes.set(new TextEncoder().encode(header.slice(0, 79)), 0);
  view.setUint32(80, tris, true);

  let o = 84;
  for (let t = 0; t < tris; t++) {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;

    view.setFloat32(o, nx, true);
    view.setFloat32(o + 4, ny, true);
    view.setFloat32(o + 8, nz, true);
    for (let k = 0; k < 3; k++) {
      const v = idx[t * 3 + k] * 3;
      view.setFloat32(o + 12 + k * 12, p[v], true);
      view.setFloat32(o + 16 + k * 12, p[v + 1], true);
      view.setFloat32(o + 20 + k * 12, p[v + 2], true);
    }
    view.setUint16(o + 48, 0, true);
    o += 50;
  }
  return bytes;
}
