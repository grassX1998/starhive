/**
 * Process entry helpers (`app/gateway.mjs` calls `main`).
 *
 * Startup is fail-closed: config validation, listener binding and the status
 * socket must all succeed, otherwise the process exits non-zero. There is no
 * direct-connect fallback. `SIGHUP` re-reads and atomically applies
 * `config.json`; a rejected reload keeps the previous configuration running.
 *
 * @module @starhive/gateway/app
 */

import { dirname, join } from 'node:path'
import type { GatewayConfig } from '@starhive/contracts'
import { loadGatewayConfig } from './config.js'
import { createJsonLogger, type RelayLogger } from './logger.js'
import { GatewayRelay, type GatewayRelayOptions } from './relay.js'
import { GatewayStatusServer } from './status.js'

export interface StartGatewayOptions {
  configPath: string
  /** Defaults to `<config dir>/state/gateway.sock` (0600). */
  statusSocketPath?: string
  gatewayVersion?: string
  logger?: RelayLogger
  idleTimeouts?: GatewayRelayOptions['idleTimeouts']
}

export interface RunningGateway {
  readonly relay: GatewayRelay
  readonly status: GatewayStatusServer
  readonly config: GatewayConfig
  reload(): Promise<GatewayConfig>
  stop(): Promise<void>
}

export interface GatewayCliParse {
  configPath?: string
  statusSocketPath?: string
  help: boolean
  errors: string[]
}

const USAGE = `Usage: gateway.mjs --config <path> [--status-socket <path>]

Reads a strict gateway config (contracts gatewayConfigSchema), binds the fixed
route table and serves read-only status over a 0600 Unix socket. SIGHUP reloads
the config atomically; SIGINT/SIGTERM stop all listeners and connections.
`

export function parseGatewayArgs(argv: string[]): GatewayCliParse {
  const parsed: GatewayCliParse = { help: false, errors: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--help' || arg === '-h') {
      parsed.help = true
      continue
    }
    const configEq = arg.startsWith('--config=') ? arg.slice('--config='.length) : null
    if (arg === '--config' || configEq !== null) {
      const value = configEq ?? argv[index + 1]
      if (configEq === null) index += 1
      if (!value) {
        parsed.errors.push('--config requires a path')
      } else {
        parsed.configPath = value
      }
      continue
    }
    const socketEq = arg.startsWith('--status-socket=') ? arg.slice('--status-socket='.length) : null
    if (arg === '--status-socket' || socketEq !== null) {
      const value = socketEq ?? argv[index + 1]
      if (socketEq === null) index += 1
      if (!value) {
        parsed.errors.push('--status-socket requires a path')
      } else {
        parsed.statusSocketPath = value
      }
      continue
    }
    parsed.errors.push(`unknown argument: ${arg}`)
  }
  if (!parsed.help && parsed.errors.length === 0 && !parsed.configPath) {
    parsed.errors.push('--config <path> is required')
  }
  return parsed
}

/** Load config, bind listeners, then start the status UDS. */
export async function startGateway(options: StartGatewayOptions): Promise<RunningGateway> {
  const logger = options.logger ?? createJsonLogger()
  let config: GatewayConfig
  try {
    config = await loadGatewayConfig(options.configPath)
  } catch (error) {
    logger({
      event: 'start-failed',
      code: errorCodeOf(error),
      message: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
  const relay = new GatewayRelay(config, {
    logger,
    ...(options.idleTimeouts === undefined ? {} : { idleTimeouts: options.idleTimeouts }),
  })
  try {
    await relay.start()
  } catch (error) {
    logger({
      event: 'start-failed',
      gatewayId: config.gatewayId,
      code: errorCodeOf(error),
      message: error instanceof Error ? error.message : String(error),
    })
    throw error
  }

  const statusSocketPath =
    options.statusSocketPath ?? join(dirname(options.configPath), 'state', 'gateway.sock')
  const status = new GatewayStatusServer({
    socketPath: statusSocketPath,
    relay,
    gatewayId: config.gatewayId,
    ...(options.gatewayVersion === undefined ? {} : { gatewayVersion: options.gatewayVersion }),
    logger,
  })
  try {
    await status.start()
  } catch (error) {
    await relay.stop()
    logger({
      event: 'start-failed',
      gatewayId: config.gatewayId,
      code: errorCodeOf(error),
      message: error instanceof Error ? error.message : String(error),
    })
    throw error
  }

  return {
    relay,
    status,
    get config(): GatewayConfig {
      return config
    },
    async reload(): Promise<GatewayConfig> {
      const next = await loadGatewayConfig(options.configPath)
      await relay.applyConfig(next)
      config = next
      return next
    },
    async stop(): Promise<void> {
      await status.stop()
      await relay.stop()
    },
  }
}

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return 'START_FAILED'
}

/** CLI runner used by `app/gateway.mjs`; resolves when a signal stops it. */
export async function main(argv: string[], logger: RelayLogger = createJsonLogger()): Promise<number> {
  const parsed = parseGatewayArgs(argv)
  if (parsed.help) {
    process.stdout.write(USAGE)
    return 0
  }
  if (parsed.errors.length > 0 || !parsed.configPath) {
    process.stderr.write(`${parsed.errors.join('\n')}\n\n${USAGE}`)
    return 2
  }

  let running: RunningGateway
  try {
    running = await startGateway({
      configPath: parsed.configPath,
      ...(parsed.statusSocketPath === undefined ? {} : { statusSocketPath: parsed.statusSocketPath }),
      logger,
    })
  } catch {
    // startGateway already logged the structured failure.
    return 1
  }

  return await new Promise<number>((resolve) => {
    let stopping = false
    const shutdown = (): void => {
      if (stopping) return
      stopping = true
      void running.stop().finally(() => resolve(0))
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
    process.once('SIGHUP', () => {
      void running.reload().catch((error: unknown) => {
        logger({
          event: 'reload-rejected',
          gatewayId: running.config.gatewayId,
          message: error instanceof Error ? error.message : String(error),
        })
      })
    })
  })
}
