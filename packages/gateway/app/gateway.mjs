#!/usr/bin/env node
/**
 * Standalone gateway entry (systemd ExecStart target).
 *
 * The release layout is `current/app/gateway.mjs` + `current/lib/*`, so this
 * file only forwards to the built module. Run with:
 *   node app/gateway.mjs --config <path> [--status-socket <path>]
 */
import { main } from '../lib/app.js'

process.exitCode = await main(process.argv.slice(2))
