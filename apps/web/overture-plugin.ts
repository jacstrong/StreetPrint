import { fileURLToPath } from 'node:url';
import type { Plugin, ViteDevServer } from 'vite';

/**
 * Serves Overture building footprints to the browser during development.
 *
 * Overture lives in Parquet on S3 and is queried with DuckDB, neither of which
 * can run in a browser -- so something server-side has to stand between them.
 * Vite's dev server is already a Node process, so in development it can be that
 * something, and `ssrLoadModule` lets it load the TypeScript extractor without
 * a separate build step or a second process to babysit.
 *
 * This is a development affordance, not a deployment story. A production build
 * has no such endpoint; the client gets a 404 and falls back to OpenStreetMap.
 * Shipping Overture means either a real service running this same extractor, or
 * preprocessing Overture into tiles that can be served statically.
 */
const MODULE = fileURLToPath(new URL('../../packages/sources/src/overture-node.ts', import.meta.url));
/** Repo-root relative, since the dev server's working directory is apps/web. */
const DEFAULT_CACHE = fileURLToPath(new URL('../../out/.cache/overture', import.meta.url));

interface ExtractorModule {
  fetchOvertureBuildings(bbox: {
    west: number; south: number; east: number; north: number;
  }, opts: { cacheDir?: string; onProgress?: (m: string) => void }): Promise<{
    buildings: unknown[]; fromCache: boolean; elapsedMs: number; attribution: string;
  }>;
}

function overlaps(
  ring: number[][],
  bbox: { west: number; south: number; east: number; north: number },
  margin: number,
): boolean {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of ring) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return maxX >= bbox.west - margin && minX <= bbox.east + margin
    && maxY >= bbox.south - margin && minY <= bbox.north + margin;
}

export function overturePlugin(cacheDir = DEFAULT_CACHE): Plugin {
  return {
    name: 'street-print:overture',
    configureServer(server: ViteDevServer) {
      server.middlewares.use('/api/overture', async (req, res) => {
        const url = new URL(req.url ?? '', 'http://localhost');
        const num = (k: string) => Number(url.searchParams.get(k));
        const bbox = { west: num('w'), south: num('s'), east: num('e'), north: num('n') };

        const send = (status: number, body: unknown) => {
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(body));
        };

        if (!Object.values(bbox).every(Number.isFinite)) {
          return send(400, { error: 'need numeric w, s, e, n query parameters' });
        }

        try {
          const mod = await server.ssrLoadModule(MODULE) as unknown as ExtractorModule;
          const result = await mod.fetchOvertureBuildings(bbox, {
            cacheDir,
            onProgress: (m) => server.config.logger.info(`  overture: ${m}`),
          });
          // The extraction cell is far larger than any print, so trim the
          // response to what was asked for plus a margin. Panning re-requests,
          // but that is served from the disk cache in milliseconds.
          const margin = 0.01;
          const buildings = (result.buildings as Array<{ ring: number[][] }>).filter((b) =>
            overlaps(b.ring, bbox, margin));

          send(200, {
            buildings,
            attribution: result.attribution,
            fromCache: result.fromCache,
            elapsedMs: result.elapsedMs,
            cellTotal: result.buildings.length,
          });
        } catch (err) {
          server.config.logger.error(`overture extraction failed: ${(err as Error).message}`);
          send(503, { error: (err as Error).message });
        }
      });
    },
  };
}
