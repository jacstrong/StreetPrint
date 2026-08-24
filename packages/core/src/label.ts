import { MeshBuilder, type TriMesh } from './mesh.ts';
import type { ModelFrame } from './frame.ts';
import { layoutText } from './strokefont.ts';

/**
 * A nameplate on the south edge, carrying the place name and its coordinates.
 *
 * Raised lettering rather than engraved. Engraving into a flat face needs a
 * boolean subtraction, which nothing else here requires; raising it is just more
 * prisms, printed without support because every face is vertical or flat. It
 * also survives being scaled down far better -- a 0.4 mm groove disappears, a
 * 0.4 mm ridge does not.
 *
 * Each stroke segment is its own closed box. They overlap at the joints, which a
 * slicer unions for free, so no polygon union is needed and the mesh stays
 * manifold because every box is independently closed.
 */

export interface LabelOptions {
  title: string;
  subtitle?: string;
  /** How far the plate extends beyond the model's south edge, in mm. */
  plateDepthMm: number;
  /** Plate thickness. Matches the base slab so the two read as one plinth. */
  thicknessMm: number;
  titleHeightMm: number;
  subtitleHeightMm: number;
  /** Width of a lettering stroke. Keep at or above two extrusion widths. */
  strokeWidthMm: number;
  /** How far the lettering stands proud of the plate. */
  reliefMm: number;
  marginMm: number;
}

export const DEFAULT_LABEL: Omit<LabelOptions, 'title'> = {
  plateDepthMm: 14,
  thicknessMm: 3,
  titleHeightMm: 5,
  subtitleHeightMm: 2.8,
  strokeWidthMm: 1,
  reliefMm: 0.6,
  marginMm: 3,
};

export interface LabelResult {
  /** Plate and lettering, to merge into the model so it prints as one piece. */
  plate: TriMesh;
  /** Lettering alone, for giving the text its own filament. */
  lettering: TriMesh;
  /** How far the model now extends south of its terrain, in mm. */
  depthMm: number;
}

export function buildLabelPlate(frame: ModelFrame, options: LabelOptions): LabelResult | null {
  const title = options.title.trim();
  if (!title) return null;

  const halfW = frame.widthMm / 2;
  const halfH = frame.heightMm / 2;

  const south = -halfH - options.plateDepthMm;
  // Overlaps the model so the two fuse rather than merely touching.
  const north = -halfH + Math.min(2, options.thicknessMm);

  const plate = new MeshBuilder();
  box(plate, -halfW, south, halfW, north, 0, options.thicknessMm);

  const lettering = new MeshBuilder();
  const top = options.thicknessMm;

  // Title sits above centre, subtitle below, both centred across the plate.
  const hasSub = Boolean(options.subtitle?.trim());
  const centreY = (south + (-halfH)) / 2;
  const titleY = hasSub
    ? centreY + options.subtitleHeightMm * 0.9
    : centreY - options.titleHeightMm / 2;
  const subY = centreY - options.subtitleHeightMm * 1.9;

  drawLine(lettering, title, titleY, options.titleHeightMm, halfW, options, top);
  if (hasSub) {
    drawLine(lettering, options.subtitle!.trim(), subY, options.subtitleHeightMm, halfW, options, top);
  }

  const letteringMesh = lettering.build();
  return {
    plate: merge([plate.build(), letteringMesh]),
    lettering: letteringMesh,
    depthMm: options.plateDepthMm,
  };
}

/** Coordinates in the form a map would print them. */
export function formatCoordinates(lat: number, lon: number): string {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(3)}°${ns}  ${Math.abs(lon).toFixed(3)}°${ew}`;
}

function drawLine(
  mb: MeshBuilder, text: string, baselineY: number, capMm: number,
  halfW: number, options: LabelOptions, top: number,
): void {
  const layout = layoutText(text);
  const available = halfW * 2 - options.marginMm * 2;

  // Shrink to fit rather than overflowing: a long place name should still read.
  const scale = Math.min(capMm, available / Math.max(0.001, layout.widthEm));
  const width = layout.widthEm * scale;
  const originX = -width / 2;

  const half = options.strokeWidthMm / 2;
  for (const { points } of layout.strokes) {
    for (let i = 0; i + 1 < points.length; i++) {
      const x0 = originX + points[i][0] * scale;
      const y0 = baselineY + points[i][1] * scale;
      const x1 = originX + points[i + 1][0] * scale;
      const y1 = baselineY + points[i + 1][1] * scale;
      segment(mb, x0, y0, x1, y1, half, top, top + options.reliefMm);
    }
  }
}

/**
 * One stroke segment as a closed box.
 *
 * Extended by half a stroke at each end so consecutive segments overlap at the
 * joints instead of leaving a notch there.
 */
function segment(
  mb: MeshBuilder, x0: number, y0: number, x1: number, y1: number,
  half: number, z0: number, z1: number,
): void {
  const dx = x1 - x0, dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return;

  const ux = dx / len, uy = dy / len;
  const nx = -uy * half, ny = ux * half;
  const ex = ux * half, ey = uy * half;

  const corners: Array<[number, number]> = [
    [x0 - ex + nx, y0 - ey + ny],
    [x1 + ex + nx, y1 + ey + ny],
    [x1 + ex - nx, y1 + ey - ny],
    [x0 - ex - nx, y0 - ey - ny],
  ];
  prism(mb, corners, z0, z1);
}

function box(
  mb: MeshBuilder, x0: number, y0: number, x1: number, y1: number, z0: number, z1: number,
): void {
  prism(mb, [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], z0, z1);
}

/** Closed prism over a convex quad, wound so the normals face outward. */
function prism(mb: MeshBuilder, ring: Array<[number, number]>, z0: number, z1: number): void {
  // Keep the ring counter-clockwise, or the solid comes out inside-out.
  let area = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    area += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  const ordered = area < 0 ? [...ring].reverse() : ring;

  const lo = ordered.map(([x, y]) => mb.addVertex(x, y, z0));
  const hi = ordered.map(([x, y]) => mb.addVertex(x, y, z1));

  for (let k = 1; k + 1 < ordered.length; k++) {
    mb.addTriangle(hi[0], hi[k], hi[k + 1]);
    mb.addTriangle(lo[0], lo[k + 1], lo[k]);
  }
  for (let k = 0; k < ordered.length; k++) {
    const j = (k + 1) % ordered.length;
    mb.addTriangle(hi[k], lo[k], lo[j]);
    mb.addTriangle(hi[k], lo[j], hi[j]);
  }
}

function merge(meshes: TriMesh[]): TriMesh {
  let nv = 0, ni = 0;
  for (const m of meshes) { nv += m.positions.length; ni += m.indices.length; }
  const positions = new Float32Array(nv);
  const indices = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const m of meshes) {
    positions.set(m.positions, vo);
    const shift = vo / 3;
    for (let i = 0; i < m.indices.length; i++) indices[io + i] = m.indices[i] + shift;
    vo += m.positions.length;
    io += m.indices.length;
  }
  return { positions, indices };
}
