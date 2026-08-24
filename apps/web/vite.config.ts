import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { overturePlugin } from './overture-plugin.ts';

export default defineConfig({
  plugins: [react(), overturePlugin()],
  server: { port: 5173 },
  // Workspace packages ship raw TypeScript; Vite transpiles them like app source.
  optimizeDeps: { exclude: ['@street-print/spec', '@street-print/core', '@street-print/sources', '@street-print/pipeline'] },
});
