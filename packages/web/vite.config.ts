import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Dev 时把 /api 与 /ws 代理到本机 gateway；生产由 gateway 从 <root>/current/web 托管。
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    rollupOptions: {
      output: {
        // React 与 xterm 变更频率低，单独分块便于缓存。
        manualChunks: {
          react: ['react', 'react-dom'],
          xterm: ['@xterm/xterm', '@xterm/addon-fit'],
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:18080', changeOrigin: false },
      '/ws': { target: 'ws://127.0.0.1:18080', ws: true },
    },
  },
})
