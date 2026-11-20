import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Dev 时把 /api 与 /ws 代理到本机 gateway；生产由 gateway 从 <root>/current/web 托管。
// 工作区包按 `source` 条件解析到 src，构建不依赖可能过期的 lib 产物（与 tsc/vitest 一致）。
export default defineConfig({
  plugins: [react()],
  resolve: { conditions: ['source', 'module', 'browser', 'development|production'] },
  build: {
    outDir: 'dist',
    assetsDir: 'assets',
    // es2022：保留 `||=` 等语法原样。默认 es2020 目标会让 esbuild 降级改写 xterm 6.0.0 的
    // requestMode（`let r;(…)(r||={})` → `(…)(void 0||(i={}))`，丢掉声明），严格模式下抛
    // ReferenceError，终端收到 DECRQM 查询（macOS 上 tmux 3.8 会发 `\e[?2026$p`）后整屏黑。
    target: 'es2022',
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
