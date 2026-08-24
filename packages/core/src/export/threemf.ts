import { zipSync, strToU8 } from 'fflate';
import type { TriMesh } from '../mesh.ts';
import { meshBounds } from '../mesh.ts';

const CORE_NS = 'http://schemas.microsoft.com/3dmanufacturing/core/2015/02';

export interface ThreeMfObject {
  name: string;
  mesh: TriMesh;
  /** Display colour as #rrggbb. Slicers use it to tell the objects apart. */
  colour?: string;
}

export interface ThreeMfMeta {
  title?: string;
  designer?: string;
  description?: string;
}

/**
 * 3MF: a zip of XML. Preferred over STL because it carries real units, keeps
 * objects separate, and is the path to multi-material output -- terrain, water
 * and buildings as distinct extruders. Slicers union overlapping objects, which
 * is how we get away without boolean geometry for now.
 */
export function exportThreeMf(objects: ThreeMfObject[], meta: ThreeMfMeta = {}): Uint8Array {
  // Shift into the positive octant; some slicers dislike negative coordinates.
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  for (const o of objects) {
    const b = meshBounds(o.mesh);
    minX = Math.min(minX, b.min[0]);
    minY = Math.min(minY, b.min[1]);
    minZ = Math.min(minZ, b.min[2]);
  }

  // A base-materials group, so a slicer opens the file with the parts already
  // distinguishable rather than as a stack of identical grey objects.
  const coloured = objects.filter((o) => o.colour);
  const materialsId = objects.length + 1;
  const materialIndex = new Map<string, number>();
  coloured.forEach((o, i) => materialIndex.set(o.name, i));

  const materials = coloured.length > 0
    ? `<basematerials id="${materialsId}">` +
      coloured.map((o) =>
        `<base name="${esc(o.name)}" displaycolor="${normaliseColour(o.colour!)}"/>`).join('') +
      `</basematerials>`
    : '';

  const parts: string[] = [];
  objects.forEach((obj, n) => {
    const id = n + 1;
    const { positions: p, indices: idx } = obj.mesh;
    const verts: string[] = [];
    for (let i = 0; i < p.length; i += 3) {
      verts.push(`<vertex x="${f(p[i] - minX)}" y="${f(p[i + 1] - minY)}" z="${f(p[i + 2] - minZ)}"/>`);
    }
    const tris: string[] = [];
    for (let i = 0; i < idx.length; i += 3) {
      tris.push(`<triangle v1="${idx[i]}" v2="${idx[i + 1]}" v3="${idx[i + 2]}"/>`);
    }
    const slot = materialIndex.get(obj.name);
    const material = slot === undefined ? '' : ` pid="${materialsId}" pindex="${slot}"`;
    parts.push(
      `<object id="${id}" type="model" name="${esc(obj.name)}"${material}><mesh>` +
      `<vertices>${verts.join('')}</vertices>` +
      `<triangles>${tris.join('')}</triangles>` +
      `</mesh></object>`,
    );
  });

  const items = objects.map((_, n) => `<item objectid="${n + 1}"/>`).join('');
  const metaXml = [
    meta.title && `<metadata name="Title">${esc(meta.title)}</metadata>`,
    meta.designer && `<metadata name="Designer">${esc(meta.designer)}</metadata>`,
    meta.description && `<metadata name="Description">${esc(meta.description)}</metadata>`,
    `<metadata name="Application">street-print</metadata>`,
  ].filter(Boolean).join('');

  const model =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<model unit="millimeter" xml:lang="en-US" xmlns="${CORE_NS}">` +
    metaXml +
    `<resources>${materials}${parts.join('')}</resources>` +
    `<build>${items}</build>` +
    `</model>`;

  const contentTypes =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/>` +
    `</Types>`;

  const rels =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Target="/3D/3dmodel.model" Id="rel0" ` +
    `Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/>` +
    `</Relationships>`;

  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rels),
    '3D/3dmodel.model': strToU8(model),
  }, { level: 6 });
}

/** 3MF wants #RRGGBBAA. */
function normaliseColour(hex: string): string {
  const h = hex.replace('#', '');
  return `#${(h.length === 6 ? `${h}FF` : h).toUpperCase()}`;
}

const f = (n: number) => (Math.round(n * 1000) / 1000).toString();
const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
