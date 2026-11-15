import react from '@vitejs/plugin-react'
import { defineProject } from 'vitest/config'

// 根 vitest.config.ts 以 project 形式加载本文件；source 条件让 workspace 包直接解析到 src。
export default defineProject({
  plugins: [react()],
  resolve: { conditions: ['source'] },
  test: {
    name: 'web',
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./src/test/setup.ts'],
    clearMocks: true,
  },
})
