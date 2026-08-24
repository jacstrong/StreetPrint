/// <reference lib="webworker" />
import type { ModelSpec } from '@street-print/spec';
import {
  buildModel, buildTiles, createElevationCache, exportModel, exportTileBundle,
  type ExportFormat, type Progress,
} from '@street-print/pipeline';
import type { BuildResult } from '@street-print/pipeline';

export interface BuildRequest { type: 'build'; id: number; spec: ModelSpec }
export interface ExportRequest { type: 'export'; id: number; format: ExportFormat }
export interface TilesRequest { type: 'tiles'; id: number; bedMm: number }
export type WorkerRequest = BuildRequest | ExportRequest | TilesRequest;

export interface ProgressMessage { type: 'progress'; id: number; progress: Progress }
export interface PartGeometry {
  name: string;
  positions: Float32Array;
  indices: Uint32Array;
  /** Per-vertex map layer, so the preview can colour water and roads. */
  classes?: Uint8Array;
}
export interface ResultMessage {
  type: 'result'; id: number;
  parts: PartGeometry[];
  summary: BuildSummary;
}
export interface ExportMessage {
  type: 'exported'; id: number; filename: string; mime: string; bytes: Uint8Array;
}
export interface ErrorMessage { type: 'error'; id: number; message: string }
export type WorkerResponse = ProgressMessage | ResultMessage | ExportMessage | ErrorMessage;

/** Everything the UI needs, minus the geometry itself. */
export interface BuildSummary {
  frame: BuildResult['frame'];
  analysis: BuildResult['analysis'];
  /** Per-part topology verdicts, in the same order as `parts`. */
  reports: Array<{ name: string; report: BuildResult['parts'][number]['report'] }>;
  buildings: BuildResult['buildings'];
  surface: BuildResult['surface'];
  gridWidth: number;
  gridHeight: number;
  gridResolutionM: number;
  repairedSamples: number;
  attribution: string[];
  elapsedMs: number;
  cached: boolean;
}

let current: BuildResult | null = null;
let inFlight: AbortController | null = null;
/** Lives for the worker's lifetime, so slider drags reuse the fetched raster. */
const elevationCache = createElevationCache(8);

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'tiles') {
    if (!current) return post({ type: 'error', id: msg.id, message: 'nothing built yet' });
    try {
      const { results } = await buildTiles(current.spec, msg.bedMm, {
        cache: elevationCache,
        onProgress: (progress) => post({ type: 'progress', id: msg.id, progress }),
      });
      const base = (current.spec.label ?? 'model').toLowerCase().replace(/[^a-z0-9]+/g, '_');
      const file = exportTileBundle(results, base || 'model');
      return post(
        { type: 'exported', id: msg.id, filename: file.filename, mime: file.mime, bytes: file.bytes },
        [file.bytes.buffer],
      );
    } catch (err) {
      return post({ type: 'error', id: msg.id, message: (err as Error).message });
    }
  }

  if (msg.type === 'export') {
    if (!current) return post({ type: 'error', id: msg.id, message: 'nothing built yet' });
    const file = exportModel(current, msg.format);
    return post(
      { type: 'exported', id: msg.id, filename: file.filename, mime: file.mime, bytes: file.bytes },
      [file.bytes.buffer],
    );
  }

  // A newer request supersedes whatever is still running.
  inFlight?.abort();
  const controller = new AbortController();
  inFlight = controller;

  try {
    const result = await buildModel(msg.spec, {
      signal: controller.signal,
      cache: elevationCache,
      onProgress: (progress) => post({ type: 'progress', id: msg.id, progress }),
    });
    if (controller.signal.aborted) return;
    current = result;

    // Copy so the transfer does not detach the buffers held by `current`,
    // which the export path still needs.
    const parts: PartGeometry[] = result.parts.map((part) => ({
      name: part.name,
      positions: Float32Array.from(part.mesh.positions),
      indices: Uint32Array.from(part.mesh.indices),
      classes: part.vertexClasses ? Uint8Array.from(part.vertexClasses) : undefined,
    }));
    const transfer = parts.flatMap((p) =>
      p.classes ? [p.positions.buffer, p.indices.buffer, p.classes.buffer]
                : [p.positions.buffer, p.indices.buffer]);

    post({
      type: 'result', id: msg.id, parts,
      summary: {
        frame: result.frame,
        analysis: result.analysis,
        reports: result.parts.map((p) => ({ name: p.name, report: p.report })),
        buildings: result.buildings,
        surface: result.surface,
        gridWidth: result.grid.width,
        gridHeight: result.grid.height,
        gridResolutionM: result.grid.resolutionM,
        repairedSamples: result.grid.repairedSamples,
        attribution: result.attribution,
        elapsedMs: result.elapsedMs,
        cached: result.cached,
      },
    }, transfer);
  } catch (err) {
    if ((err as Error)?.name === 'AbortError') return;
    post({ type: 'error', id: msg.id, message: (err as Error)?.message ?? String(err) });
  }
};

function post(message: WorkerResponse, transfer: Transferable[] = []): void {
  (self as unknown as Worker).postMessage(message, transfer);
}
