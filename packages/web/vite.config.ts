import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// monaco-editor 0.57 的 package exports 只暴露 `monaco-editor/*` → `esm/vs/*`；
// 代码按官方推荐写 `monaco-editor/esm/vs/...`，这里显式把它映回真实目录，避免解析到
// `esm/vs/esm/vs/...` 的不存在路径。
const monacoEsm = fileURLToPath(new URL('./node_modules/monaco-editor/esm/vs', import.meta.url))

// Dev 时把 /api 与 /ws 代理到本机 gateway；生产由 gateway 从 <root>/current/web 托管。
// 工作区包按 `source` 条件解析到 src，构建不依赖可能过期的 lib 产物（与 tsc/vitest 一致）。
export default defineConfig({
  plugins: [react()],
  resolve: {
    conditions: ['source', 'module', 'browser', 'development|production'],
    alias: [{ find: /^monaco-editor\/esm\/vs/, replacement: monacoEsm }],
  },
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
          xterm: ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-unicode11'],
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
