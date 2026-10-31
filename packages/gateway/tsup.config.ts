import { defineConfig } from 'tsup'

/**
 * gateway 是独立部署单元：契约 schema 必须打进 release（发布目录不带
 * node_modules），因此不做 external；`app` 是 `app/gateway.mjs` 的入口。
 */
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    app: 'src/app.ts',
  },
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  outDir: 'lib',
  dts: true,
  clean: true,
  sourcemap: true,
  removeNodeProtocol: false,
  noExternal: ['@starhive/contracts'],
})
