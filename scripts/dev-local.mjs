#!/usr/bin/env node
/**
 * 本机一键拉起 starhive Zero-Hub 开发环境。
 *
 *   node scripts/dev-local.mjs [options]
 *
 * 流程：build-release（broker + web）→ 安装 broker（launcher + releases + current + trust）
 *      → 初始化本地 Root Workspace → 开启本地 Web（loopback）
 *      → launcher 拉起 `broker run --zero-hub` → 输出一键免密登录链接。
 *
 * 前台运行；SIGINT/SIGTERM 按记录的 PID 停止 launcher，不杀 tmux session。
 */
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  DEV_STATE_FILE,
  readLogTail,
  startLauncher,
  stopRecordedPids,
} from './lib/dev-process.mjs'
import { makeVersion } from './lib/git-version.mjs'
import { waitFor } from './lib/common.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_ROOT = '.tmp/dev'
const DEFAULT_PORT = 18080
const DEFAULT_PEER_PORT = 18445
const DEFAULT_TMUX_SOCKET = 'starhive2-dev'
const DEFAULT_PASSPHRASE = 'dev'
const DEFAULT_KEY = join(homedir(), '.config', 'starhive-hub', 'release-signing.key')
const LAUNCHER_BUNDLE = join(repoRoot, 'packages/launcher/lib/launcher.mjs')
const RELEASE_LIB = join(repoRoot, 'packages/release/lib/index.js')
const BUILD_RELEASE = join(repoRoot, 'scripts/build-release.mjs')

const USAGE = `Usage: node scripts/dev-local.mjs [options]

  --root <dir>         开发根目录（默认 ${DEFAULT_ROOT}）
  --port <port>        本地 Web 端口（默认 ${DEFAULT_PORT}）
  --peer-port <port>   mTLS Peer 端口（默认 ${DEFAULT_PEER_PORT}）
  --tmux-socket <name> tmux socket 名（默认 ${DEFAULT_TMUX_SOCKET}）
  --key <file>         release 签名私钥（默认 ${DEFAULT_KEY}）
  --rebuild            强制重新构建制品
  --reset              先删除 --root 下的全部内容
  --smoke              就绪后验证 web status 并退出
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
    peerPort: DEFAULT_PEER_PORT,
    tmuxSocket: DEFAULT_TMUX_SOCKET,
    key: undefined,
    rebuild: false,
    reset: false,
    smoke: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return undefined
    const eq = arg.indexOf('=')
    const name = eq === -1 ? arg : arg.slice(0, eq)
    let value = eq === -1 ? undefined : arg.slice(eq + 1)
    if (name === '--rebuild') {
      options.rebuild = true
      continue
    }
    if (name === '--reset') {
      options.reset = true
      continue
    }
    if (name === '--smoke') {
      options.smoke = true
      continue
    }
    if (value === undefined) {
      i += 1
      value = argv[i]
      if (value === undefined) throw new Error(`missing value for ${name}`)
    }
    switch (name) {
      case '--root':
        options.root = value
        break
      case '--port':
        options.port = Number(value)
        break
      case '--peer-port':
        options.peerPort = Number(value)
        break
      case '--tmux-socket':
        options.tmuxSocket = value
        break
      case '--key':
        options.key = value
        break
      default:
        throw new Error(`unknown option: ${name}`)
    }
  }
  return options
}

function runInherited(cmd, args) {
  execFileSync(cmd, args, { cwd: repoRoot, stdio: 'inherit' })
}

function ensureBuiltPackages() {
  if (!existsSync(LAUNCHER_BUNDLE)) runInherited('pnpm', ['--filter', '@starhive/launcher', 'build'])
  if (!existsSync(RELEASE_LIB)) {
    runInherited('pnpm', ['--filter', '@starhive/protocol', 'build'])
    runInherited('pnpm', ['--filter', '@starhive/release', 'build'])
  }
}

function findArtifact(distDir, prefix) {
  if (!existsSync(distDir)) return undefined
  const files = readdirSync(distDir)
    .filter(f => f.startsWith(prefix) && f.endsWith('.tgz'))
    .sort()
  if (files.length === 0) return undefined
  const tgz = join(distDir, files[files.length - 1])
  const base = tgz.slice(0, -4)
  return { tgz, manifest: `${base}.manifest.json`, sig: `${base}.manifest.sig` }
}

async function ensureReleaseArtifacts(distDir, keyPath, forceRebuild) {
  let broker = findArtifact(distDir, 'starhive-broker-')
  if (!forceRebuild && broker !== undefined) return broker
  const version = makeVersion(
    JSON.parse(readFileSync(join(repoRoot, 'packages/broker/package.json'), 'utf8')).version,
    undefined,
    undefined,
  )
  log(`构建 broker + web 制品（v${version}）…`)
  runInherited(process.execPath, [
    BUILD_RELEASE,
    '--out',
    distDir,
    '--only',
    'broker',
    '--platform',
    'linux-x64',
    ...(keyPath !== undefined ? ['--key', keyPath] : []),
  ])
  broker = findArtifact(distDir, 'starhive-broker-')
  if (broker === undefined) throw new Error(`no broker artifact found under ${distDir}`)
  return broker
}

async function installBrokerRelease(brokerRoot, artifact, pubKeyPem) {
  const releaseApi = await import(pathToFileURL(RELEASE_LIB).href)
  const manifest = JSON.parse(await readFile(artifact.manifest, 'utf8'))
  const relName = `v${manifest.version}-${manifest.sha256.slice(0, 8)}`
  const relDir = join(brokerRoot, 'releases', relName)
  mkdirSync(join(brokerRoot, 'releases'), { recursive: true })
  mkdirSync(join(brokerRoot, 'state'), { recursive: true })
  copyFileSync(LAUNCHER_BUNDLE, join(brokerRoot, 'launcher.mjs'))

  if (!existsSync(relDir)) {
    const tgzBuf = await readFile(artifact.tgz)
    await releaseApi.extractTarGzStrict(tgzBuf, relDir)
  }
  const currentLink = join(brokerRoot, 'current')
  const target = `releases/${relName}`
  const existing = existsSync(currentLink) ? readlinkSync(currentLink) : undefined
  if (existing !== target) {
    rmSync(currentLink, { force: true })
    symlinkSync(target, currentLink)
  }
  const pubFile = join(brokerRoot, 'state', 'dev-release.pub.pem')
  writeFileSync(pubFile, pubKeyPem, { mode: 0o600 })
  execFileSync(process.execPath, [join(brokerRoot, 'current', 'main.mjs'), 'trust', 'add', pubFile, '--root', brokerRoot], {
    stdio: 'pipe',
  })
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options === undefined) {
    process.stdout.write(USAGE)
    return
  }
  const root = resolve(repoRoot, options.root)
  const brokerRoot = join(root, 'broker')
  const distDir = join(root, 'dist')

  await stopRecordedPids(root, warn)
  if (options.reset && existsSync(root)) {
    log(`清理开发目录：${root}`)
    rmSync(root, { recursive: true, force: true })
  }
  mkdirSync(root, { recursive: true })

  ensureBuiltPackages()
  const releaseApi = await import(pathToFileURL(RELEASE_LIB).href)
  const keyPath = resolve(options.key ?? DEFAULT_KEY)
  const keyInfo = await releaseApi.generateSigningKey(keyPath)
  const artifact = await ensureReleaseArtifacts(distDir, keyPath, options.rebuild)
  await installBrokerRelease(brokerRoot, artifact, keyInfo.publicKeyPem)

  const brokerMain = join(brokerRoot, 'current', 'main.mjs')
  if (!existsSync(join(brokerRoot, 'state', 'workspace', 'snapshot.json'))) {
    log('初始化 Zero-Hub 本地开发 Workspace（口令：dev）…')
    execFileSync(
      process.execPath,
      [
        brokerMain,
        'workspace',
        'init',
        '--root',
        brokerRoot,
        '--label',
        'dev-local',
        '--passphrase',
        DEFAULT_PASSPHRASE,
      ],
      { stdio: 'inherit' },
    )
  }

  writeFileSync(
    join(brokerRoot, 'state', 'node-config.json'),
    `${JSON.stringify({ version: 1, web: { enabled: true, bind: 'loopback', port: options.port } }, null, 2)}\n`,
    { mode: 0o600 },
  )

  const started = startLauncher(
    brokerRoot,
    'broker',
    {},
    [
      'run',
      '--zero-hub',
      '--root',
      brokerRoot,
      '--tmux-socket',
      options.tmuxSocket,
      '--peer-port',
      String(options.peerPort),
    ],
  )
  writeFileSync(
    join(root, DEV_STATE_FILE),
    `${JSON.stringify({ brokerLauncherPid: started.pid }, null, 2)}\n`,
  )

  try {
    const statusJson = await waitFor(
      async () => {
        try {
          const out = execFileSync(
            process.execPath,
            [brokerMain, 'web', 'status', '--root', brokerRoot],
            { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
          )
          return out.includes('enabled') ? out : undefined
        } catch {
          return undefined
        }
      },
      { label: 'broker local web ready', timeoutMs: 15_000, intervalMs: 250 },
    )
    log(`Zero-Hub 本地节点已就绪：\n${statusJson.trim()}`)
    const openOut = execFileSync(
      process.execPath,
      [brokerMain, 'web', 'open', '--root', brokerRoot],
      { encoding: 'utf8' },
    )
    log(`一键登录链接：\n${openOut.trim()}`)
    log(`管理员口令：${DEFAULT_PASSPHRASE}  |  日志：${started.logFile}`)
  } catch (error) {
    warn(`启动失败：${error.message}\n${readLogTail(started.logFile)}`)
    await stopRecordedPids(root, warn)
    process.exit(1)
  }

  if (options.smoke) {
    log('--smoke 检查通过，正在停止…')
    await stopRecordedPids(root, warn)
    return
  }

  await new Promise(resolveExit => {
    const stop = async signal => {
      log(`收到 ${signal}，正在停止本地开发环境…`)
      await stopRecordedPids(root, warn)
      resolveExit()
    }
    process.once('SIGINT', () => void stop('SIGINT'))
    process.once('SIGTERM', () => void stop('SIGTERM'))
  })
}

main().catch(error => {
  warn(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
