#!/usr/bin/env node
/**
 * Thin wrapper: the old M5 device-SSH full chain is retired (WP14a/WP15).
 *
 * The current full-chain acceptance is `scripts/gw-local-up.mjs` (synthetic
 * release → bootstrap artifact → isolated-HOME control → local gateway → ticket
 * reveal → pending → approve → active → metrics → OTA → uninstall). The old
 * device SSH/password/credential lifecycle is no longer a product path and its
 * historical evidence stays in `docs/evidence/` (not rerun here).
 *
 * Usage: node scripts/m5-acceptance.mjs [same args as gw-local-up.mjs]
 * Exit: the delegated runner's exit code.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
console.log(
  '[m5-acceptance] retired device-SSH chain; delegating to scripts/gw-local-up.mjs ' +
    '(gateway/token/OTA full chain)',
)
const result = spawnSync(process.execPath, [join(REPO, 'scripts', 'gw-local-up.mjs'), ...process.argv.slice(2)], {
  cwd: REPO,
  stdio: 'inherit',
  env: process.env,
})
if (result.error !== undefined) {
  console.error('[m5-acceptance] failed to run gw-local-up.mjs:', result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
