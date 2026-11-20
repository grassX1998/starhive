#!/usr/bin/env node
/**
 * 本机一键拉起 starhive 开发环境（architecture.md §3、§5 手动验证）。
 *
 *   node scripts/dev-local.mjs [options]
 *
 * 流程：build-release → 安装 gateway（launcher + releases + current + trust）
 *      → launcher 拉起 gateway → 健康检查/登录/签发 join token
 *      → 安装 broker（同上）+ enroll → launcher 拉起 broker → 等设备 online
 *      → 上传 broker 制品到 gateway 制品仓库。
 *
 * 前台运行；SIGINT/SIGTERM 按记录的 PID 停止两个 launcher（launcher 转发给子进程），
 * 不杀 tmux session。重复运行时复用 root 下的 state，不重复 enroll。
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_ROOT = '.tmp/dev'
const DEFAULT_PORT = 18080
const DEFAULT_HOST = '127.0.0.1'
// 与生产设备侧 tmux（starhive-tmux.service 的 -L starhive2）区分，同机开发不共享会话。
const DEFAULT_TMUX_SOCKET = 'starhive2-dev'
const DEFAULT_DRAIN_MS = 60000
const DEFAULT_KEY = join(homedir(), '.config', 'starhive-hub', 'release-signing.key')
const LAUNCHER_BUNDLE = join(repoRoot, 'packages/launcher/lib/launcher.mjs')
const RELEASE_LIB = join(repoRoot, 'packages/release/lib/index.js')
const BUILD_RELEASE = join(repoRoot, 'scripts/build-release.mjs')
const STATE_FILE = 'dev-local.json'

const USAGE = `Usage: node scripts/dev-local.mjs [options]

  --root <dir>         开发根目录（默认 ${DEFAULT_ROOT}；内含 hub/、broker/、dist/、logs/）
  --port <port>        gateway 端口（默认 ${DEFAULT_PORT}）
  --host <addr>        监听地址（默认 ${DEFAULT_HOST}；当前仅支持 127.0.0.1）
  --tmux-socket <name> tmux socket 名（默认 ${DEFAULT_TMUX_SOCKET}）
  --key <file>         release 签名私钥（默认 build-release 的默认路径）
  --rebuild            强制重新构建制品
  --reset              先删除 --root 下的全部内容（删除前打印路径）
  --smoke              设备 online 后执行一次 exec（echo ok）并退出
  --help, -h
`

function log(message) {
  process.stdout.write(`[dev-local] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[dev-local] ${message}\n`)
}

function parseArgs(argv) {
  const options = {
    root: DEFAULT_ROOT,
    port: DEFAULT_PORT,
    host: DEFAULT_HOST,
    tmuxSocket: DEFAULT_TMUX_SOCKET,
    key: undefined,
    rebuild: false,
    reset: false,
    smoke: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') return undefined
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg : arg.slice(0, equals)
    let value = equals === -1 ? undefined : arg.slice(equals + 1)
    switch (name) {
      case '--rebuild':
        options.rebuild = true
        continue
      case '--reset':
        options.reset = true
        continue
      case '--smoke':
        options.smoke = true
        continue
      case '--root':
      case '--port':
      case '--host':
      case '--tmux-socket':
      case '--key':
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
        options.root = value
        break
      case '--port': {
        const port = Number(value)
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          throw new Error(`invalid port: ${value}`)
        }
        options.port = port
        break
      }
      case '--host':
        options.host = value
        break
      case '--tmux-socket':
        options.tmuxSocket = value
        break
      case '--key':
        options.key = value
        break
    }
  }
  return options
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

function assertSafeResetRoot(root) {
  const resolved = resolve(root)
  if (resolved === '/' || resolved === resolve(homedir()) || resolved === repoRoot) {
    throw new Error(`refusing to reset unsafe root: ${resolved}`)
  }
  return resolved
}

/** --reset：只删除 --root 下的内容，删前打印每个待删路径。 */
function resetRoot(root) {
  if (!existsSync(root)) return
  const entries = readdirSync(root)
  if (entries.length === 0) return
  const paths = entries.map(entry => join(root, entry))
  process.stdout.write(`[dev-local] --reset will delete:\n${paths.map(p => `  ${p}`).join('\n')}\n`)
  for (const path of paths) rmSync(path, { recursive: true, force: true })
}

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
}

function gitBuffer(args) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: null,
    maxBuffer: 256 * 1024 * 1024,
  })
}

/**
 * 与 build-release.mjs 的 dirtyFingerprint 保持完全一致。
 * 脏工作区版本号追加源码内容指纹（sha256(diff + 未跟踪文件路径/内容) 前 8 位）。
 */
function dirtyFingerprint() {
  const hash = createHash('sha256')
  const diff = gitBuffer(['diff', 'HEAD', '--binary'])
  hash.update('diff\0')
  hash.update(String(diff.byteLength))
  hash.update('\0')
  hash.update(diff)
  hash.update('\0')

  const untracked = gitBuffer(['ls-files', '--others', '--exclude-standard', '-z'])
    .toString('utf8')
    .split('\0')
    .filter(Boolean)
    .sort()
  for (const relative of untracked) {
    const absolute = resolve(repoRoot, relative)
    let info
    try {
      info = lstatSync(absolute)
    } catch {
      hash.update(`missing\0${relative}\0`)
      continue
    }
    if (info.isSymbolicLink()) {
      hash.update(`link\0${relative}\0`)
      hash.update(readlinkSync(absolute))
      hash.update('\0')
      continue
    }
    if (info.isFile()) {
      const data = readFileSync(absolute)
      hash.update(`file\0${relative}\0${data.byteLength}\0`)
      hash.update(data)
      hash.update('\0')
      continue
    }
    hash.update(`other\0${relative}\0${info.mode}\0`)
  }
  return hash.digest('hex').slice(0, 8)
}

function dirtySuffix() {
  let status
  try {
    status = git(['status', '--porcelain'])
  } catch {
    return ''
  }
  return status === '' ? '' : `.dirty.${dirtyFingerprint()}`
}

/** 与 scripts/build-release.mjs 的 makeVersion 保持一致（无 --version-suffix）。 */
function expectedVersion(kind) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'packages', kind, 'package.json'), 'utf8'))
  return `${pkg.version}-${git(['rev-parse', '--short=8', 'HEAD'])}${dirtySuffix()}`
}

function newestSourceMtime(dir) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = join(dir, entry.name)
    if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(absolute))
    else if (entry.isFile() && entry.name.endsWith('.ts')) {
      newest = Math.max(newest, statSync(absolute).mtimeMs)
    }
  }
  return newest
}

function buildPackage(filter) {
  log(`building ${filter}`)
  execFileSync('pnpm', ['--filter', filter, 'build'], { cwd: repoRoot, stdio: 'inherit' })
}

function ensureBuildArtifacts() {
  if (!existsSync(RELEASE_LIB)) buildPackage('@starhive/release')
  if (
    !existsSync(LAUNCHER_BUNDLE) ||
    newestSourceMtime(join(repoRoot, 'packages/launcher/src')) > statSync(LAUNCHER_BUNDLE).mtimeMs
  ) {
    buildPackage('@starhive/launcher')
  }
}

function artifactPaths(distDir, kind, version, platform = 'linux-x64') {
  const base = join(distDir, `starhive-${kind}-${version}-${platform}`)
  return {
    tgz: `${base}.tgz`,
    manifest: `${base}.manifest.json`,
    signature: `${base}.manifest.sig`,
  }
}

function artifactExists(distDir, kind, version) {
  const paths = artifactPaths(distDir, kind, version)
  return existsSync(paths.tgz) && existsSync(paths.manifest) && existsSync(paths.signature)
}

function buildReleases(distDir, options) {
  const expected = { gateway: expectedVersion('gateway'), broker: expectedVersion('broker') }
  if (
    !options.rebuild &&
    artifactExists(distDir, 'gateway', expected.gateway) &&
    artifactExists(distDir, 'broker', expected.broker)
  ) {
    log(`reusing artifacts in ${distDir} (version ${expected.gateway})`)
    return expected
  }

  if (options.rebuild) rmSync(distDir, { recursive: true, force: true })
  mkdirSync(distDir, { recursive: true })
  const args = [
    BUILD_RELEASE,
    '--out',
    distDir,
    // 开发环境只构建业务制品；runtime/launcher 是设备安装制品，由 install-hub 构建。
    '--only',
    'gateway',
    '--only',
    'broker',
    // 开发环境只在本机构建 linux-x64，避免顺手下载 darwin runtime。
    '--platform',
    'linux-x64',
  ]
  if (options.key !== undefined) args.push('--key', resolve(options.key))
  log(`building release artifacts -> ${distDir}`)
  execFileSync(process.execPath, args, { cwd: repoRoot, stdio: 'inherit' })
  return expected
}

function readManifest(distDir, kind, version) {
  return JSON.parse(readFileSync(artifactPaths(distDir, kind, version).manifest, 'utf8'))
}

function linkCurrent(root, version) {
  const current = join(root, 'current')
  const target = `releases/${version}`
  try {
    if (readlinkSync(current) === target) return
  } catch {
    // 不存在或不是符号链接：重建。
  }
  rmSync(current, { force: true, recursive: true })
  symlinkSync(target, current)
}

async function installRelease(root, kind, version, distDir, options) {
  mkdirSync(join(root, 'releases'), { recursive: true })
  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
  copyFileSync(LAUNCHER_BUNDLE, join(root, 'launcher.mjs'))

  const releaseDir = join(root, 'releases', version)
  if (options.rebuild) rmSync(releaseDir, { recursive: true, force: true })
  const paths = artifactPaths(distDir, kind, version)
  if (!existsSync(releaseDir)) {
    const releaseApi = await import(pathToFileURL(RELEASE_LIB).href)
    await releaseApi.extractTarGzStrict({ archive: paths.tgz, destDir: releaseDir })
  }
  writeFileSync(join(releaseDir, 'manifest.json'), readFileSync(paths.manifest), { mode: 0o600 })
  linkCurrent(root, version)

  // 公钥安装走产品 CLI（直接执行版本目录里的 main.mjs，避免 current 符号链接的入口判断差异）。
  execFileSync(
    process.execPath,
    [
      join(releaseDir, 'main.mjs'),
      'trust',
      'add',
      join(distDir, 'release-signing.pub.pem'),
      '--root',
      root,
    ],
    { cwd: root, stdio: 'pipe' },
  )
  return releaseDir
}

function readStateFile(root) {
  try {
    return JSON.parse(readFileSync(join(root, STATE_FILE), 'utf8'))
  } catch {
    return undefined
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

function cmdlineOf(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
  } catch {
    return []
  }
}

function belongsToRoot(pid, root, entryName) {
  const parts = cmdlineOf(pid)
  if (parts.length === 0) return false
  return parts.some(part => {
    const absolute = resolve(part)
    return absolute.endsWith(entryName) && absolute.startsWith(`${root}${process.platform === 'win32' ? '\\' : '/'}`)
  })
}

async function waitPidGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }
  return !pidAlive(pid)
}

async function stopPid(pid, root, entryName) {
  if (!pidAlive(pid)) return
  if (!belongsToRoot(pid, root, entryName)) {
    warn(`skip stopping pid ${pid}: cmdline does not belong to ${root}`)
    return
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return
  }
  if (await waitPidGone(pid, 8000)) return
  warn(`pid ${pid} did not exit after SIGTERM; sending SIGKILL`)
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
  await waitPidGone(pid, 3000)
}

async function stopRecordedPids(root) {
  const state = readStateFile(root)
  if (state !== undefined) {
    // 先停 broker，再停 gateway。
    if (typeof state.brokerLauncherPid === 'number') {
      await stopPid(state.brokerLauncherPid, join(root, 'broker'), 'launcher.mjs')
    }
    if (typeof state.gatewayLauncherPid === 'number') {
      await stopPid(state.gatewayLauncherPid, join(root, 'hub'), 'launcher.mjs')
    }
  }
  // launcher 被 SIGKILL 时可能留下孤儿 main.mjs：只按记录到的 PID 与 cmdline 清理。
  for (const name of ['broker', 'hub']) {
    const childFile = join(root, name, 'state', 'launcher-child.json')
    let childPid
    try {
      childPid = JSON.parse(readFileSync(childFile, 'utf8')).pid
    } catch {
      childPid = undefined
    }
    if (typeof childPid !== 'number' || !pidAlive(childPid)) continue
    if (!belongsToRoot(childPid, join(root, name), 'main.mjs')) continue
    try {
      process.kill(-childPid, 'SIGTERM')
    } catch {
      try {
        process.kill(childPid, 'SIGTERM')
      } catch {
        // already gone
      }
    }
    if (await waitPidGone(childPid, 5000)) continue
    try {
      process.kill(-childPid, 'SIGKILL')
    } catch {
      try {
        process.kill(childPid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
    await waitPidGone(childPid, 2000)
  }
  try {
    unlinkSync(join(root, STATE_FILE))
  } catch {
    // no state file
  }
}

function startLauncher(root, name, env, childArgs) {
  const logDir = join(root, 'logs')
  mkdirSync(logDir, { recursive: true })
  const logFile = join(logDir, `${name}.log`)
  const fd = openSync(logFile, 'a')
  let proc
  try {
    proc = spawn(
      process.execPath,
      [
        join(root, 'launcher.mjs'),
        '--root',
        root,
        '--confirm-ms',
        '3000',
        '--term-grace-ms',
        '1000',
        '--backoff-ms',
        '200',
        '--backoff-max-ms',
        '2000',
        '--hook-timeout-ms',
        '10000',
        ...(childArgs.length > 0 ? ['--', ...childArgs] : []),
      ],
      {
        cwd: root,
        detached: true,
        env: { ...process.env, STARHIVE_ROOT: root, ...env },
        stdio: ['ignore', fd, fd],
      },
    )
  } finally {
    closeSync(fd)
  }
  return { pid: proc.pid, logFile }
}

async function waitFor(probe, timeoutMs, label, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${label}`)
    await new Promise(resolveWait => setTimeout(resolveWait, intervalMs))
  }
}

async function httpRequest(baseUrl, path, options = {}) {
  const headers = { origin: baseUrl, ...(options.headers ?? {}) }
  if (options.cookie !== undefined) headers.cookie = options.cookie
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  return fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(options.timeoutMs ?? 5000),
  })
}

async function waitHttp(baseUrl, timeoutMs = 20000) {
  await waitFor(
    async () => {
      try {
        const response = await httpRequest(baseUrl, '/')
        return response.status === 200 ? true : undefined
      } catch {
        return undefined
      }
    },
    timeoutMs,
    `gateway ${baseUrl} reachable`,
  )
}

function sessionCookie(response) {
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  const session = cookies.find(value => value.startsWith('starhive_session='))
  if (session === undefined) throw new Error('login response did not set starhive_session')
  return session.split(';')[0]
}

async function loginAdmin(baseUrl, hubRoot) {
  const token = readFileSync(join(hubRoot, 'state', 'admin-token'), 'utf8').trim()
  const response = await httpRequest(baseUrl, '/api/login', {
    method: 'POST',
    body: { token },
  })
  if (response.status !== 200) {
    throw new Error(`admin login failed: HTTP ${response.status}`)
  }
  return sessionCookie(response)
}

async function createJoinToken(baseUrl, cookie) {
  const response = await httpRequest(baseUrl, '/api/join-tokens', {
    method: 'POST',
    cookie,
    body: {},
  })
  if (response.status !== 200) throw new Error(`join token failed: HTTP ${response.status}`)
  return response.json()
}

function readCredentials(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, 'state', 'credentials.json'), 'utf8'))
    if (typeof parsed.deviceId === 'string' && typeof parsed.deviceSecret === 'string') return parsed
    return undefined
  } catch {
    return undefined
  }
}

async function listDevices(baseUrl, cookie) {
  const response = await httpRequest(baseUrl, '/api/devices', { cookie })
  if (response.status !== 200) throw new Error(`device list failed: HTTP ${response.status}`)
  return (await response.json()).devices
}

async function enrollBroker(baseUrl, cookie, brokerRoot, brokerReleaseDir) {
  const { token } = await createJoinToken(baseUrl, cookie)
  try {
    execFileSync(
      process.execPath,
      [
        join(brokerReleaseDir, 'main.mjs'),
        'enroll',
        '--gateway',
        baseUrl,
        '--token',
        token,
        '--root',
        brokerRoot,
      ],
      { cwd: brokerRoot, stdio: 'pipe', encoding: 'utf8' },
    )
  } catch (error) {
    const stderr = typeof error.stderr === 'string' ? error.stderr.trim() : ''
    // 不回显 token / deviceSecret。
    throw new Error(`broker enroll failed${stderr === '' ? '' : `: ${stderr}`}`)
  }
  const credentials = readCredentials(brokerRoot)
  if (credentials === undefined) throw new Error('broker enroll did not write credentials.json')
  return credentials
}

async function uploadBrokerArtifact(baseUrl, cookie, hubRoot, distDir, version, options) {
  const paths = artifactPaths(distDir, 'broker', version)
  // gateway 的制品目录名：manifest.name 去掉 @ 并把 / 换成 -（@starhive/broker -> starhive-broker）。
  const artifactDir = join(hubRoot, 'state', 'artifacts', `starhive-broker-${version}`)
  if (options.rebuild) rmSync(artifactDir, { recursive: true, force: true })
  const [tgz, manifest, signature] = await Promise.all([
    readFile(paths.tgz),
    readFile(paths.manifest),
    readFile(paths.signature, 'utf8'),
  ])
  const response = await httpRequest(baseUrl, '/api/artifacts', {
    method: 'POST',
    cookie,
    body: {
      tgzBase64: tgz.toString('base64'),
      manifestBase64: manifest.toString('base64'),
      signature: signature.trim(),
    },
    timeoutMs: 60000,
  })
  if (response.status !== 200) {
    const text = await response.text()
    if (response.status === 409) {
      let detail = text
      try {
        const parsed = JSON.parse(text)
        detail = parsed?.error?.message ?? text
      } catch {
        // 保留原始响应文本。
      }
      throw new Error(
        `无法上传 broker@${version}：gateway 制品仓库中已有同版本但 sha256 不同的制品。\n` +
          `这通常来自旧构建、手工改过的制品，或工作区指纹算法变更前的版本。\n` +
          `可重新运行并加 --rebuild（会先删除同版本旧制品），或加 --reset 清空 ${join(hubRoot, 'state', 'artifacts')}。\n` +
          `gateway 返回：${detail}`,
      )
    }
    throw new Error(`artifact upload failed: HTTP ${response.status} ${text}`)
  }
  return (await response.json()).artifact
}

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function readLogTail(path, lines = 40) {
  try {
    return readFileSync(path, 'utf8').split('\n').slice(-lines).join('\n').trim()
  } catch {
    return ''
  }
}

async function runSmoke(baseUrl, cookie, deviceId, root) {
  const marker = join(root, 'smoke.ok')
  rmSync(marker, { force: true })
  const response = await httpRequest(baseUrl, `/api/devices/${encodeURIComponent(deviceId)}/exec`, {
    method: 'POST',
    cookie,
    body: { cmd: `echo ok > ${shellQuote(marker)}` },
  })
  if (response.status !== 200) {
    throw new Error(`smoke exec failed: HTTP ${response.status} ${await response.text()}`)
  }
  await waitFor(() => (existsSync(marker) ? true : undefined), 10000, 'smoke exec output file')
  const text = readFileSync(marker, 'utf8').trim()
  if (text !== 'ok') throw new Error(`smoke exec produced ${JSON.stringify(text)}`)
  log('smoke exec ok')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options === undefined) {
    process.stdout.write(USAGE)
    return 0
  }
  if (!isLoopbackHost(options.host)) {
    throw new Error(
      `--host ${options.host} is not supported: gateway refuses non-loopback listeners without TLS in this phase.`,
    )
  }

  const root = resolve(options.root)
  if (options.reset) resetRoot(assertSafeResetRoot(root))

  const hubRoot = join(root, 'hub')
  const brokerRoot = join(root, 'broker')
  const distDir = join(root, 'dist')
  mkdirSync(hubRoot, { recursive: true })
  mkdirSync(brokerRoot, { recursive: true })
  mkdirSync(join(root, 'logs'), { recursive: true })

  await stopRecordedPids(root)
  ensureBuildArtifacts()
  const versions = buildReleases(distDir, options)
  const gatewayManifest = readManifest(distDir, 'gateway', versions.gateway)
  const brokerManifest = readManifest(distDir, 'broker', versions.broker)

  const gatewayReleaseDir = await installRelease(
    hubRoot,
    'gateway',
    gatewayManifest.version,
    distDir,
    options,
  )
  void gatewayReleaseDir

  const baseUrl = `http://${options.host}:${options.port}`

  const state = {
    root,
    port: options.port,
    startedAt: new Date().toISOString(),
    gatewayLauncherPid: undefined,
    brokerLauncherPid: undefined,
  }
  writeFileSync(join(root, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })

  let shuttingDown = false
  const shutdown = async reason => {
    if (shuttingDown) return
    shuttingDown = true
    log(`stopping (${reason})`)
    await stopRecordedPids(root).catch(error => warn(`stop failed: ${error.message}`))
  }

  process.on('SIGINT', () => {
    void shutdown('SIGINT').then(() => process.exit(0))
  })
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM').then(() => process.exit(0))
  })

  const gate = startLauncher(hubRoot, 'gateway', {}, [
    '--host',
    options.host,
    '--port',
    String(options.port),
  ])
  state.gatewayLauncherPid = gate.pid
  writeFileSync(join(root, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })

  try {
    await waitHttp(baseUrl)
    const cookie = await loginAdmin(baseUrl, hubRoot)
    const brokerReleaseDir = await installRelease(
      brokerRoot,
      'broker',
      brokerManifest.version,
      distDir,
      options,
    )

    let credentials = readCredentials(brokerRoot)
    const devices = await listDevices(baseUrl, cookie)
    const known =
      credentials !== undefined && devices.some(device => device.deviceId === credentials.deviceId)
    if (!known) {
      credentials = await enrollBroker(baseUrl, cookie, brokerRoot, brokerReleaseDir)
    } else {
      log(`reusing enrolled device ${credentials.deviceId}`)
    }

    const broker = startLauncher(brokerRoot, 'broker', {}, [
      'run',
      '--tmux-socket',
      options.tmuxSocket,
      '--drain-ms',
      String(DEFAULT_DRAIN_MS),
    ])
    state.brokerLauncherPid = broker.pid
    writeFileSync(join(root, STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })

    let online
    try {
      online = await waitFor(
        async () => {
          const current = await listDevices(baseUrl, cookie)
          return current.find(
            device => device.deviceId === credentials.deviceId && device.status === 'online',
          )
        },
        20000,
        `device ${credentials.deviceId} online`,
      )
    } catch (error) {
      const brokerLog = readLogTail(broker.logFile)
      const updateLog = readLogTail(join(brokerRoot, 'state', 'update-log.jsonl'))
      throw new Error(
        `${error.message}\n` +
          '--- broker launcher stdout/stderr ---\n' +
          `${brokerLog === '' ? '(empty)' : brokerLog}\n` +
          '--- broker state/update-log.jsonl ---\n' +
          `${updateLog === '' ? '(empty)' : updateLog}\n` +
          'Known product defect: launcher spawns <root>/current/main.mjs without arguments, but ' +
          'packages/broker/src/main.ts compares import.meta.url with process.argv[1] without ' +
          'realpath (isMainModule stays false) and also requires the `run` subcommand. The broker ' +
          'entry therefore exits immediately under the launcher. See the system e2e failure for repro.',
      )
    }

    await uploadBrokerArtifact(
      baseUrl,
      cookie,
      hubRoot,
      distDir,
      brokerManifest.version,
      options,
    )

    log('environment ready')
    process.stdout.write(
      [
        `  Web:              ${baseUrl}`,
        `  admin token file: ${join(hubRoot, 'state', 'admin-token')} (content not printed)`,
        `  device:           ${online.deviceId} (version ${online.version})`,
        `  gateway log:      ${gate.logFile}`,
        `  broker log:       ${broker.logFile}`,
        `  hub root:         ${hubRoot}`,
        `  broker root:      ${brokerRoot}`,
        `  tmux:             socket ${options.tmuxSocket}`,
        `  broker args:      run --tmux-socket ${options.tmuxSocket} --drain-ms ${DEFAULT_DRAIN_MS}`,
        `  broker artifact:  broker@${brokerManifest.version} uploaded to the gateway repository`,
        '  stop:             Ctrl+C / SIGTERM (stops launchers by recorded PID; tmux sessions are kept)',
        '',
      ].join('\n'),
    )

    if (options.smoke) {
      await runSmoke(baseUrl, cookie, online.deviceId, root)
      await shutdown('smoke complete')
      return 0
    }

    log('running in foreground; press Ctrl+C to stop')
    await new Promise(() => {})
  } catch (error) {
    await shutdown('error')
    throw error
  }
  return 0
}

main()
  .then(code => {
    process.exitCode = code ?? 0
  })
  .catch(error => {
    warn(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
