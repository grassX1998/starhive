import { fileURLToPath } from 'node:url'

import react from '@vitejs/plugin-react'
import { defineProject } from 'vitest/config'

const protocolSourceAlias = fileURLToPath(
  new URL('../protocol/src/index.ts', import.meta.url),
)

// 根 vitest.config.ts 以 project 形式加载本文件；source 条件与 alias 让 workspace 包直接解析到 src。
export default defineProject({
  plugins: [react()],
  resolve: {
    conditions: ['source'],
    alias: { '@starhive/protocol': protocolSourceAlias },
  },
  test: {
    name: 'web',
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./src/test/setup.ts'],
    clearMocks: true,
  },
})
