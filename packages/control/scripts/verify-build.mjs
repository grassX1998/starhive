/**
 * Post-build smoke check.
 *
 * tsup's default `removeNodeProtocol` rewrites `node:sqlite` to the bare
 * package name "sqlite", which this package would fail to import at runtime.
 * tsup.config.ts pins the behaviour; this check keeps the built entry honest
 * because the unit tests exercise src/, not lib/.
 */
const entries = {
  core: { path: '../lib/core/store/index.js', name: 'starhive-core-store' },
  policy: { path: '../lib/core/policy/index.js', name: 'starhive-core-policy' },
  dshkit: { path: '../lib/core/dshkit/index.js', name: 'starhive-dshkit' },
  transport: { path: '../lib/transport/index.js', name: 'starhive-transport' },
  artifacts: { path: '../lib/artifacts/index.js', name: 'starhive-artifacts' },
  gateways: { path: '../lib/gateways/index.js', name: 'starhive-gateways' },
  devices: { path: '../lib/devices/index.js', name: 'starhive-devices' },
  tasks: { path: '../lib/tasks/index.js', name: 'starhive-tasks' },
  agents: { path: '../lib/agents/index.js', name: 'starhive-agents' },
  scenarios: { path: '../lib/scenarios/index.js', name: 'starhive-scenarios' },
  flow: { path: '../lib/flow/index.js', name: 'starhive-flow' },
  review: { path: '../lib/review/index.js', name: 'starhive-review' },
  sessionsMgmt: { path: '../lib/sessions-mgmt/index.js', name: 'starhive-sessions-mgmt' },
  memory: { path: '../lib/memory/index.js', name: 'starhive-memory' },
  vaultsvc: { path: '../lib/vaultsvc/index.js', name: 'starhive-vaultsvc' },
  todo: { path: '../lib/todo/index.js', name: 'starhive-todo' },
  mainagent: { path: '../lib/mainagent/index.js', name: 'starhive-mainagent' },
  api: { path: '../lib/api/index.js', name: 'starhive-api' },
}

for (const [label, expected] of Object.entries(entries)) {
  const entry = new URL(expected.path, import.meta.url)
  const mod = await import(entry.href)
  if (mod.name !== expected.name || typeof mod.apply !== 'function') {
    console.error(
      `[starhive-control] built ${label} entry is not a usable Cordis plugin:`,
      entry.href,
    )
    process.exit(1)
  }
}
