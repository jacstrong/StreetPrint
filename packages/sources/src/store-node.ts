import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FeatureStore } from './osm-cache.ts';
import type { OsmFeatures } from './types.ts';

/**
 * Disk-backed feature store for Node.
 *
 * Import this by path, never through the package index -- pulling `node:fs`
 * into the barrel would drag it into the browser bundle.
 */
export function createFileStore(dir = '.cache/osm'): FeatureStore {
  mkdirSync(dir, { recursive: true });
  const path = (key: string) => join(dir, `${key.replace(/[^a-z0-9.-]/gi, '_')}.json`);

  return {
    async get(key) {
      const file = path(key);
      if (!existsSync(file)) return undefined;
      try {
        return JSON.parse(readFileSync(file, 'utf8')) as OsmFeatures;
      } catch {
        return undefined;
      }
    },
    async set(key, value) {
      writeFileSync(path(key), JSON.stringify(value));
    },
  };
}
