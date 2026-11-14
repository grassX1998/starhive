import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { enrollDevice } from './enroll.js'
import { createBroker } from './index.js'
import { createConsoleLogger } from './log.js'

export const DEFAULT_ROOT = join(homedir(), '.local/share/starhive-broker2')

export interface CliCommand {
  name: 'enroll' | 'run' | 'help'
  root: string
  gatewayUrl?: string
  token?: string
  tmuxSocket?: string
}

const VALUE_OPTIONS = new Set(['gateway', 'token', 'root', 'tmux-socket'])

/**
 * 极简参数解析：`enroll|run [--key value|--key=value]`。
 * 未知命令/选项直接抛错，由 main 打 usage。
 */
export function parseCliArgs(argv: string[]): CliCommand {
  let name: CliCommand['name'] | undefined
  const values = new Map<string, string>()

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    if (arg === '--help' || arg === '-h') {
      return { name: 'help', root: DEFAULT_ROOT }
    }
    if (arg.startsWith('--')) {
      const separator = arg.indexOf('=')
      const key = separator >= 0 ? arg.slice(2, separator) : arg.slice(2)
      if (!VALUE_OPTIONS.has(key)) throw new Error(`unknown option --${key}`)
      let value: string | undefined
      if (separator >= 0) {
        value = arg.slice(separator + 1)
      } else {
        value = argv[index + 1]
        if (value === undefined || value.startsWith('--')) {
          throw new Error(`missing value for --${key}`)
        }
        index += 1
      }
      if (value.length === 0) throw new Error(`empty value for --${key}`)
      values.set(key, value)
      continue
    }
    if (name === undefined) {
      if (arg !== 'enroll' && arg !== 'run') throw new Error(`unknown command: ${arg}`)
      name = arg
      continue
    }
    throw new Error(`unexpected argument: ${arg}`)
  }

  return {
    name: name ?? 'help',
    root: values.get('root') ?? DEFAULT_ROOT,
    ...(values.get('gateway') !== undefined ? { gatewayUrl: values.get('gateway') } : {}),
    ...(values.get('token') !== undefined ? { token: values.get('token') } : {}),
    ...(values.get('tmux-socket') !== undefined ? { tmuxSocket: values.get('tmux-socket') } : {}),
  }
}

function printUsage(): void {
  process.stdout.write(
    [
      'usage:',
      '  starhive-broker enroll --gateway <http-url> --token <join-token> [--root <dir>]',
      '  starhive-broker run [--root <dir>] [--tmux-socket <name>]',
      '',
      `default root: ${DEFAULT_ROOT}`,
      '',
    ].join('\n'),
  )
}

/** CLI 入口；返回进程退出码。run 模式启动后由信号处理退出。 */
export async function main(argv: string[]): Promise<number> {
  const logger = createConsoleLogger()

  let command: CliCommand
  try {
    command = parseCliArgs(argv)
  } catch (error) {
    logger.error((error as Error).message)
    printUsage()
    return 2
  }

  if (command.name === 'help') {
    printUsage()
    return 0
  }

  if (command.name === 'enroll') {
    if (command.gatewayUrl === undefined || command.token === undefined) {
      logger.error('enroll requires --gateway and --token')
      printUsage()
      return 2
    }
    try {
      const credentials = await enrollDevice({
        gatewayUrl: command.gatewayUrl,
        token: command.token,
        root: command.root,
      })
      // 不回显 deviceSecret。
      process.stdout.write(`enrolled ${credentials.deviceId}\n`)
      return 0
    } catch (error) {
      logger.error(`enroll failed: ${(error as Error).message}`)
      return 1
    }
  }

  let readySent = false
  const broker = createBroker({
    root: command.root,
    ...(command.tmuxSocket !== undefined ? { tmuxSocket: command.tmuxSocket } : {}),
    logger,
    onReady: () => {
      // launcher 只等一次 ready；重连后的接受不再重复通知。
      if (readySent) return
      readySent = true
      if (typeof process.send === 'function') {
        process.send({ type: 'ready', gen: Number(process.env.STARHIVE_LAUNCH_GEN) })
      }
      logger.info('broker ready')
    },
  })

  try {
    await broker.start()
  } catch (error) {
    logger.error(`failed to start broker: ${(error as Error).message}`)
    return 1
  }

  let shuttingDown = false
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return
    shuttingDown = true
    logger.info(`received ${signal}, shutting down`)
    try {
      await broker.stop()
    } catch (error) {
      logger.warn(`shutdown error: ${(error as Error).message}`)
    }
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))

  return 0
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return import.meta.url === pathToFileURL(entry).href
  } catch {
    return false
  }
}

if (isMainModule()) {
  void main(process.argv.slice(2)).then(
    code => {
      process.exitCode = code
    },
    error => {
      console.error(error)
      process.exitCode = 1
    },
  )
}
