import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { CreateGatewayOptions } from './index.js'

const DEFAULT_ROOT = join(homedir(), '.local', 'share', 'starhive-hub')

const USAGE = `Usage:
  node main.mjs [options]
  node main.mjs --selfcheck --db <db-path>
  node main.mjs tls init|renew|rotate-ca [--hub-root <dir>] [--ca-dir <dir>] [--san <name-or-ip> ...]
  node main.mjs tls issue --out <dir> --san <name-or-ip> [--san ...] [--name <base>] [--ca-dir <dir>]
  node main.mjs tls reissue --san <name-or-ip> [--san ...] [--hub-root <dir>] [--ca-dir <dir>]
  node main.mjs trust add <pubkey.pem> [--root <dir>]
  node main.mjs trust list [--root <dir>]
  node main.mjs net-front --listen <host:port> --cert <file> --key <file> --upstream <host:port> [--bootstrap-dir <dir>]

Options:
  --root <dir>       数据目录（默认 $STARHIVE_ROOT 或 ${DEFAULT_ROOT}）
  --host <addr>      监听地址，可重复（默认 127.0.0.1；非 loopback 且无 TLS 时拒绝启动）
  --port <port>      监听端口（默认 $STARHIVE_PORT 或 18080）
  --web-dir <dir>    Web 静态资源目录（默认 <root>/current/web）
  --public-url <url> 对外地址（如 https://10.156.217.13:8443；安装命令与 caUrl）
  --help             显示帮助
`

interface CliOptions {
  root: string
  hosts: string[]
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
    hosts: [],
    port: envPort() ?? 18080,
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
        result.hosts.push(value)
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
  if (result.hosts.length === 0) result.hosts.push('127.0.0.1')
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

interface ParsedOptions {
  values: Map<string, string[]>
}

/** 极简 `--key value` / `--key=value` 解析；同一 key 可出现多次。 */
function parseOptions(argv: string[], start: number): ParsedOptions {
  const values = new Map<string, string[]>()
  for (let index = start; index < argv.length; index += 1) {
    const arg = argv[index] as string
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`)
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals)
    let value = equals === -1 ? undefined : arg.slice(equals + 1)
    if (value === undefined) {
      index += 1
      value = argv[index]
      if (value === undefined) throw new Error(`missing value for ${name}`)
    }
    const list = values.get(name) ?? []
    list.push(value)
    values.set(name, list)
  }
  return { values }
}

function single(options: ParsedOptions, name: string): string | undefined {
  return options.values.get(name)?.[0]
}

function all(options: ParsedOptions, name: string): string[] {
  return options.values.get(name) ?? []
}

function assertOnly(options: ParsedOptions, allowed: readonly string[]): void {
  for (const name of options.values.keys()) {
    if (!allowed.includes(name)) throw new Error(`unknown option: ${name}`)
  }
}

/** `main.mjs trust add <pubkey.pem>` / `trust list`；只打印公钥路径与指纹。 */
async function runTrustCommand(argv: string[]): Promise<number> {
  const action = argv[1]
  const root = rootFromArgs(argv)
  const { addTrustedKey, readTrustedKeys } = await import('./releases.js')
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

/**
 * `main.mjs tls init|renew|rotate-ca|issue|reissue`。
 * issue 用同一私有 CA 为外部服务签发叶子证书；reissue 复用 hub 私钥换 SAN。
 */
async function runTlsCommand(argv: string[]): Promise<number> {
  const action = argv[1]
  if (
    action !== 'init' &&
    action !== 'renew' &&
    action !== 'rotate-ca' &&
    action !== 'issue' &&
    action !== 'reissue'
  ) {
    process.stderr.write(
      'usage: main.mjs tls init|renew|rotate-ca|issue|reissue [--hub-root <dir>] [--ca-dir <dir>] [--san <name-or-ip> ...]\n',
    )
    return 2
  }

  let options: ParsedOptions
  try {
    options = parseOptions(argv, 2)
    assertOnly(options, ['--hub-root', '--root', '--ca-dir', '--san', '--out', '--name'])
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n`)
    return 2
  }
  let root = resolve(process.env.STARHIVE_ROOT ?? DEFAULT_ROOT)
  const hubRoot = single(options, '--hub-root') ?? single(options, '--root')
  if (hubRoot !== undefined) root = resolve(hubRoot)
  const caDirValue = single(options, '--ca-dir')
  const sans = all(options, '--san')

  try {
    const tls = await import('./tls.js')
    const caDir = caDirValue === undefined ? tls.DEFAULT_CA_DIR : resolve(caDirValue)

    if (action === 'issue') {
      const outValue = single(options, '--out')
      if (outValue === undefined) {
        process.stderr.write('tls issue requires --out <dir>\n')
        return 2
      }
      if (sans.length === 0) {
        process.stderr.write('tls issue requires at least one --san\n')
        return 2
      }
      const issued = tls.issueServiceCert({
        caDir,
        sans,
        outDir: resolve(outValue),
        ...(single(options, '--name') !== undefined ? { name: single(options, '--name') as string } : {}),
      })
      const certPem = readFileSync(issued.certPath, 'utf8')
      process.stdout.write(
        [
          'tls issue done',
          `  certificate: ${issued.certPath}`,
          `  private key: ${issued.keyPath}`,
          `  sans: ${issued.sans.join(', ')}`,
          `  pin: ${tls.serverPin(certPem)}`,
          '',
        ].join('\n'),
      )
      return 0
    }

    if (action === 'reissue') {
      if (sans.length === 0) {
        process.stderr.write('tls reissue requires at least one --san\n')
        return 2
      }
      const material = tls.reissueServerCert({ root, caDir, sans })
      const info = tls.tlsInfo(material)
      process.stdout.write(
        [
          'tls reissue done',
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
    }

    const material =
      action === 'init'
        ? tls.initTls({ root, caDir, sans })
        : action === 'renew'
          ? tls.renewServerCert({ root, caDir, ...(sans.length > 0 ? { sans } : {}) })
          : tls.rotateCa({ root, caDir, ...(sans.length > 0 ? { sans } : {}) })
    const info = tls.tlsInfo(material)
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

function parseHostPort(value: string, field: string): { host: string; port: number } {
  const trimmed = value.trim()
  let host: string
  let portRaw: string
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']')
    if (end === -1 || trimmed[end + 1] !== ':') throw new Error(`invalid ${field}: ${value}`)
    host = trimmed.slice(1, end)
    portRaw = trimmed.slice(end + 2)
  } else {
    const index = trimmed.lastIndexOf(':')
    if (index <= 0) throw new Error(`invalid ${field}: ${value}`)
    host = trimmed.slice(0, index)
    portRaw = trimmed.slice(index + 1)
  }
  const port = Number(portRaw)
  if (host === '' || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid ${field}: ${value}`)
  }
  return { host, port }
}

/**
 * `main.mjs net-front`：独立进程的控制面前门。
 * 只依赖 controlFront（node 内置模块），不加载 hub 的 DB/运行态。
 */
async function runNetFrontCommand(argv: string[]): Promise<number> {
  let options: ParsedOptions
  try {
    options = parseOptions(argv, 1)
    assertOnly(options, [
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
      'usage: main.mjs net-front --listen <host:port> --cert <file> --key <file> --upstream <host:port> [--bootstrap-dir <dir>]\n',
    )
    return 2
  }

  try {
    const { createControlFront } = await import('./controlFront.js')
    const logger = {
      info: (message: string) => console.log(`[net-front] ${message}`),
      warn: (message: string) => console.warn(`[net-front] WARN ${message}`),
      error: (message: string) => console.error(`[net-front] ERROR ${message}`),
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

/**
 * `--selfcheck --db <copy>`：校验版本目录 manifest、协议区间，并在给定 DB 副本上试跑迁移。
 * 不监听端口、不发送 ready；成功 exit 0，失败打印原因并 exit 1。
 */
async function runSelfcheck(argv: string[]): Promise<number> {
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
    const protocol = await import('@starhive/protocol')
    const { Store } = await import('./store.js')
    const { ReleasesError } = await import('./releases.js')
    const parsed = protocol.artifactManifestSchema.safeParse(
      JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown,
    )
    if (!parsed.success) {
      throw new ReleasesError('BAD_REQUEST', `invalid release manifest: ${manifestPath}`)
    }
    const { protocol: range, name, version } = parsed.data
    if (protocol.PROTOCOL_VERSION < range.min || protocol.PROTOCOL_VERSION > range.max) {
      throw new ReleasesError(
        'PROTOCOL_UNSUPPORTED',
        `${name}@${version} supports protocol [${range.min}, ${range.max}], this gateway is ${protocol.PROTOCOL_VERSION} (min ${protocol.PROTOCOL_MIN_SUPPORTED})`,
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

  if (argv[0] === 'net-front') {
    process.exitCode = await runNetFrontCommand(argv)
    return
  }
  if (argv[0] === 'trust') {
    process.exitCode = await runTrustCommand(argv)
    return
  }
  if (argv[0] === 'tls') {
    process.exitCode = await runTlsCommand(argv)
    return
  }
  if (argv[0] === '--selfcheck') {
    process.exitCode = await runSelfcheck(argv)
    return
  }

  const cli = parseCli(argv)
  if (cli === undefined) {
    process.stdout.write(USAGE)
    return
  }

  const [{ createGateway }, { consoleLogger }, { notifyReady }] = await Promise.all([
    import('./index.js'),
    import('./types.js'),
    import('@starhive/launcher/txn'),
  ])
  const logger = consoleLogger()
  const options: CreateGatewayOptions = {
    root: cli.root,
    hosts: cli.hosts,
    port: cli.port,
    logger,
    autoSyncProviderModels: true,
    autoStartReleaseSync: true,
  }
  if (cli.webDir !== undefined) options.webDir = cli.webDir
  if (cli.publicUrl !== undefined) options.publicUrl = cli.publicUrl

  const gateway = await createGateway(options)
  logger.info(`gateway listening on ${gateway.url}`)

  // launcher 约定：监听 + 迁移完成后上报 ready；gen 原样回带。
  const gen = Number(process.env.STARHIVE_LAUNCH_GEN)
  gateway.markReady()
  notifyReady(gen)

  void gateway
    .syncProviderModels()
    .then(res => {
      if (res.changed) {
        const okCount = res.results.filter(item => item.ok).length
        logger.info(`synced provider models on startup: ${okCount} provider(s), rev ${res.rev}`)
      }
      for (const item of res.results) {
        if (!item.ok) {
          logger.warn(`startup provider models sync failed for ${item.providerId}: ${item.error ?? 'unknown error'}`)
        }
      }
    })
    .catch(error => {
      logger.warn(
        `startup provider models sync failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    })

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
