import { useCallback, useEffect, useRef, useState } from 'react';
import type { ModelSpec } from '@street-print/spec';
import type { ExportFormat, Progress } from '@street-print/pipeline';
import type { BuildSummary, WorkerRequest, WorkerResponse } from './worker.ts';

export interface Geometry { positions: Float32Array; indices: Uint32Array }

export interface BuilderState {
  busy: boolean;
  progress: Progress | null;
  geometry: Geometry | null;
  summary: BuildSummary | null;
  error: string | null;
}

/**
 * Owns the geometry worker. Rebuilds are debounced and superseded, so dragging a
 * slider does not queue up a dozen full elevation fetches.
 */
export function useModelBuilder(spec: ModelSpec, debounceMs = 400) {
  const workerRef = useRef<Worker | null>(null);
  const idRef = useRef(0);
  const [state, setState] = useState<BuilderState>({
    busy: false, progress: null, geometry: null, summary: null, error: null,
  });

  useEffect(() => {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    workerRef.current = worker;

    worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      // Ignore anything from a superseded build.
      if (msg.type !== 'exported' && msg.id !== idRef.current) return;

      switch (msg.type) {
        case 'progress':
          setState((s) => ({ ...s, progress: msg.progress }));
          break;
        case 'result':
          setState({
            busy: false, progress: null, error: null,
            geometry: { positions: msg.positions, indices: msg.indices },
            summary: msg.summary,
          });
          break;
        case 'error':
          setState((s) => ({ ...s, busy: false, progress: null, error: msg.message }));
          break;
        case 'exported':
          downloadBytes(msg.bytes, msg.filename, msg.mime);
          break;
      }
    };

    return () => worker.terminate();
  }, []);

  const key = JSON.stringify(spec);
  useEffect(() => {
    const timer = setTimeout(() => {
      const worker = workerRef.current;
      if (!worker) return;
      const id = ++idRef.current;
      setState((s) => ({ ...s, busy: true, error: null }));
      const req: WorkerRequest = { type: 'build', id, spec: JSON.parse(key) };
      worker.postMessage(req);
    }, debounceMs);
    return () => clearTimeout(timer);
  }, [key, debounceMs]);

  const download = useCallback((format: ExportFormat) => {
    const req: WorkerRequest = { type: 'export', id: -1, format };
    workerRef.current?.postMessage(req);
  }, []);

  return { ...state, download };
}

function downloadBytes(bytes: Uint8Array, filename: string, mime: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
