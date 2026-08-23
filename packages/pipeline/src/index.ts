import type { ModelSpec } from '@street-print/spec';
import { isValidBBox } from '@street-print/spec';
import {
  analysePrint, buildTerrainSolid, exportStl, exportThreeMf, validateMesh,
  type ModelFrame, type MeshReport, type PrintAnalysis, type TriMesh,
} from '@street-print/core';
import { getElevationSource, type ElevationGrid } from '@street-print/sources';

export type Stage = 'fetching' | 'meshing' | 'validating' | 'done';

export interface Progress {
  stage: Stage;
  /** 0..1 within the current stage, or -1 when indeterminate. */
  fraction: number;
  message: string;
}

export interface BuildOptions {
  signal?: AbortSignal;
  onProgress?: (p: Progress) => void;
}

/** One named solid in the finished model. Buildings/water become siblings here. */
export interface ModelPart {
  name: string;
  mesh: TriMesh;
  report: MeshReport;
}

export interface BuildResult {
  spec: ModelSpec;
  parts: ModelPart[];
  frame: ModelFrame;
  analysis: PrintAnalysis;
  grid: ElevationGrid;
  attribution: string[];
  elapsedMs: number;
}

/**
 * ModelSpec in, printable geometry out.
 *
 * This is the only entry point the UI or a future render server should call.
 * Adding the buildings, water and road layers means appending parts here --
 * nothing above this function has to change.
 */
export async function buildModel(spec: ModelSpec, opts: BuildOptions = {}): Promise<BuildResult> {
  const started = Date.now();
  if (!isValidBBox(spec.bbox)) throw new Error('invalid bounding box');

  const { signal, onProgress } = opts;
  const report = (stage: Stage, fraction: number, message: string) =>
    onProgress?.({ stage, fraction, message });

  report('fetching', 0, 'Fetching elevation tiles');
  const source = getElevationSource(spec.sources.elevation);
  const grid = await source.fetchGrid(spec.bbox, spec.resolution, {
    signal,
    onProgress: (done, total) =>
      report('fetching', done / total, `Elevation tiles ${done}/${total}`),
  });

  signal?.throwIfAborted();
  report('meshing', -1, 'Building terrain solid');
  const { mesh, frame } = buildTerrainSolid(grid, spec.print);

  report('validating', -1, 'Checking mesh for printability');
  const meshReport = validateMesh(mesh);
  const parts: ModelPart[] = [{ name: 'terrain', mesh, report: meshReport }];

  const analysis = analysePrint(frame, meshReport, spec.print);

  // Layers arrive here as additional parts, all sharing `frame`.
  if (spec.layers.buildings || spec.layers.water || spec.layers.roads || spec.layers.label) {
    analysis.warnings.push({
      level: 'info', code: 'layer-pending',
      message: 'Buildings, water, roads and base labels are not implemented yet -- ' +
        'terrain only for now.',
    });
  }

  report('done', 1, 'Complete');
  return {
    spec, parts, frame, analysis, grid,
    attribution: [grid.attribution],
    elapsedMs: Date.now() - started,
  };
}

export type ExportFormat = 'stl' | '3mf';

export interface ExportedFile {
  filename: string;
  mime: string;
  bytes: Uint8Array;
}

export function exportModel(result: BuildResult, format: ExportFormat): ExportedFile {
  const base = slug(result.spec.label) ||
    `terrain_${result.frame.centerLat.toFixed(4)}_${result.frame.centerLon.toFixed(4)}`;

  if (format === 'stl') {
    // STL holds one blob of triangles, so parts get concatenated.
    const merged = mergeParts(result.parts);
    return {
      filename: `${base}.stl`,
      mime: 'model/stl',
      bytes: exportStl(merged, `street-print ${base}`),
    };
  }

  return {
    filename: `${base}.3mf`,
    mime: 'model/3mf',
    bytes: exportThreeMf(
      result.parts.map((p) => ({ name: p.name, mesh: p.mesh })),
      {
        title: result.spec.label ?? base,
        designer: 'street-print',
        description: result.attribution.join(' | '),
      },
    ),
  };
}

function mergeParts(parts: ModelPart[]): TriMesh {
  if (parts.length === 1) return parts[0].mesh;
  let nv = 0, ni = 0;
  for (const p of parts) { nv += p.mesh.positions.length; ni += p.mesh.indices.length; }
  const positions = new Float32Array(nv);
  const indices = new Uint32Array(ni);
  let vo = 0, io = 0;
  for (const p of parts) {
    positions.set(p.mesh.positions, vo);
    const shift = vo / 3;
    for (let i = 0; i < p.mesh.indices.length; i++) indices[io + i] = p.mesh.indices[i] + shift;
    vo += p.mesh.positions.length;
    io += p.mesh.indices.length;
  }
  return { positions, indices };
}

function slug(s?: string): string {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
}
