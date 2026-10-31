#!/usr/bin/env node
/**
 * Thin wrapper: the old M5 SSH deployment fixture drove `SystemSshBootstrap`,
 * which was removed with the device SSH registration path (WP14a).
 *
 * Current coverage lives in the control package:
 *   - gateway packaging/deploy/rollback/host-key/timeout: `src/gateways/*.test.ts`
 *   - deployment state machine, atomic current/previous, idempotency,
 *     upgrade/rollback/uninstall/recovery: `src/devices/deployment*.test.ts`
 *   - artifact packer/manifest/tree digest: `src/artifacts/*.test.ts`
 *
 * Usage: node scripts/m5-deploy-assert.mjs [--pnpm-args ...] (none needed)
 * Exit: the vitest run's exit code.
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
console.log(
  '[m5-deploy-assert] retired SSH device fixture; running the current control suites ' +
    '(gateways/devices deployment/artifacts)',
)
const result = spawnSync(
  'pnpm',
  [
    '--filter',
    '@starhive/control',
    'exec',
    'vitest',
    'run',
    'src/gateways',
    'src/devices/deployment.test.ts',
    'src/devices/deployment.recovery.test.ts',
    'src/artifacts',
  ],
  { cwd: REPO, stdio: 'inherit', env: process.env },
)
if (result.error !== undefined) {
  console.error('[m5-deploy-assert] failed to run vitest:', result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
