import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// When building for GitHub Pages, use the repo name as the base path.
// Set VITE_BASE_URL=/Rawstream/ in the CI environment.
const base = process.env.VITE_BASE_URL || './';

// `npm run dev` proxies /api to a locally running server by default. Point it
// at a remote backend with VITE_DEV_API=http://host:port if needed.
const devApi = process.env.VITE_DEV_API || 'http://localhost:3000';

// Default Tailscale backend for GitHub Pages static hosting.
// Injected at build time via define to prevent minifier from removing it.
const tailScaleUrl = process.env.VITE_TAILSCALE_URL || 'https://abhisheks-macbook-air.tail01d1f3.ts.net?build=vite-define-test';

export default defineConfig({
  plugins: [react()],
  base,
  define: {
    __TAILSCALE_URL__: JSON.stringify(tailScaleUrl)
  },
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
    emptyOutDir: true,
    // Use terser instead of esbuild to avoid platform-specific minifier bugs
    minify: 'terser',
    terserOptions: {
      compress: {
        // Keep the Tailscale URL constant
        keep_fargs: true,
        pure_getters: false
      },
      mangle: {
        // Don't mangle the __TAILSCALE_URL__ constant
        reserved: ['__TAILSCALE_URL__']
      }
    }
  }
});
