import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { notifyReady } from '@starhive/launcher/txn'
import { artifactManifestSchema, PROTOCOL_MIN_SUPPORTED, PROTOCOL_VERSION } from '@starhive/protocol'

import {
  createGateway,
  DEFAULT_HOST,
  DEFAULT_PORT,
  type CreateGatewayOptions,
} from './index.js'
import {
  addTrustedKey,
  readTrustedKeys,
  ReleasesError,
} from './releases.js'
import {
  DEFAULT_CA_DIR,
  initTls,
  renewServerCert,
  rotateCa,
  tlsInfo,
} from './tls.js'
import { Store } from './store.js'
import { consoleLogger } from './types.js'

const DEFAULT_ROOT = join(homedir(), '.local', 'share', 'starhive-hub')

const USAGE = `Usage:
  node main.mjs [options]
  node main.mjs --selfcheck --db <db-path>
  node main.mjs tls init|renew|rotate-ca [--hub-root <dir>] [--ca-dir <dir>] [--san <name-or-ip> ...]
  node main.mjs trust add <pubkey.pem> [--root <dir>]
  node main.mjs trust list [--root <dir>]

Options:
  --root <dir>       数据目录（默认 $STARHIVE_ROOT 或 ${DEFAULT_ROOT}）
  --host <addr>      监听地址（默认 ${DEFAULT_HOST}；非 loopback 且无 TLS 时拒绝启动）
  --port <port>      监听端口（默认 $STARHIVE_PORT 或 ${DEFAULT_PORT}）
  --web-dir <dir>    Web 静态资源目录（默认 <root>/current/web）
  --public-url <url> 对外地址（如 https://10.156.217.13:8443；安装命令与 caUrl）
  --help             显示帮助
`

interface CliOptions {
  root: string
  host: string
  port: number
  webDir?: string
  publicUrl?: string
}

function envPort(): number | undefined {
  const raw = process.env.STARHIVE_PORT
  if (raw === undefined || raw === '') return undefined
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid STARHIVE_PORT: ${raw}`)
  }
  return port
}

function parseCli(argv: string[]): CliOptions | undefined {
  const result: CliOptions = {
    root: resolve(process.env.STARHIVE_ROOT ?? DEFAULT_ROOT),
    host: DEFAULT_HOST,
    port: envPort() ?? DEFAULT_PORT,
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
      case '--public-url':
        result.publicUrl = value
        break
      default:
        throw new Error(`unknown option: ${name}`)
    }
  }
  return result
}

function optionalValue(argv: string[], index: number): string | undefined {
  const arg = argv[index + 1]
  return arg === undefined || arg.startsWith('--') ? undefined : arg
}

function rootFromArgs(argv: string[]): string {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] as string
    if (arg === '--root') {
      const value = optionalValue(argv, index)
      if (value === undefined) throw new Error('missing value for --root')
      return resolve(value)
    }
    if (arg.startsWith('--root=')) return resolve(arg.slice('--root='.length))
  }
  return resolve(process.env.STARHIVE_ROOT ?? DEFAULT_ROOT)
}

/** `main.mjs trust add <pubkey.pem>` / `trust list`；只打印公钥路径与指纹。 */
function runTrustCommand(argv: string[]): number {
  const action = argv[1]
  const root = rootFromArgs(argv)
  if (action === 'list') {
    const keys = readTrustedKeys(root)
    process.stdout.write(`${JSON.stringify({ root, keys }, null, 2)}\n`)
    return 0
  }
  if (action === 'add') {
    const keyPath = optionalValue(argv, 1)
    if (keyPath === undefined) {
      process.stderr.write('usage: main.mjs trust add <pubkey.pem> [--root <dir>]\n')
      return 2
    }
    try {
      const pem = readFileSync(resolve(keyPath), 'utf8')
      const key = addTrustedKey(root, pem)
      process.stdout.write(
        `trusted key ${key.fingerprint} from ${resolve(keyPath)} written to ${join(root, 'state', 'trust.json')}\n`,
      )
      return 0
    } catch (error) {
      process.stderr.write(`trust add failed: ${(error as Error).message}\n`)
      return 1
    }
  }
  process.stderr.write('usage: main.mjs trust add <pubkey.pem> | trust list [--root <dir>]\n')
  return 2
}

/** `main.mjs tls init|renew|rotate-ca`：生成/续签私有 CA 与服务器证书。 */
function runTlsCommand(argv: string[]): number {
  const action = argv[1]
  if (action !== 'init' && action !== 'renew' && action !== 'rotate-ca') {
    process.stderr.write(
      'usage: main.mjs tls init|renew|rotate-ca [--hub-root <dir>] [--ca-dir <dir>] [--san <name-or-ip> ...]\n',
    )
    return 2
  }
  let root = resolve(process.env.STARHIVE_ROOT ?? DEFAULT_ROOT)
  let caDir = DEFAULT_CA_DIR
  const sans: string[] = []
  for (let index = 2; index < argv.length; index += 1) {
    const arg = argv[index] as string
    if (!arg.startsWith('--')) {
      process.stderr.write(`unexpected argument: ${arg}\n`)
      return 2
    }
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals)
    let value = equals === -1 ? undefined : arg.slice(equals + 1)
    if (value === undefined) {
      index += 1
      value = argv[index]
      if (value === undefined) {
        process.stderr.write(`missing value for ${name}\n`)
        return 2
      }
    }
    if (name === '--hub-root' || name === '--root') root = resolve(value)
    else if (name === '--ca-dir') caDir = resolve(value)
    else if (name === '--san') sans.push(value)
    else {
      process.stderr.write(`unknown option: ${name}\n`)
      return 2
    }
  }

  try {
    const material =
      action === 'init'
        ? initTls({ root, caDir, sans })
        : action === 'renew'
          ? renewServerCert({ root, caDir, ...(sans.length > 0 ? { sans } : {}) })
          : rotateCa({ root, caDir, ...(sans.length > 0 ? { sans } : {}) })
    const info = tlsInfo(material)
    process.stdout.write(
      [
        `tls ${action} done`,
        `  root: ${root}`,
        `  ca dir: ${caDir}`,
        `  server cert: ${join(root, 'state', 'tls', 'server.crt')}`,
        `  ca certificate: ${join(root, 'state', 'tls', 'ca.crt')}`,
        ...(info !== undefined
          ? [`  ca fingerprint: ${info.caFingerprint}`, `  server pin: ${info.serverPin}`]
          : []),
        '',
      ].join('\n'),
    )
    return 0
  } catch (error) {
    process.stderr.write(`tls ${action} failed: ${(error as Error).message}\n`)
    return 1
  }
}

/**
 * `--selfcheck --db <copy>`：校验版本目录 manifest、协议区间，并在给定 DB 副本上试跑迁移。
 * 不监听端口、不发送 ready；成功 exit 0，失败打印原因并 exit 1。
 */
function runSelfcheck(argv: string[]): number {
  const dbIndex = argv.indexOf('--db')
  const dbPath = dbIndex === -1 ? undefined : argv[dbIndex + 1]
  if (dbPath === undefined || dbPath === '') {
    process.stderr.write('selfcheck requires --db <path>\n')
    return 2
  }
  let manifestPath: string
  try {
    manifestPath = fileURLToPath(new URL('./manifest.json', import.meta.url))
    readFileSync(manifestPath)
  } catch {
    const root = resolve(process.env.STARHIVE_ROOT ?? DEFAULT_ROOT)
    manifestPath = join(root, 'current', 'manifest.json')
  }
  try {
    const parsed = artifactManifestSchema.safeParse(
      JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown,
    )
    if (!parsed.success) {
      throw new ReleasesError('BAD_REQUEST', `invalid release manifest: ${manifestPath}`)
    }
    const { protocol, name, version } = parsed.data
    if (PROTOCOL_VERSION < protocol.min || PROTOCOL_VERSION > protocol.max) {
      throw new ReleasesError(
        'PROTOCOL_UNSUPPORTED',
        `${name}@${version} supports protocol [${protocol.min}, ${protocol.max}], this gateway is ${PROTOCOL_VERSION} (min ${PROTOCOL_MIN_SUPPORTED})`,
      )
    }
    const store = new Store(resolve(dbPath))
    try {
      store.migrate()
    } finally {
      store.close()
    }
    return 0
  } catch (error) {
    process.stderr.write(`selfcheck failed: ${(error as Error).message}\n`)
    return 1
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)

  if (argv[0] === 'trust') {
    process.exitCode = runTrustCommand(argv)
    return
  }
  if (argv[0] === 'tls') {
    process.exitCode = runTlsCommand(argv)
    return
  }
  if (argv[0] === '--selfcheck') {
    process.exitCode = runSelfcheck(argv)
    return
  }

  const cli = parseCli(argv)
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
  if (cli.publicUrl !== undefined) options.publicUrl = cli.publicUrl

  const gateway = await createGateway(options)
  logger.info(`gateway listening on ${gateway.url}`)

  // launcher 约定：监听 + 迁移完成后上报 ready；gen 原样回带。
  const gen = Number(process.env.STARHIVE_LAUNCH_GEN)
  gateway.markReady()
  notifyReady(gen)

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
    try {
      if (gateway.reloadTls()) logger.info('TLS certificates reloaded')
    } catch (error) {
      logger.error(`TLS reload failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}

const entry = process.argv[1]
// launcher 经 `<root>/current/main.mjs` 启动，而 ESM 默认把 import.meta.url 解析成真实路径，
// 因此两边都取 realpath 再比较。
const isMain =
  entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))

if (isMain) {
  void main().catch(error => {
    console.error(`[gateway] failed to start: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
