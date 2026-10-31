import { defineConfig } from 'tsup'

/**
 * control 是多域合包：每个域一个 Cordis 插件入口。entry 用对象形式组织，
 * 后续域（policy/transport/devices/...）各自追加一条即可，构建产物落到
 * `lib/<域路径>/index.js`，与 package.json 的 exports 子路径对应。
 */
export default defineConfig({
  entry: {
    'core/store/index': 'src/core/store/index.ts',
    'core/policy/index': 'src/core/policy/index.ts',
    'core/dshkit/index': 'src/core/dshkit/index.ts',
    'transport/index': 'src/transport/index.ts',
    'artifacts/index': 'src/artifacts/index.ts',
    'gateways/index': 'src/gateways/index.ts',
    'devices/index': 'src/devices/index.ts',
    'tasks/index': 'src/tasks/index.ts',
    'agents/index': 'src/agents/index.ts',
    'scenarios/index': 'src/scenarios/index.ts',
    'flow/index': 'src/flow/index.ts',
    'review/index': 'src/review/index.ts',
    'sessions-mgmt/index': 'src/sessions-mgmt/index.ts',
    'memory/index': 'src/memory/index.ts',
    'vaultsvc/index': 'src/vaultsvc/index.ts',
    'todo/index': 'src/todo/index.ts',
    'mainagent/index': 'src/mainagent/index.ts',
    'api/index': 'src/api/index.ts',
  },
  format: ['esm'],
  target: 'node22',
  // tsup defaults to stripping `node:`; node:sqlite has no bare alias and the
  // emitted import must stay `node:sqlite`.
  removeNodeProtocol: false,
  dts: true,
  clean: true,
  sourcemap: true,
  outDir: 'lib',
})
