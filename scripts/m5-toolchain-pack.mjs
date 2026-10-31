#!/usr/bin/env node
/**
 * Legacy entry (WP05) — thin wrapper around the stable `toolchain-pack.mjs`.
 * Keeping this name avoids breaking existing harnesses while all packing logic
 * now lives in `@starhive/control/artifacts` (WP07).
 */
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
process.argv[1] = join(here, 'toolchain-pack.mjs')
await import(pathToFileURL(process.argv[1]).href)
