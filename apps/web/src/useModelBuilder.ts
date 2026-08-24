import { useCallback, useEffect, useRef, useState } from 'react';
import type { ModelSpec } from '@street-print/spec';
import type { ExportFormat, Progress } from '@street-print/pipeline';
import type { BuildSummary, PartGeometry, WorkerRequest, WorkerResponse } from './worker.ts';

export type Geometry = PartGeometry[];

export interface BuilderState {
  /** A build is running in the worker right now. */
  busy: boolean;
  /** Settings changed and a build is queued, but has not started. */
  pending: boolean;
  progress: Progress | null;
  geometry: Geometry | null;
  summary: BuildSummary | null;
  error: string | null;
}

export interface BuilderOptions {
  /** While true, no build is scheduled -- the user is still panning or zooming. */
  interacting?: boolean;
  minDelayMs?: number;
  maxDelayMs?: number;
}

/**
 * Owns the geometry worker and decides *when* to rebuild.
 *
 * Two rules, both about not making the user wait on work they are about to
 * invalidate:
 *
 *  - Nothing is scheduled while the map is being dragged or zoomed. The build
 *    starts once the view settles, not on every intermediate frame.
 *  - The debounce tracks how long the last build actually took. Small areas stay
 *    snappy at the floor delay; a large area that takes 1.5 s earns a
 *    proportionally longer wait, so dragging a slider across its range does not
 *    queue up a dozen expensive builds.
 */
export function useModelBuilder(spec: ModelSpec, options: BuilderOptions = {}) {
  const { interacting = false, minDelayMs = 250, maxDelayMs = 1500 } = options;

  const workerRef = useRef<Worker | null>(null);
  const idRef = useRef(0);
  /** Duration of the most recent build, which sets the next debounce. */
  const lastElapsedRef = useRef(0);

  const [state, setState] = useState<BuilderState>({
    busy: false, pending: false, progress: null, geometry: null, summary: null, error: null,
  });

  useEffect(() => {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = worker;

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if (msg.type !== 'exported' && msg.id !== idRef.current) return;   // superseded

      switch (msg.type) {
        case 'progress':
          setState((s) => ({ ...s, progress: msg.progress }));
          break;
        case 'result':
          lastElapsedRef.current = msg.summary.elapsedMs;
          setState({
            busy: false, pending: false, progress: null, error: null,
            geometry: msg.parts,
            summary: msg.summary,
          });
          break;
        case 'error':
          setState((s) => ({ ...s, busy: false, pending: false, progress: null, error: msg.message }));
          break;
        case 'exported':
          downloadBytes(msg.bytes, msg.filename, msg.mime);
          setState((s) => (s.busy ? { ...s, busy: false, progress: null } : s));
          break;
      }
    };

    return () => worker.terminate();
  }, []);

  const key = JSON.stringify(spec);

  useEffect(() => {
    if (interacting) {
      setState((s) => (s.pending ? s : { ...s, pending: true }));
      return;
    }

    const delay = Math.min(maxDelayMs, Math.max(minDelayMs, lastElapsedRef.current * 1.1));
    setState((s) => ({ ...s, pending: true }));

    const timer = setTimeout(() => {
      const worker = workerRef.current;
      if (!worker) return;
      const id = ++idRef.current;
      setState((s) => ({ ...s, busy: true, pending: false, error: null }));
      const req: WorkerRequest = { type: 'build', id, spec: JSON.parse(key) };
      worker.postMessage(req);
    }, delay);

    return () => clearTimeout(timer);
  }, [key, interacting, minDelayMs, maxDelayMs]);

  const download = useCallback((format: ExportFormat) => {
    const req: WorkerRequest = { type: 'export', id: -1, format };
    workerRef.current?.postMessage(req);
  }, []);

  /** Builds every tile of an oversized model and downloads them as one zip. */
  const downloadTiles = useCallback((bedMm: number) => {
    const worker = workerRef.current;
    if (!worker) return;
    const id = ++idRef.current;
    setState((s) => ({ ...s, busy: true, pending: false, error: null }));
    const req: WorkerRequest = { type: 'tiles', id, bedMm };
    worker.postMessage(req);
  }, []);

  return { ...state, download, downloadTiles };
}

function downloadBytes(bytes: Uint8Array, filename: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
