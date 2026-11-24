import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// monaco-editor 0.57 的 package exports 只暴露 `monaco-editor/*` → `esm/vs/*`；
// 代码按官方推荐写 `monaco-editor/esm/vs/...`，这里显式把它映回真实目录，避免解析到
// `esm/vs/esm/vs/...` 的不存在路径。
const monacoEsm = fileURLToPath(new URL('./node_modules/monaco-editor/esm/vs', import.meta.url))

const PRECOMPRESS_EXTS = new Set(['.js', '.css', '.html', '.svg', '.json'])
const PRECOMPRESS_MIN_BYTES = 1024

function shouldPrecompress(fileName: string): boolean {
  const dot = fileName.lastIndexOf('.')
  if (dot < 0) return false
  return PRECOMPRESS_EXTS.has(fileName.slice(dot))
}

function precompressDirectory(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      precompressDirectory(full)
      continue
    }
    if (!entry.isFile() || !shouldPrecompress(entry.name)) continue
    const size = statSync(full).size
    if (size < PRECOMPRESS_MIN_BYTES) continue
    const raw = readFileSync(full)
    const br = brotliCompressSync(raw, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 11 },
    })
    if (br.byteLength < raw.byteLength) {
      writeFileSync(`${full}.br`, br)
    }
    const gz = gzipSync(raw, { level: 9 })
    if (gz.byteLength < raw.byteLength) {
      writeFileSync(`${full}.gz`, gz)
    }
  }
}

function precompressAssets(): Plugin {
  let outDir = 'dist'
  return {
    name: 'starhive-precompress-assets',
    apply: 'build',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    closeBundle() {
      if (!existsSync(outDir)) {
        mkdirSync(outDir, { recursive: true })
        return
      }
      precompressDirectory(outDir)
    },
  }
}

// Dev 时把 /api 与 /ws 代理到本机 gateway；生产由 gateway 从 <root>/current/web 托管。
// 工作区包按 `source` 条件解析到 src，构建不依赖可能过期的 lib 产物（与 tsc/vitest 一致）。
export default defineConfig({
  plugins: [react(), precompressAssets()],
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
        // 按运行时依赖域拆块，保证首屏不拖入 xterm/katex/highlight.js 语言包等重依赖。
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/')
          const nmIndex = normalized.lastIndexOf('/node_modules/')
          const pkgPath = nmIndex >= 0 ? normalized.slice(nmIndex + '/node_modules/'.length) : ''
          if (
            pkgPath.startsWith('react/') ||
            pkgPath.startsWith('react-dom/') ||
            pkgPath.startsWith('scheduler/')
          ) {
            return 'react'
          }
          if (pkgPath.startsWith('@xterm/')) {
            return 'xterm'
          }
          if (normalized.includes('/packages/protocol/') || pkgPath.startsWith('zod/')) {
            return 'protocol'
          }
          if (
            pkgPath.startsWith('react-markdown/') ||
            pkgPath.startsWith('remark-gfm/') ||
            pkgPath.startsWith('remark-parse/') ||
            pkgPath.startsWith('remark-rehype/') ||
            pkgPath.startsWith('unified/')
          ) {
            return 'markdown'
          }
          if (pkgPath.startsWith('highlight.js/lib/core')) {
            return 'hljs-core'
          }
          return undefined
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
