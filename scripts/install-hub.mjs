#!/usr/bin/env node
/**
 * hub 机器一键安装/升级（architecture.md §7.7）。
 *
 *   node scripts/install-hub.mjs --root ~/.local/share/starhive-hub \
 *     --host 10.156.217.13 --port 8443 \
 *     --public-url https://10.156.217.13:8443 [options]
 *
 * 流程：构建并签名全部制品 → 安装 launcher + gateway release + current
 *      → trust add → tls init（已有则跳过）→ 写 starhive-hub.service
 *      → daemon-reload + enable --now → 等健康 → 上传 runtime/launcher/broker 制品
 *      → 打印 Web 地址、管理员令牌文件路径、CA 指纹与下载地址。
 *
 * 幂等：重复运行 = 升级安装；同版本制品已存在时上传接口复用（sha256 相同）。
 * 不打印管理员令牌与私钥内容。
 */
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { homedir, hostname as osHostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const BUILD_RELEASE = join(repoRoot, 'scripts', 'build-release.mjs')
const LAUNCHER_BUNDLE = join(repoRoot, 'packages', 'launcher', 'lib', 'launcher.mjs')
const DEFAULT_CA_DIR = join(homedir(), '.config', 'starhive-hub', 'ca')

const USAGE = `Usage: node scripts/install-hub.mjs [options]

  --root <dir>          hub 数据目录（默认 ~/.local/share/starhive-hub）
  --host <addr>         gateway 监听地址（默认 127.0.0.1）
  --port <port>         gateway 端口（默认 8443）
  --public-url <url>    对外地址（默认 https://<host>:<port>）
  --ca-dir <dir>        私有 CA 目录（默认 ~/.config/starhive-hub/ca）
  --key <file>          release 签名私钥（默认 build-release 的默认路径）
  --dist <dir>          制品输出目录（默认 <root>/dist）
  --dry-run             只打印将执行的步骤与 unit 内容，不做任何写入
  --no-systemd          不写/不启用 systemd unit，也不等待健康与上传制品
  --help, -h
`

function log(message) {
  process.stdout.write(`[install-hub] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[install-hub] ${message}\n`)
}

function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/')) return join(homedir(), path.slice(2))
  return path
}

// ---------------------------------------------------------------------------
// launcher update transaction
// ---------------------------------------------------------------------------

/** launcher 已收尾、可以安全覆盖的事务阶段。 */
const COMPLETED_TXN_PHASES = new Set(['committed', 'rolled_back'])

function txnFilePath(root) {
  return join(root, 'state', 'update-txn.json')
}

function currentLinkPath(root) {
  return join(root, 'current')
}

/** 读取 `<root>/state/update-txn.json`；文件不存在返回 null，无法解析则拒绝继续。 */
export function readInstallTxn(root) {
  const file = txnFilePath(root)
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`cannot parse ${file}: ${error.message}; refusing to switch releases`)
  }
  if (typeof parsed !== 'object' || parsed === null || typeof parsed.phase !== 'string') {
    throw new Error(`unexpected transaction record in ${file}; refusing to switch releases`)
  }
  return parsed
}

/** 进行中的升级不能被 install-hub 覆盖；halted 也要先人工处理。 */
export function assertSwitchSafe(txn) {
  if (txn === null || COMPLETED_TXN_PHASES.has(txn.phase)) return
  const reason = typeof txn.reason === 'string' && txn.reason !== '' ? `, reason: ${txn.reason}` : ''
  throw new Error(
    `an update transaction from the launcher is not finished (phase=${txn.phase}, ` +
      `txnId=${String(txn.txnId)}${reason}); refusing to switch releases. ` +
      'Wait for the update to finish, or resolve the halted transaction, then rerun install-hub.',
  )
}

/** 与 packages/launcher/src/txn.ts 相同的持久化写法：临时文件 → fsync → rename → fsync 目录。 */
function fsyncDirectory(dir) {
  let fd
  try {
    fd = openSync(dir, 'r')
    fsyncSync(fd)
  } catch (error) {
    const code = error?.code
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EBADF' && code !== 'EISDIR') {
      throw error
    }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function atomicWriteTxn(root, txn) {
  const file = txnFilePath(root)
  const dir = dirname(file)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.${basename(file)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  let fd
  try {
    fd = openSync(tmp, 'wx', 0o600)
    writeFileSync(fd, `${JSON.stringify(txn, null, 2)}\n`)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, file)
    fsyncDirectory(dir)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // best effort
      }
    }
    try {
      unlinkSync(tmp)
    } catch {
      // best effort
    }
    throw error
  }
}

function readLinkIfPresent(link) {
  try {
    return readlinkSync(link)
  } catch (error) {
    const code = error?.code
    if (code === 'ENOENT' || code === 'EINVAL') return null
    throw error
  }
}

/**
 * 把 `<root>/current` 切到 `releases/<version>`。
 *
 * launcher 启动时会把 committed 事务的 `current` 校正回 `txn.to`、把 rolled_back
 * 校正回 `txn.from`。所以当上一次事务仍是可覆盖的终态时，必须先写一条指向新版本
 * 的 committed 事务，再改软链；顺序反过来会被 launcher 按旧事务切回旧版本。
 * 没有事务文件时（首次安装）只改软链，不凭空制造事务。
 */
export function switchCurrentToRelease(root, version) {
  const txn = readInstallTxn(root)
  assertSwitchSafe(txn)
  const releaseRef = `releases/${version}`
  const releaseDir = join(root, releaseRef)
  if (!existsSync(releaseDir)) {
    throw new Error(`release directory does not exist: ${releaseDir}`)
  }
  const from = readLinkIfPresent(currentLinkPath(root))
  if (txn !== null) {
    const previousMeta =
      typeof txn.meta === 'object' && txn.meta !== null && !Array.isArray(txn.meta)
        ? txn.meta
        : {}
    atomicWriteTxn(root, {
      txnId: `install-hub-${version}-${Date.now()}-${randomBytes(4).toString('hex')}`,
      from,
      to: releaseRef,
      phase: 'committed',
      gen: typeof txn.gen === 'number' && Number.isFinite(txn.gen) && txn.gen >= 0 ? txn.gen : 0,
      startedAt: new Date().toISOString(),
      // 保留旧 updateId，新 gateway 启动时仍能把上一次升级记录对账成终态。
      meta: { ...previousMeta, source: 'install-hub', version },
    })
  }
  const link = currentLinkPath(root)
  const tmp = join(root, `.current-${process.pid}-${randomBytes(4).toString('hex')}`)
  try {
    unlinkSync(tmp)
  } catch {
    // 不存在
  }
  symlinkSync(releaseRef, tmp)
  renameSync(tmp, link)
  fsyncDirectory(root)
  return releaseDir
}

function parseArgs(argv) {
  const options = {
    root: join(homedir(), '.local', 'share', 'starhive-hub'),
    host: '127.0.0.1',
    /** --host 可重复：gateway 同时监听多个地址（如 ZT 与 tailnet）；host 为第一个。 */
    hosts: [],
    port: 8443,
    publicUrl: undefined,
    caDir: DEFAULT_CA_DIR,
    key: undefined,
    dist: undefined,
    dryRun: false,
    noSystemd: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return undefined
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals)
    let value = equals === -1 ? undefined : arg.slice(equals + 1)
    switch (name) {
      case '--dry-run':
        options.dryRun = true
        continue
      case '--no-systemd':
        options.noSystemd = true
        continue
      case '--root':
      case '--host':
      case '--port':
      case '--public-url':
      case '--ca-dir':
      case '--key':
      case '--dist':
        if (value === undefined) {
          index += 1
          value = argv[index]
          if (value === undefined) throw new Error(`missing value for ${name}`)
        }
        break
      default:
        throw new Error(`unknown option: ${name}`)
    }
    switch (name) {
      case '--root':
        options.root = resolve(expandHome(value))
        break
      case '--host':
        options.hosts.push(value)
        break
      case '--port': {
        const port = Number(value)
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`invalid port: ${value}`)
        }
        options.port = port
        break
      }
      case '--public-url':
        options.publicUrl = value.replace(/\/+$/, '')
        break
      case '--ca-dir':
        options.caDir = resolve(expandHome(value))
        break
      case '--key':
        options.key = resolve(expandHome(value))
        break
      case '--dist':
        options.dist = resolve(expandHome(value))
        break
    }
  }
  if (options.hosts.length === 0) options.hosts.push(options.host)
  options.host = options.hosts[0]
  if (options.publicUrl === undefined) options.publicUrl = `https://${options.host}:${options.port}`
  if (options.dist === undefined) options.dist = join(options.root, 'dist')
  return options
}

function validateOptions(options) {
  let parsed
  try {
    parsed = new URL(options.publicUrl)
  } catch {
    throw new Error(`invalid --public-url: ${options.publicUrl}`)
  }
  if (parsed.protocol !== 'https:') throw new Error('--public-url must be https')
  if (parsed.username !== '' || parsed.password !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('--public-url must be an https origin without credentials/query/fragment')
  }
  if (parsed.pathname !== '/' && parsed.pathname !== '') {
    throw new Error('--public-url must not contain a path')
  }
  if (options.root === '/' || options.root === resolve(homedir())) {
    throw new Error(`refusing to use unsafe root: ${options.root}`)
  }
  const repoRootReal = resolve(repoRoot)
  if (options.root === repoRootReal) throw new Error('--root must not be the repository root')
}

function tlsStatePaths(root) {
  return {
    dir: join(root, 'state', 'tls'),
    key: join(root, 'state', 'tls', 'server.key'),
    cert: join(root, 'state', 'tls', 'server.crt'),
    ca: join(root, 'state', 'tls', 'ca.crt'),
  }
}

function caFingerprint(caPem) {
  return createHash('sha256').update(new X509Certificate(caPem).raw).digest('hex')
}

function serverPin(certPem) {
  const cert = new X509Certificate(certPem)
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
  return `sha256//${createHash('sha256').update(spki).digest('base64')}`
}

function hostArgs(options) {
  return options.hosts.map(host => `--host ${host}`).join(' ')
}

function unitContent(options) {
  return `[Unit]
Description=starhive hub (gateway)
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
Environment="STARHIVE_HUB_CA_DIR=${options.caDir}"
ExecStart="${process.execPath}" "${join(options.root, 'launcher.mjs')}" --root "${options.root}" -- ${hostArgs(options)} --port ${options.port} --public-url ${options.publicUrl}
Restart=always
RestartSec=5
RestartPreventExitStatus=78
KillMode=mixed
TimeoutStopSec=30
UMask=0077
NoNewPrivileges=true

[Install]
WantedBy=default.target
`
}

function unitDir() {
  return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'systemd', 'user')
}

function artifactSets(distDir) {
  let entries
  try {
    entries = readdirSync(distDir)
  } catch {
    return []
  }
  return entries
    .filter((name) => name.endsWith('.manifest.json'))
    .map((name) => {
      const manifestPath = join(distDir, name)
      const base = name.slice(0, -'.manifest.json'.length)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const tgzPath = join(distDir, `${base}.tgz`)
      const signaturePath = join(distDir, `${base}.manifest.sig`)
      if (!existsSync(tgzPath) || !existsSync(signaturePath)) return undefined
      const kind = manifest.name.startsWith('@') ? manifest.name.split('/')[1] : manifest.name
      return {
        kind,
        version: manifest.version,
        // 平台以 manifest 为准（文件名也含平台）；旧制品没有该字段时按 linux-x64 处理。
        platform: typeof manifest.platform === 'string' ? manifest.platform : 'linux-x64',
        manifest,
        manifestPath,
        tgzPath,
        signaturePath,
        mtime: statSync(tgzPath).mtimeMs,
      }
    })
    .filter((item) => item !== undefined)
}

function latestArtifact(distDir, kind, platform) {
  const candidates = artifactSets(distDir)
    .filter(
      (item) =>
        item.kind === kind && (platform === undefined || item.platform === platform),
    )
    .sort((left, right) => right.mtime - left.mtime)
  return candidates[0]
}

/** 每类制品每个平台各取最新一套；launcher 只有 any。 */
function latestArtifactsByPlatform(distDir, kind) {
  const latest = new Map()
  for (const item of artifactSets(distDir)) {
    if (item.kind !== kind) continue
    const current = latest.get(item.platform)
    if (current === undefined || item.mtime > current.mtime) latest.set(item.platform, item)
  }
  return [...latest.values()].sort((left, right) => left.platform.localeCompare(right.platform))
}

function buildArtifacts(options) {
  mkdirSync(options.dist, { recursive: true })
  const args = [
    BUILD_RELEASE,
    '--out',
    options.dist,
    '--only',
    'gateway',
    '--only',
    'broker',
    '--only',
    'runtime',
    '--only',
    'launcher',
  ]
  if (options.key !== undefined) args.push('--key', options.key)
  log(`building signed artifacts -> ${options.dist}`)
  execFileSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' })
}

function installLauncher(root) {
  if (!existsSync(LAUNCHER_BUNDLE)) {
    execFileSync('pnpm', ['--filter', '@starhive/launcher', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    })
  }
  mkdirSync(root, { recursive: true, mode: 0o700 })
  copyFileSync(LAUNCHER_BUNDLE, join(root, 'launcher.mjs'))
}

function installGatewayRelease(root, artifact) {
  const releaseDir = join(root, 'releases', artifact.version)
  mkdirSync(join(root, 'releases'), { recursive: true, mode: 0o700 })
  if (!existsSync(releaseDir)) {
    mkdirSync(releaseDir, { recursive: true, mode: 0o700 })
    execFileSync('tar', ['-xzf', artifact.tgzPath, '-C', releaseDir], { stdio: 'inherit' })
  }
  copyFileSync(artifact.manifestPath, join(releaseDir, 'manifest.json'))
  switchCurrentToRelease(root, artifact.version)
  return releaseDir
}

function trustReleaseKey(releaseDir, root, distDir) {
  const publicKey = join(distDir, 'release-signing.pub.pem')
  if (!existsSync(publicKey)) throw new Error(`missing release public key: ${publicKey}`)
  execFileSync(
    process.execPath,
    [join(releaseDir, 'main.mjs'), 'trust', 'add', publicKey, '--root', root],
    { cwd: root, stdio: 'pipe' },
  )
}

function initTlsIfNeeded(releaseDir, options) {
  const paths = tlsStatePaths(options.root)
  if (existsSync(paths.key) && existsSync(paths.cert)) {
    log(`TLS already initialized at ${paths.dir} (skip)`)
    return false
  }
  const sans = new Set([...options.hosts, osHostname()])
  try {
    sans.add(new URL(options.publicUrl).hostname)
  } catch {
    // validateOptions 已保证 URL 有效。
  }
  log(`initializing private CA in ${options.caDir}`)
  const args = [join(releaseDir, 'main.mjs'), 'tls', 'init', '--hub-root', options.root, '--ca-dir', options.caDir]
  for (const san of sans) {
    if (san.startsWith('127.') || san === '::1' || san === 'localhost') continue
    args.push('--san', san)
  }
  execFileSync(process.execPath, args, { cwd: options.root, stdio: 'inherit' })
  return true
}

function writeUnit(options) {
  const dir = unitDir()
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'starhive-hub.service')
  writeFileSync(file, unitContent(options), { mode: 0o644 })
  log(`wrote ${file}`)
  execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' })
  execFileSync('systemctl', ['--user', 'enable', 'starhive-hub.service'], { stdio: 'inherit' })
  // 必须 restart：enable --now 不会重启已在运行的旧 gateway，后续上传会落到旧进程（旧进程不懂平台隔离）。
  execFileSync('systemctl', ['--user', 'restart', 'starhive-hub.service'], { stdio: 'inherit' })
}

function httpsRequestJson(url, { method = 'GET', headers = {}, body, caPem, timeoutMs = 5000 } = {}) {
  return new Promise((resolveRequest, rejectRequest) => {
    const request = httpsRequest(
      url,
      {
        method,
        headers,
        ca: caPem,
        timeout: timeoutMs,
      },
      (response) => {
        const chunks = []
        response.on('data', (chunk) => chunks.push(chunk))
        response.on('end', () => {
          resolveRequest({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    request.on('timeout', () => request.destroy(new Error(`request timed out: ${url}`)))
    request.on('error', rejectRequest)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

async function waitHealthy(options) {
  const caPem = readFileSync(tlsStatePaths(options.root).ca, 'utf8')
  const deadline = Date.now() + 30_000
  for (;;) {
    try {
      const response = await httpsRequestJson(`${options.publicUrl}/`, { caPem })
      if (response.status === 200) return
    } catch {
      // 还没起来
    }
    if (Date.now() > deadline) throw new Error(`gateway did not become healthy at ${options.publicUrl}`)
    await new Promise((resolveWait) => setTimeout(resolveWait, 250))
  }
}

async function uploadArtifacts(options, expectedGatewayVersion) {
  const caPem = readFileSync(tlsStatePaths(options.root).ca, 'utf8')
  const tokenFile = join(options.root, 'state', 'admin-token')
  const adminToken = process.env.STARHIVE_ADMIN_TOKEN ?? readFileSync(tokenFile, 'utf8').trim()
  const login = await httpsRequestJson(`${options.publicUrl}/api/login`, {
    method: 'POST',
    caPem,
    headers: { 'content-type': 'application/json', origin: options.publicUrl },
    body: JSON.stringify({ token: adminToken }),
  })
  if (login.status !== 200) throw new Error(`admin login failed: HTTP ${login.status}`)
  const setCookie = login.headers['set-cookie']
  const cookies = Array.isArray(setCookie) ? setCookie : setCookie === undefined ? [] : [setCookie]
  const session = cookies.find((value) => value.startsWith('starhive_session='))
  if (session === undefined) throw new Error('admin login did not set starhive_session')
  const cookie = session.split(';')[0]

  // 只向刚装好的 gateway 上传：版本不符说明仍是旧进程，拒绝上传以免制品落进不懂平台隔离的旧版存储。
  const info = await httpsRequestJson(`${options.publicUrl}/api/gateway`, { caPem, headers: { cookie } })
  const running = info.status === 200 ? JSON.parse(info.body.toString('utf8')).version : undefined
  if (running !== expectedGatewayVersion) {
    throw new Error(
      `running gateway is ${running ?? 'unknown'}, expected ${expectedGatewayVersion}; refusing to upload artifacts`,
    )
  }

  // 按平台逐组上传：broker/runtime 每个平台一套，launcher 一份 any（兼容旧 linux-x64 launcher）。
  const artifacts = []
  for (const kind of ['broker', 'runtime']) {
    const selected = latestArtifactsByPlatform(options.dist, kind)
    if (selected.length === 0) {
      warn(`no ${kind} artifact in ${options.dist}; skipping upload`)
      continue
    }
    artifacts.push(...selected)
  }
  const launcher =
    latestArtifact(options.dist, 'launcher', 'any') ??
    latestArtifact(options.dist, 'launcher', 'linux-x64')
  if (launcher === undefined) warn(`no launcher artifact in ${options.dist}; skipping upload`)
  else artifacts.push(launcher)

  for (const artifact of artifacts) {
    const payload = {
      tgzBase64: readFileSync(artifact.tgzPath).toString('base64'),
      manifestBase64: readFileSync(artifact.manifestPath).toString('base64'),
      signature: readFileSync(artifact.signaturePath, 'utf8').trim(),
    }
    const response = await httpsRequestJson(`${options.publicUrl}/api/artifacts`, {
      method: 'POST',
      caPem,
      headers: {
        'content-type': 'application/json',
        origin: options.publicUrl,
        cookie,
      },
      body: JSON.stringify(payload),
      timeoutMs: 120_000,
    })
    if (response.status !== 200) {
      throw new Error(
        `upload ${artifact.kind}@${artifact.version} (${artifact.platform}) failed: HTTP ${response.status} ${response.body.toString('utf8')}`,
      )
    }
    log(`uploaded ${artifact.kind}@${artifact.version} (${artifact.platform})`)
  }
}

function printDryRun(options) {
  const steps = [
    `check ${join(options.root, 'state', 'update-txn.json')} (refuse if the launcher left an unfinished transaction)`,
    `build signed artifacts -> ${options.dist} (gateway, broker, runtime, launcher)`,
    `install launcher -> ${join(options.root, 'launcher.mjs')}`,
    `install gateway release -> ${join(options.root, 'releases', '<version>')}`,
    `write ${join(options.root, 'state', 'update-txn.json')} as committed (from <current>, to releases/<version>) so the launcher keeps the new release, then relink ${join(options.root, 'current')}`,
    `trust add <dist>/release-signing.pub.pem --root ${options.root}`,
    `tls init --hub-root ${options.root} --ca-dir ${options.caDir} ${options.hosts.map(host => `--san ${host}`).join(' ')} (skip if state/tls exists)`,
  ]
  if (options.noSystemd) {
    steps.push('skip systemd unit (--no-systemd)')
  } else {
    steps.push(`write ${join(unitDir(), 'starhive-hub.service')}`)
    steps.push('systemctl --user daemon-reload && systemctl --user enable starhive-hub.service && systemctl --user restart starhive-hub.service')
    steps.push(`wait healthy at ${options.publicUrl}`)
    steps.push('upload runtime/launcher/broker artifacts (all platforms) to /api/artifacts')
  }
  process.stdout.write(`will execute:\n${steps.map((step) => `  - ${step}`).join('\n')}\n`)
  process.stdout.write(`\n${unitContent(options)}`)
}

async function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    process.stderr.write(`${(error instanceof Error ? error.message : String(error))}\n\n${USAGE}`)
    process.exitCode = 2
    return
  }
  if (options === undefined) {
    process.stdout.write(USAGE)
    return
  }
  try {
    validateOptions(options)
  } catch (error) {
    process.stderr.write(`${(error instanceof Error ? error.message : String(error))}\n`)
    process.exitCode = 2
    return
  }

  if (options.dryRun) {
    printDryRun(options)
    return
  }

  mkdirSync(options.root, { recursive: true, mode: 0o700 })
  mkdirSync(join(options.root, 'state'), { recursive: true, mode: 0o700 })
  // 构建和解压之前先拒绝进行中的升级，避免白跑一趟或留下半成品目录。
  assertSwitchSafe(readInstallTxn(options.root))

  buildArtifacts(options)
  const gatewayArtifact = latestArtifact(options.dist, 'gateway', 'linux-x64')
  if (gatewayArtifact === undefined) throw new Error(`no gateway artifact in ${options.dist}`)

  installLauncher(options.root)
  const releaseDir = installGatewayRelease(options.root, gatewayArtifact)
  log(`installed gateway ${gatewayArtifact.version}`)
  trustReleaseKey(releaseDir, options.root, options.dist)
  initTlsIfNeeded(releaseDir, options)

  const paths = tlsStatePaths(options.root)
  const caPem = readFileSync(paths.ca, 'utf8')
  const fingerprint = caFingerprint(caPem)
  const pin = serverPin(readFileSync(paths.cert, 'utf8'))

  if (options.noSystemd) {
    log('skipped systemd unit (--no-systemd)')
    process.stdout.write(
      [
        '',
        '未启用 systemd。手动启动：',
        `  "${process.execPath}" "${join(options.root, 'launcher.mjs')}" --root "${options.root}" -- ${hostArgs(options)} --port ${options.port} --public-url ${options.publicUrl}`,
        '（gateway 运行后重跑本脚本可上传制品；或去掉 --no-systemd。）',
        '',
      ].join('\n'),
    )
    return
  }

  writeUnit(options)
  await waitHealthy(options)
  await uploadArtifacts(options, gatewayArtifact.version)

  process.stdout.write(
    [
      '',
      'starhive hub 安装完成',
      `  Web: ${options.publicUrl}/`,
      `  管理员令牌文件: ${join(options.root, 'state', 'admin-token')}（内容不打印）`,
      `  CA 指纹: ${fingerprint}`,
      `  服务器公钥钉扎: ${pin}`,
      `  CA 下载: ${options.publicUrl}/ca.crt`,
      '',
    ].join('\n'),
  )
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`install-hub failed: ${(error instanceof Error ? error.message : String(error))}\n`)
    process.exitCode = 1
  })
}
