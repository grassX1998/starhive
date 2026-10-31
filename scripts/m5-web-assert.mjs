#!/usr/bin/env node
/**
 * Thin wrapper: the old M5 web assertion drove the retired four-element SSH
 * enrollment UI and credential endpoints (removed in WP14a/WP13).
 *
 * Current Device/enrollment UI coverage is the web package's vitest suite
 * (projection/state-machine + component tests), and the end-to-end token flow
 * is exercised by `scripts/gw-local-up.mjs` (control side). Historical CDP
 * evidence stays in `docs/evidence/m5-*` and is not counted as a current PASS.
 *
 * Usage: node scripts/m5-web-assert.mjs
 * Exit: the web suite's exit code.
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
console.log(
  '[m5-web-assert] retired SSH/credential CDP flow; running the current web suite ' +
    '(device/enrollment projections + components)',
)
const result = spawnSync('pnpm', ['--filter', '@starhive/web', 'test'], {
  cwd: REPO,
  stdio: 'inherit',
  env: process.env,
})
if (result.error !== undefined) {
  console.error('[m5-web-assert] failed to run web tests:', result.error.message)
  process.exit(1)
}
process.exit(result.status ?? 1)
