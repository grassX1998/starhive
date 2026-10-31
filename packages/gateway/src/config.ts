/**
 * Gateway configuration loading (gateway-plan §4).
 *
 * The shape is owned by `@starhive/contracts` (`gatewayConfigSchema`); this
 * module only adds file IO and fail-closed error reporting. There is no
 * fallback/derived default route: a file that does not validate exactly is
 * rejected before any listener is bound.
 *
 * Reload is signal-driven (`SIGHUP`, wired in `app.ts`) rather than an HTTP
 * admin endpoint: the only local admin surface is the read-only status UDS.
 *
 * @module @starhive/gateway/config
 */

import { open, mkdir, readFile, rename, stat, chmod } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { gatewayConfigSchema, type GatewayConfig } from '@starhive/contracts'
import { GatewayConfigError } from './errors.js'

/** Upper bound on `config.json` (the approved example is ~500 bytes). */
export const MAX_GATEWAY_CONFIG_BYTES = 1024 * 1024

/**
 * Validate an already-parsed configuration object. Throws
 * `GatewayConfigError('CONFIG_INVALID')` listing every issue path, including
 * unknown fields (strict schema), empty listener tables, duplicate
 * bind/route-service pairs and non-loopback targets.
 */
export function validateGatewayConfig(input: unknown): GatewayConfig {
  const result = gatewayConfigSchema.safeParse(input)
  if (!result.success) {
    const detail = result.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ')
    throw new GatewayConfigError('CONFIG_INVALID', `gateway config is invalid: ${detail}`, detail)
  }
  return result.data
}

/** Read, parse and validate `config.json`. */
export async function loadGatewayConfig(path: string): Promise<GatewayConfig> {
  let raw: string
  try {
    const info = await stat(path)
    if (!info.isFile()) {
      throw new GatewayConfigError('CONFIG_UNREADABLE', `gateway config is not a regular file: ${path}`)
    }
    if (info.size > MAX_GATEWAY_CONFIG_BYTES) {
      throw new GatewayConfigError(
        'CONFIG_TOO_LARGE',
        `gateway config exceeds ${MAX_GATEWAY_CONFIG_BYTES} bytes: ${path}`,
      )
    }
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof GatewayConfigError) throw error
    throw new GatewayConfigError(
      'CONFIG_UNREADABLE',
      `cannot read gateway config ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new GatewayConfigError(
      'CONFIG_PARSE_FAILED',
      `gateway config is not valid JSON ${path}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return validateGatewayConfig(parsed)
}

/**
 * Atomic config replacement: write a 0600 temp file in the same directory,
 * fsync it, then rename over `path`. A crash leaves either the old or the new
 * file, never a partial one.
 */
export async function writeGatewayConfigAtomic(path: string, config: GatewayConfig): Promise<void> {
  const validated = validateGatewayConfig(config)
  const body = `${JSON.stringify(validated, null, 2)}\n`
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.${basename(path)}.tmp.${randomUUID()}`)
  const handle = await open(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(body, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await chmod(tmp, 0o600)
  await rename(tmp, path)
}
