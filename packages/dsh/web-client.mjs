/**
 * Build the browser half of @starhive/dsh from the web sources in
 * `packages/web` (docs/21 §1.4). DSH addresses a client bundle by the Loader
 * row's package name, so the shell module id is `@starhive/dsh`.
 *
 * Usage from the package build script: `node web-client.mjs [--term]`.
 */
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = join(here, '..', 'web')
const args = ['build.client.mjs', '--out', join(here, 'lib'), ...process.argv.slice(2)]
const result = spawnSync(process.execPath, args, { cwd: webDir, stdio: 'inherit' })
if (result.status !== 0) process.exit(result.status ?? 1)
