import { defineConfig, type PluginOption } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { visualizer } from 'rollup-plugin-visualizer'
import { jamRooms } from './dev/jam-server'

// Vite serves the UI; Cloudflare Pages owns the lick API. Jam rooms
// (/api/room/<id>) are served in-process by the jamRooms plugin, unless
// JAM_ORIGIN points at a real worker (e.g. `wrangler dev`).
const jamOrigin = process.env.JAM_ORIGIN
const proxy = {
  ...(jamOrigin ? { '/api/room': { target: jamOrigin, ws: true, changeOrigin: true } } : {}),
  '/api': {
    target: process.env.LICK_API_ORIGIN || 'https://dailylick.com',
    changeOrigin: true,
  },
}

export default defineConfig({
  server: { proxy },
  preview: { proxy },
  plugins: [
    react(),
    tailwindcss(),
    jamOrigin ? undefined : jamRooms(),
    process.env.ANALYZE === 'true'
      ? visualizer({
          filename: 'bundle-stats.html',
          template: 'treemap',
          gzipSize: true,
          brotliSize: true,
        }) as PluginOption
      : undefined,
  ],
  build: {
    rollupOptions: {
      output: {
        // Split the heavy notation renderer into its own long-lived chunk so it
        // caches independently of app code. Tone.js is code-split automatically
        // via its dynamic import() (see utils/tone-loader); the group here only
        // gives its lazy chunk a stable, readable filename.
        manualChunks(id) {
          if (id.includes('node_modules/abcjs/')) return 'abcjs';
          if (id.includes('node_modules/tone/')) return 'tone';
        },
      },
    },
  },
})
