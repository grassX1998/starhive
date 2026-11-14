import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  createGateway,
  DEFAULT_HOST,
  DEFAULT_PORT,
  type CreateGatewayOptions,
} from './index.js'
import { consoleLogger } from './types.js'

const USAGE = `Usage: node main.js [options]

  --root <dir>       数据目录（默认 ~/.local/share/starhive-hub）
  --host <addr>      监听地址（默认 ${DEFAULT_HOST}；非 loopback 且无 TLS 时拒绝启动）
  --port <port>      监听端口（默认 ${DEFAULT_PORT}）
  --web-dir <dir>    Web 静态资源目录（默认 <root>/current/web）
  --help             显示帮助
`

interface CliOptions {
  root: string
  host: string
  port: number
  webDir?: string
}

function parseCli(argv: string[]): CliOptions | undefined {
  const result: CliOptions = {
    root: join(homedir(), '.local', 'share', 'starhive-hub'),
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
  }

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string
    if (arg === '--help' || arg === '-h') return undefined
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`)

    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals)
    let value = equals === -1 ? undefined : arg.slice(equals + 1)
    if (value === undefined) {
      index += 1
      value = argv[index]
      if (value === undefined) throw new Error(`missing value for ${name}`)
    }

    switch (name) {
      case '--root':
        result.root = resolve(value)
        break
      case '--host':
        result.host = value
        break
      case '--port': {
        const port = Number(value)
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          throw new Error(`invalid port: ${value}`)
        }
        result.port = port
        break
      }
      case '--web-dir':
        result.webDir = resolve(value)
        break
      default:
        throw new Error(`unknown option: ${name}`)
    }
  }
  return result
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2))
  if (cli === undefined) {
    process.stdout.write(USAGE)
    return
  }

  const logger = consoleLogger()
  const options: CreateGatewayOptions = {
    root: cli.root,
    host: cli.host,
    port: cli.port,
    logger,
  }
  if (cli.webDir !== undefined) options.webDir = cli.webDir

  const gateway = await createGateway(options)
  logger.info(`gateway listening on ${gateway.url}`)

  // launcher 约定：监听 + 迁移完成后经 IPC 上报 ready；gen 原样回带。
  const gen = Number(process.env.STARHIVE_LAUNCH_GEN)
  if (typeof process.send === 'function') {
    process.send({ type: 'ready', gen })
  }

  let stopping = false
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    logger.info(`received ${signal}; shutting down`)
    try {
      await gateway.close()
    } finally {
      process.exit(0)
    }
  }

  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGHUP', () => {
    try {
      const config = gateway.reloadConfig()
      logger.info(`config reloaded: rev ${config.rev}`)
    } catch (error) {
      logger.error(`config reload failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}

const entry = process.argv[1]
const isMain = entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href

if (isMain) {
  void main().catch(error => {
    console.error(`[gateway] failed to start: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
