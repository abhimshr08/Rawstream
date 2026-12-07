import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// When building for GitHub Pages, use the repo name as the base path.
// Set VITE_BASE_URL=/Rawstream/ in the CI environment.
const base = process.env.VITE_BASE_URL || './';

// `npm run dev` proxies /api to a locally running server by default. Point it
// at a remote backend with VITE_DEV_API=http://host:port if needed.
const devApi = process.env.VITE_DEV_API || 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  base,
  server: {
    port: 5173,
    open: true,
    proxy: {
      '/api': {
        target: devApi,
        changeOrigin: true
      }
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
});
