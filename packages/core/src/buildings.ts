import earcut, { deviation } from 'earcut';
import polygonClipping from 'polygon-clipping';
import type { PrintSettings } from '@street-print/spec';
import { MeshBuilder, type TriMesh } from './mesh.ts';
import { elevToMm, lonLatToMm, mmToLonLat, type ModelFrame } from './frame.ts';
import { sampleGridElevation, type HeightGrid } from './terrain.ts';
import { emitRoof, orientedBoundingBox, roofRiseM, type RoofShape } from './roofs.ts';

export interface BuildingInput {
  /** Outer ring as [lon, lat] pairs, closed or not. */
  ring: number[][];
  holes?: number[][][];
  heightM: number;
  heightSource: 'tag' | 'levels' | 'inferred';
  kind?: string;
  name?: string;
  /** From roof:shape when mapped. Otherwise inferred from size and type. */
  roofShape?: RoofShape | null;
  /** From roof:height when mapped, in metres. */
  roofHeightM?: number | null;
}

export interface BuildingStats {
  input: number;
  placed: number;
  droppedOutside: number;
  droppedTiny: number;
  droppedBadGeometry: number;
  widened: number;
  byHeightSource: { tag: number; levels: number; inferred: number };
  tallestM: number;
  /** Narrowest footprint actually placed, in real metres. */
  narrowestM: number;
  roofs: Record<RoofShape, number>;
}

export interface BuildingsResult {
  mesh: TriMesh;
  stats: BuildingStats;
}

type Pt = [number, number];

/** How far each footprint sinks below the terrain beneath it, in mm. */
const EMBED_MM = 0.6;
/** Points closer together than this are the same point, in mm. */
const WELD_MM = 0.01;
/** Ceiling on centroid widening, so a sliver never balloons into a blob. */
const MAX_WIDEN = 3;
/** Most of a building's height a roof may claim, so walls never vanish. */
const MAX_ROOF_FRACTION = 0.45;
/** Above this footprint area a building is assumed to have a flat roof. */
const PITCHED_ROOF_MAX_AREA_M2 = 400;

/** OSM building values that are flat-roofed whatever their size. */
const FLAT_ROOF_KINDS = new Set([
  'commercial', 'retail', 'supermarket', 'industrial', 'warehouse', 'office',
  'apartments', 'hotel', 'hospital', 'parking', 'garages', 'roof', 'canopy',
  'civic', 'public', 'government', 'train_station', 'stadium', 'construction',
]);

/** Values that read as pitched even when the footprint is large. */
const PITCHED_ROOF_KINDS = new Set([
  'house', 'detached', 'semidetached_house', 'terrace', 'bungalow',
  'residential', 'church', 'chapel', 'cathedral', 'barn', 'farm', 'hut', 'cabin',
]);

/**
 * Guesses a roof shape when nothing is mapped -- which is almost always. Neither
 * OSM nor Overture had a single `roof:shape` across the whole of Price.
 *
 * Size carries most of the signal: a small footprint is a house and a house has
 * a pitched roof, while anything large enough to need a flat roof structurally
 * usually has one. Sheds get a lean-to, which is what sheds have.
 */
export function inferRoofShape(kind: string | undefined, areaM2: number): RoofShape {
  if (kind && FLAT_ROOF_KINDS.has(kind)) return 'flat';
  if (kind === 'shed' || kind === 'carport') return 'skillion';
  if (kind && PITCHED_ROOF_KINDS.has(kind)) return areaM2 > 1200 ? 'flat' : 'gabled';
  return areaM2 <= PITCHED_ROOF_MAX_AREA_M2 ? 'gabled' : 'flat';
}

/**
 * Extrudes building footprints into printable solids sitting on the terrain.
 *
 * Each building is closed independently -- top cap, bottom cap, side walls --
 * and every solid is sunk below the ground beneath it rather than being
 * boolean-subtracted from the terrain. Slicers union overlapping solids anyway,
 * so this gets a correct print without any CSG, and keeps buildings as a
 * separate 3MF object for multi-material output.
 */
export function buildBuildingSolids(
  buildings: BuildingInput[],
  frame: ModelFrame,
  grid: HeightGrid,
  print: PrintSettings,
): BuildingsResult {
  const mb = new MeshBuilder();
  const stats: BuildingStats = {
    input: buildings.length, placed: 0,
    droppedOutside: 0, droppedTiny: 0, droppedBadGeometry: 0, widened: 0,
    byHeightSource: { tag: 0, levels: 0, inferred: 0 },
    tallestM: 0, narrowestM: Infinity,
    roofs: { flat: 0, gabled: 0, hipped: 0, pyramidal: 0, skillion: 0 },
  };

  const halfW = frame.widthMm / 2;
  const halfH = frame.heightMm / 2;
  const minWallMm = print.nozzleMm * print.minPerimeters;
  const heightFactor = frame.mmPerMeter * frame.zExaggeration * print.buildingHeightScale;

  const clipRect: Pt[][] = [[
    [-halfW, -halfH], [halfW, -halfH], [halfW, halfH], [-halfW, halfH], [-halfW, -halfH],
  ]];

  for (const building of buildings) {
    const outer = cleanRing(project(building.ring, frame));
    if (outer.length < 3) continue;

    const holes = (building.holes ?? [])
      .map((h) => cleanRing(project(h, frame)))
      .filter((h) => h.length >= 3);

    // --- Trim to the model edge.
    //
    // A real clipper rather than Sutherland-Hodgman: SH cannot represent a
    // concave footprint that crosses the boundary more than twice, and instead
    // bridges the separate pieces with a zero-width sliver along the edge.
    // earcut then collapses that sliver, leaving the walls with nothing to meet
    // and the solid not watertight. This returns the pieces properly, holes and
    // all, and each becomes its own solid.
    const inside = outer.every(
      ([x, y]) => x >= -halfW && x <= halfW && y >= -halfH && y <= halfH,
    );

    let pieces: Pt[][][];
    if (inside) {
      pieces = [[outer, ...holes]];
    } else {
      try {
        pieces = polygonClipping.intersection([outer, ...holes] as never, clipRect as never) as Pt[][][];
      } catch {
        stats.droppedBadGeometry++;
        continue;
      }
      if (pieces.length === 0) { stats.droppedOutside++; continue; }
    }

    let placedAny = false;

    for (const piece of pieces) {
      let ring = cleanRing(piece[0]);
      if (ring.length < 3) continue;
      const pieceHoles = piece.slice(1).map(cleanRing).filter((h) => h.length >= 3);

      // --- Minimum printable width: the narrow dimension is what fails first.
      const areaMm2 = Math.abs(signedArea(ring));
      if (areaMm2 <= 0) { stats.droppedBadGeometry++; continue; }

      let widthMm = minimumWidth(ring);
      if (widthMm < minWallMm) {
        if (print.thinBuildings === 'drop') { stats.droppedTiny++; continue; }
        if (print.thinBuildings === 'widen') {
          const factor = Math.min(MAX_WIDEN, minWallMm / widthMm);
          ring = scaleAboutCentroid(ring, factor);
          for (let i = 0; i < pieceHoles.length; i++) {
            pieceHoles[i] = scaleAboutCentroid(pieceHoles[i], 1 / factor);
          }
          widthMm *= factor;
          stats.widened++;
        }
        // Widening is capped, so a truly degenerate outline -- usually a wall
        // segment mistagged as a building -- can still come out unprintable.
        if (widthMm < minWallMm && print.thinBuildings !== 'keep') {
          stats.widened -= print.thinBuildings === 'widen' ? 1 : 0;
          stats.droppedTiny++;
          continue;
        }
      }

      // --- Ground beneath this piece. Bottom goes under the lowest point so the
      //     solid never floats; top clears the highest so it never sinks in.
      let groundMin = Infinity, groundMax = -Infinity;
      for (const [x, y] of ring) {
        const [lon, lat] = mmToLonLat(frame, x, y);
        const z = elevToMm(frame, sampleGridElevation(grid, lon, lat));
        if (z < groundMin) groundMin = z;
        if (z > groundMax) groundMax = z;
      }
      if (!Number.isFinite(groundMin)) { stats.droppedBadGeometry++; continue; }

      const bottomZ = groundMin - EMBED_MM;
      const topZ = groundMax + building.heightM * heightFactor;
      if (topZ - bottomZ < 0.2) { stats.droppedTiny++; continue; }

      // --- Roof. The stated height is treated as the *total* silhouette, with
      //     the roof carved out of it rather than stacked on top: OSM's `height`
      //     means the full height including the roof, and stacking would inflate
      //     every building beyond what the data actually claims.
      const areaM2 = areaMm2 / (frame.mmPerMeter * frame.mmPerMeter);
      const shape = print.roofs === 'flat'
        ? 'flat'
        : building.roofShape
          ?? (print.roofs === 'auto' ? inferRoofShape(building.kind, areaM2) : 'flat');

      let riseMm = 0;
      if (shape !== 'flat') {
        const obbForRise = orientedBoundingBox(ring);
        const halfShortM = obbForRise
          ? obbForRise.halfShort / frame.mmPerMeter
          : Math.sqrt(areaM2) / 2;
        const riseM = roofRiseM(halfShortM, building.roofHeightM ?? null, print.roofPitchRad);
        riseMm = Math.min(
          riseM * heightFactor,
          (topZ - groundMax) * MAX_ROOF_FRACTION,     // never eat the whole wall
        );
      }
      const eaveZ = topZ - riseMm;

      // --- Winding: outer counter-clockwise, holes clockwise, so the solid
      //     interior is always on the left. One wall formula then serves both.
      if (signedArea(ring) < 0) ring.reverse();
      for (const hole of pieceHoles) if (signedArea(hole) > 0) hole.reverse();

      if (!emitSolid(mb, ring, pieceHoles, bottomZ, eaveZ)) {
        stats.droppedBadGeometry++;
        continue;
      }

      if (riseMm > 0.01) {
        const obb = orientedBoundingBox(ring);
        if (obb && emitRoof(mb, obb, eaveZ, riseMm, shape)) stats.roofs[shape]++;
        else stats.roofs.flat++;
      } else {
        stats.roofs.flat++;
      }

      placedAny = true;
      stats.narrowestM = Math.min(stats.narrowestM, widthMm / frame.mmPerMeter);
    }

    if (placedAny) {
      stats.placed++;
      stats.byHeightSource[building.heightSource]++;
      stats.tallestM = Math.max(stats.tallestM, building.heightM);
    }
  }

  if (!Number.isFinite(stats.narrowestM)) stats.narrowestM = 0;
  return { mesh: mb.build(), stats };
}

/** Returns false when the polygon cannot be triangulated reliably. */
function emitSolid(
  mb: MeshBuilder, outer: Pt[], holes: Pt[][], bottomZ: number, topZ: number,
): boolean {
  const coords: number[] = [];
  const holeIndices: number[] = [];

  for (const [x, y] of outer) coords.push(x, y);
  for (const hole of holes) {
    holeIndices.push(coords.length / 2);
    for (const [x, y] of hole) coords.push(x, y);
  }

  const cap = earcut(coords, holeIndices, 2);
  if (cap.length === 0) return false;

  // earcut degrades silently on self-intersecting input, which OSM does contain.
  // Comparing triangulated area against polygon area catches it for free.
  if (deviation(coords, holeIndices, 2, cap) > 1e-3) return false;

  const count = coords.length / 2;
  const top = mb.vertexCount;
  for (let i = 0; i < count; i++) mb.addVertex(coords[i * 2], coords[i * 2 + 1], topZ);
  const bottom = mb.vertexCount;
  for (let i = 0; i < count; i++) mb.addVertex(coords[i * 2], coords[i * 2 + 1], bottomZ);

  for (let t = 0; t < cap.length; t += 3) {
    mb.addTriangle(top + cap[t], top + cap[t + 1], top + cap[t + 2]);          // up
    mb.addTriangle(bottom + cap[t], bottom + cap[t + 2], bottom + cap[t + 1]); // down
  }

  // Walls, one strip per ring. Interior lies to the left of travel on every
  // ring given the winding fixed above, so this is the same formula throughout.
  const ranges: Array<[number, number]> = [[0, holeIndices[0] ?? count]];
  for (let h = 0; h < holeIndices.length; h++) {
    ranges.push([holeIndices[h], holeIndices[h + 1] ?? count]);
  }

  for (const [start, end] of ranges) {
    const len = end - start;
    if (len < 3) continue;
    for (let k = 0; k < len; k++) {
      const a = start + k;
      const b = start + ((k + 1) % len);
      mb.addTriangle(top + a, bottom + a, bottom + b);
      mb.addTriangle(top + a, bottom + b, top + b);
    }
  }
  return true;
}

function project(ring: number[][], frame: ModelFrame): Pt[] {
  return ring.map((p) => lonLatToMm(frame, p[0], p[1]));
}

/** Drops the closing duplicate, welds near-coincident points, removes collinear runs. */
function cleanRing(ring: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of ring) {
    const last = out[out.length - 1];
    if (last && Math.abs(last[0] - p[0]) < WELD_MM && Math.abs(last[1] - p[1]) < WELD_MM) continue;
    out.push(p);
  }
  while (out.length > 1) {
    const a = out[0], b = out[out.length - 1];
    if (Math.abs(a[0] - b[0]) < WELD_MM && Math.abs(a[1] - b[1]) < WELD_MM) out.pop();
    else break;
  }
  if (out.length < 3) return out;

  // Collinear removal keeps triangle counts down; OSM outlines carry a lot of
  // redundant vertices along straight façades.
  const simplified: Pt[] = [];
  for (let i = 0; i < out.length; i++) {
    const prev = out[(i - 1 + out.length) % out.length];
    const cur = out[i];
    const next = out[(i + 1) % out.length];
    const cross = (cur[0] - prev[0]) * (next[1] - prev[1]) - (cur[1] - prev[1]) * (next[0] - prev[0]);
    if (Math.abs(cross) > WELD_MM * WELD_MM) simplified.push(cur);
  }
  return simplified.length >= 3 ? simplified : out;
}

function signedArea(ring: Pt[]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return sum / 2;
}

/**
 * Narrowest dimension of a footprint: the smallest distance between two
 * parallel lines that enclose it.
 *
 * Computed by rotating calipers over the convex hull, which is exact for convex
 * footprints and a slight overestimate for concave ones. The cheaper
 * `2 * area / perimeter` is only right for long thin shapes -- it reports w/2
 * for a square of side w, which flagged half of lower Manhattan as unprintable
 * and widened buildings that were already fine.
 */
export function minimumWidth(ring: Pt[]): number {
  const hull = convexHull(ring);
  if (hull.length < 3) return 0;

  let best = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const len = Math.hypot(ex, ey);
    if (len < 1e-12) continue;

    // Farthest hull point from this supporting edge gives the extent across it.
    let far = 0;
    for (const p of hull) {
      const d = Math.abs((p[0] - a[0]) * ey - (p[1] - a[1]) * ex) / len;
      if (d > far) far = d;
    }
    if (far < best) best = far;
  }
  return Number.isFinite(best) ? best : 0;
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

/**
 * Inflates a footprint about its centroid.
 *
 * A true polygon offset would be better, but this is enough to lift a sliver up
 * to a printable width, and it cannot introduce self-intersections the way a
 * naive offset can.
 */
function scaleAboutCentroid(ring: Pt[], factor: number): Pt[] {
  let cx = 0, cy = 0;
  for (const [x, y] of ring) { cx += x; cy += y; }
  cx /= ring.length; cy /= ring.length;
  return ring.map(([x, y]) => [cx + (x - cx) * factor, cy + (y - cy) * factor] as Pt);
}


/**
 * Replaces a building outline with its `building:part` pieces where they exist.
 *
 * OSM models a tower with setbacks as a plain outline tagged with the full
 * height, plus `building:part` polygons carrying the real massing. Drawn
 * together the outline wins, because it is the tallest thing there, and the
 * Empire State Building prints as a box.
 *
 * Parts are matched to their parent by containment rather than by relation
 * membership: `type=building` relations exist but are far from universal, while
 * a part is always drawn inside the outline it refines.
 *
 * The outline is only dropped when its parts actually cover it. A single small
 * part on a large building -- an entrance canopy, say -- would otherwise delete
 * the building and leave a hole in the street.
 */
export function resolveBuildingParts(
  buildings: BuildingInput[], parts: BuildingInput[], minCoverage = 0.5,
): { buildings: BuildingInput[]; replaced: number; orphanParts: number } {
  if (parts.length === 0) return { buildings, replaced: 0, orphanParts: 0 };

  const outlines = buildings.map((b) => ({
    building: b,
    area: Math.abs(ringArea(b.ring)),
    parts: [] as BuildingInput[],
    partArea: 0,
  }));

  let orphanParts = 0;
  for (const part of parts) {
    const centre = ringCentroid(part.ring);
    // Smallest containing outline, so a part inside a courtyard building goes to
    // the building rather than to whatever larger polygon also encloses it.
    let best: typeof outlines[number] | null = null;
    for (const o of outlines) {
      if (!pointInRing(centre, o.building.ring)) continue;
      if (!best || o.area < best.area) best = o;
    }
    if (!best) { orphanParts++; continue; }
    best.parts.push(part);
    best.partArea += Math.abs(ringArea(part.ring));
  }

  const out: BuildingInput[] = [];
  let replaced = 0;
  for (const o of outlines) {
    if (o.parts.length > 0 && o.area > 0 && o.partArea / o.area >= minCoverage) {
      // Parts inherit the parent's identity where they carry none of their own.
      for (const part of o.parts) {
        out.push({ ...part, kind: part.kind ?? o.building.kind, name: part.name ?? o.building.name });
      }
      replaced++;
    } else {
      out.push(o.building);
    }
  }
  return { buildings: out, replaced, orphanParts };
}

/** Shoelace area of a lon/lat ring, in squared degrees. Sign carries winding. */
function ringArea(ring: number[][]): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return sum / 2;
}

function ringCentroid(ring: number[][]): [number, number] {
  let x = 0, y = 0;
  for (const p of ring) { x += p[0]; y += p[1]; }
  return [x / ring.length, y / ring.length];
}

/** Ray casting, counting crossings to the right of the point. */
function pointInRing(point: [number, number], ring: number[][]): boolean {
  const [px, py] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}
