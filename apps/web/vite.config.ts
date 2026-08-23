import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: { port: 5173 },
  // Workspace packages ship raw TypeScript; Vite transpiles them like app source.
  optimizeDeps: { exclude: ['@street-print/spec', '@street-print/core', '@street-print/sources', '@street-print/pipeline'] },
});
