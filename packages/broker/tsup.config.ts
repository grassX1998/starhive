import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/main.ts'],
  format: ['esm'],
  clean: true,
  outDir: 'lib',
  target: 'es2022',
  external: ['node-pty'],
  // tsup 默认剥掉所有 node: 前缀，而 node:sqlite 只能以 node: 形式加载。
  removeNodeProtocol: false,
})
