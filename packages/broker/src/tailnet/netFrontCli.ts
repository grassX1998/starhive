import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { createControlFront } from './controlFront.js'

function parseOptions(argv: string[], allowed: readonly string[]): Map<string, string[]> {
  const allow = new Set(allowed)
  const map = new Map<string, string[]>()
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === undefined || !flag.startsWith('--')) {
      throw new Error(`unexpected argument: ${flag ?? ''}`)
    }
    if (!allow.has(flag)) throw new Error(`unknown option: ${flag}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`missing value for ${flag}`)
    }
    i += 1
    const existing = map.get(flag)
    if (existing === undefined) map.set(flag, [value])
    else existing.push(value)
  }
  return map
}

function single(map: Map<string, string[]>, key: string): string | undefined {
  const list = map.get(key)
  if (list === undefined || list.length === 0) return undefined
  return list[list.length - 1]
}

function parseHostPort(raw: string, flag: string): { host: string; port: number } {
  const trimmed = raw.trim()
  let host: string
  let portText: string
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']:')
    if (close === -1) throw new Error(`invalid ${flag}: ${raw}`)
    host = trimmed.slice(1, close)
    portText = trimmed.slice(close + 2)
  } else {
    const idx = trimmed.lastIndexOf(':')
    if (idx === -1) throw new Error(`invalid ${flag}: ${raw}`)
    host = trimmed.slice(0, idx)
    portText = trimmed.slice(idx + 1)
  }
  const port = Number(portText)
  if (host === '' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid ${flag}: ${raw}`)
  }
  return { host, port }
}

/**
 * 独立进程入口：`starhive-broker net-front --listen <host:port> --cert <pem> --key <pem> --upstream <host:port> [--bootstrap-dir <dir>]`
 */
export async function runNetFrontCommand(argv: string[]): Promise<number> {
  let options: Map<string, string[]>
  try {
    options = parseOptions(argv.slice(1), [
      '--listen',
      '--cert',
      '--key',
      '--upstream',
      '--bootstrap-dir',
      '--request-timeout-ms',
    ])
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    return 2
  }
  const listenValue = single(options, '--listen')
  const certValue = single(options, '--cert')
  const keyValue = single(options, '--key')
  const upstreamValue = single(options, '--upstream')
  if (
    listenValue === undefined ||
    certValue === undefined ||
    keyValue === undefined ||
    upstreamValue === undefined
  ) {
    process.stderr.write(
      'usage: starhive-broker net-front --listen <host:port> --cert <file> --key <file> --upstream <host:port> [--bootstrap-dir <dir>]\n',
    )
    return 2
  }

  try {
    const logger = {
      info: (message: string) => console.log(`[net-front] ${message}`),
      warn: (message: string) => console.warn(`[net-front] WARN ${message}`),
      error: (message: string) => console.error(`[net-front] ERROR ${message}`),
      debug: () => undefined,
    }
    const timeout = single(options, '--request-timeout-ms')
    if (timeout !== undefined) {
      const value = Number(timeout)
      if (!Number.isInteger(value) || value <= 0) {
        process.stderr.write(`invalid --request-timeout-ms: ${timeout}\n`)
        return 2
      }
    }
    const bootstrapDir = single(options, '--bootstrap-dir')
    const front = createControlFront({
      listen: parseHostPort(listenValue, '--listen'),
      upstream: parseHostPort(upstreamValue, '--upstream'),
      certPem: readFileSync(resolve(certValue), 'utf8'),
      keyPem: readFileSync(resolve(keyValue), 'utf8'),
      ...(bootstrapDir !== undefined ? { bootstrapDir: resolve(bootstrapDir) } : {}),
      ...(timeout !== undefined ? { requestTimeoutMs: Number(timeout) } : {}),
      logger,
    })
    const address = await front.listen()
    logger.info(`listening on ${address.host}:${address.port}`)

    await new Promise<void>(resolveShutdown => {
      const shutdown = (signal: string): void => {
        logger.info(`received ${signal}; shutting down`)
        void front.close().finally(() => resolveShutdown())
      }
      process.once('SIGTERM', () => shutdown('SIGTERM'))
      process.once('SIGINT', () => shutdown('SIGINT'))
    })
    return 0
  } catch (error) {
    process.stderr.write(`net-front failed: ${(error as Error).message}\n`)
    return 1
  }
}
