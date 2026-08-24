import earcut, { deviation } from 'earcut';
import type { BBox, PrintSettings } from '@street-print/spec';
import { groundExtent } from './geo.ts';
import { MeshBuilder, type TriMesh } from './mesh.ts';

/**
 * Splitting a model too big for one bed into printable tiles.
 *
 * Two things have to be true or the pieces will not assemble. Every tile must
 * share one scale and one elevation datum -- left alone each would scale to its
 * own longest side and zero its own lowest point, so neighbours would come out
 * at different sizes with mismatched surfaces. And tiles must abut exactly,
 * which means splitting the *geography* on exact boundaries rather than
 * splitting a finished mesh.
 *
 * Registration is a tabbed slab underneath each tile: an extruded polygon from
 * -thickness to 0, with tabs along the edges that face a neighbour and matching
 * notches on the opposite side. It sits below the model proper and overlaps it
 * in plan, so it merges into the same printed object without any boolean work.
 */

export interface TileSpec {
  col: number;
  row: number;
  /** Grid reference, A1 style, for keeping track of the pieces. */
  label: string;
  bbox: BBox;
  /** Physical size of this tile, in mm. */
  widthMm: number;
  heightMm: number;
  /** Which edges meet another tile. */
  mates: { north: boolean; south: boolean; east: boolean; west: boolean };
}

export interface TilePlan {
  cols: number;
  rows: number;
  tiles: TileSpec[];
  /** Shared scale, which every tile must be built at. */
  mmPerMeter: number;
  /** Size of the whole assembled model, in mm. */
  totalMm: [number, number];
}

export interface TileOptions {
  /** Usable bed, in mm. Tiles are sized to fit inside it. */
  bedMm: number;
  /** Margin left around each tile on the bed. */
  marginMm?: number;
}

/**
 * Works out the tile grid for a model.
 *
 * Returns a single tile when the model already fits, so callers can plan
 * unconditionally.
 */
export function planTiles(bbox: BBox, print: PrintSettings, opts: TileOptions): TilePlan {
  const { widthM, heightM } = groundExtent(bbox);
  const mmPerMeter = print.sizeMm / Math.max(widthM, heightM);
  const totalW = widthM * mmPerMeter;
  const totalH = heightM * mmPerMeter;

  const usable = Math.max(20, opts.bedMm - (opts.marginMm ?? 10) * 2);
  const cols = Math.max(1, Math.ceil(totalW / usable - 1e-9));
  const rows = Math.max(1, Math.ceil(totalH / usable - 1e-9));

  const lonStep = (bbox.east - bbox.west) / cols;
  const latStep = (bbox.north - bbox.south) / rows;

  const tiles: TileSpec[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      // Row 0 is the northern row, so labels read like a map.
      const north = bbox.north - latStep * row;
      const south = north - latStep;
      const west = bbox.west + lonStep * col;

      tiles.push({
        col, row,
        label: `${String.fromCharCode(65 + row)}${col + 1}`,
        bbox: { west, east: west + lonStep, south, north },
        widthMm: totalW / cols,
        heightMm: totalH / rows,
        mates: {
          north: row > 0,
          south: row < rows - 1,
          west: col > 0,
          east: col < cols - 1,
        },
      });
    }
  }

  return { cols, rows, tiles, mmPerMeter, totalMm: [totalW, totalH] };
}

export interface JoinerOptions {
  /** Thickness of the registration slab, in mm. */
  thicknessMm: number;
  /** How far a tab protrudes, in mm. */
  tabDepthMm: number;
  /** Tab length along the edge, in mm. */
  tabWidthMm: number;
  /** Slack cut into each notch so a tab actually fits. */
  clearanceMm: number;
}

export const DEFAULT_JOINER: JoinerOptions = {
  thicknessMm: 3,
  tabDepthMm: 5,
  tabWidthMm: 14,
  clearanceMm: 0.25,
};

/**
 * A registration slab for one tile, as a closed prism from -thickness to 0.
 *
 * Tabs go on the east and south edges, notches on the west and north, so any
 * two neighbours present a tab to a notch. Sitting below z=0 it overlaps the
 * model body in plan and merges with it in the slicer.
 */
export function buildTileJoiner(tile: TileSpec, opts: JoinerOptions = DEFAULT_JOINER): TriMesh | null {
  if (!tile.mates.north && !tile.mates.south && !tile.mates.east && !tile.mates.west) return null;

  const outline = joinerOutline(tile, opts);
  if (outline.length < 3) return null;

  const mb = new MeshBuilder();
  const top: number[] = [];
  const bottom: number[] = [];
  for (const [x, y] of outline) {
    top.push(mb.addVertex(x, y, 0));
    bottom.push(mb.addVertex(x, y, -opts.thicknessMm));
  }

  // Caps, triangulated rather than fanned. A tabbed outline is not convex, so a
  // fan from one corner would both cover the wrong area and emit zero-area
  // faces along every edge collinear with the fan origin.
  const flat: number[] = [];
  for (const [x, y] of outline) flat.push(x, y);
  const cap = earcut(flat, [], 2);
  if (cap.length === 0 || deviation(flat, [], 2, cap) > 1e-3) return null;

  for (let k = 0; k < cap.length; k += 3) {
    mb.addTriangle(top[cap[k]], top[cap[k + 1]], top[cap[k + 2]]);
    mb.addTriangle(bottom[cap[k]], bottom[cap[k + 2]], bottom[cap[k + 1]]);
  }

  // Walls, wound so the interior stays on the left as the terrain skirt does.
  const n = outline.length;
  for (let k = 0; k < n; k++) {
    const j = (k + 1) % n;
    mb.addTriangle(top[k], bottom[k], bottom[j]);
    mb.addTriangle(top[k], bottom[j], top[j]);
  }

  return mb.build();
}

/**
 * Tile outline with interlocking tabs, counter-clockwise from the SW corner.
 *
 * Tab positions are measured from the same end of each shared edge on both
 * tiles, so a tab always lands opposite the notch it belongs in.
 */
export function joinerOutline(tile: TileSpec, opts: JoinerOptions): Array<[number, number]> {
  const hw = tile.widthMm / 2;
  const hh = tile.heightMm / 2;
  const pts: Array<[number, number]> = [];

  // South edge, west to east. Outward is -Y.
  pts.push([-hw, -hh]);
  addTeeth(pts, [-hw, -hh], [hw, -hh], [0, -1], tile.mates.south, true, opts);

  // East edge, south to north. Outward is +X.
  pts.push([hw, -hh]);
  addTeeth(pts, [hw, -hh], [hw, hh], [1, 0], tile.mates.east, true, opts);

  // North edge, east to west. Outward is +Y.
  pts.push([hw, hh]);
  addTeeth(pts, [hw, hh], [-hw, hh], [0, 1], tile.mates.north, false, opts);

  // West edge, north to south. Outward is -X.
  pts.push([-hw, hh]);
  addTeeth(pts, [-hw, hh], [-hw, -hh], [-1, 0], tile.mates.west, false, opts);

  return pts;
}

/**
 * Inserts tabs (protruding) or notches (cut in) along one edge.
 *
 * A notch is widened by the clearance on each side and deepened by it too,
 * otherwise the tab it receives is exactly its own size and will not go in.
 */
function addTeeth(
  out: Array<[number, number]>,
  from: [number, number],
  to: [number, number],
  outward: [number, number],
  mates: boolean,
  protrude: boolean,
  opts: JoinerOptions,
): void {
  if (!mates) return;

  const dx = to[0] - from[0], dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  const count = Math.max(1, Math.min(4, Math.floor(length / 45)));
  const tabW = Math.min(opts.tabWidthMm, length / (count * 2 + 1));
  if (tabW < 2) return;

  const slack = protrude ? 0 : opts.clearanceMm;
  const depth = (opts.tabDepthMm + slack) * (protrude ? 1 : -1);
  const ux = dx / length, uy = dy / length;

  for (let k = 0; k < count; k++) {
    // Evenly spaced along the edge, measured from the same end on both tiles.
    const centre = (length * (k + 1)) / (count + 1);
    const a = centre - tabW / 2 - slack;
    const b = centre + tabW / 2 + slack;

    const at = (d: number, off: number): [number, number] => [
      from[0] + ux * d + outward[0] * off,
      from[1] + uy * d + outward[1] * off,
    ];

    out.push(at(a, 0), at(a, depth), at(b, depth), at(b, 0));
  }
}
