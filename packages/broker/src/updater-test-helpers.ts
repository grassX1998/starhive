/**
 * broker 升级 e2e 的测试辅助：构建真实入口、生成版本目录/制品、启动 launcher、
 * 清理残留进程。只在测试中使用。
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'

import { atomicSymlink, currentLink, stateDir, toLinkTarget } from '@starhive/launcher/txn'
import { normalizePlatform } from '@starhive/protocol'
import { packTarGz, sha256Hex, signManifest } from '@starhive/release'

import type { FakeArtifact } from './fake-gateway.js'

export const BROKER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const REPO_ROOT = path.resolve(BROKER_ROOT, '..', '..')
export const LAUNCHER_BIN = path.join(REPO_ROOT, 'packages', 'launcher', 'lib', 'launcher.mjs')
const BROKER_MAIN = path.join(BROKER_ROOT, 'lib', 'main.js')
const PROTOCOL_LIB = path.join(REPO_ROOT, 'packages', 'protocol', 'lib', 'index.js')
const RELEASE_LIB = path.join(REPO_ROOT, 'packages', 'release', 'lib', 'index.js')
const WEB_SERVER_LIB = path.join(REPO_ROOT, 'packages', 'web-server', 'lib', 'index.js')
const TXN_LIB = path.join(REPO_ROOT, 'packages', 'launcher', 'lib', 'txn.mjs')

let ensured = false

function newestSourceMtime(dir: string): number {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name)
    if (entry.isDirectory()) newest = Math.max(newest, newestSourceMtime(absolute))
    else if (entry.isFile() && entry.name.endsWith('.ts')) {
      newest = Math.max(newest, statSync(absolute).mtimeMs)
    }
  }
  return newest
}

function runBuild(filter: string): void {
  execFileSync('pnpm', ['--filter', filter, 'build'], { cwd: REPO_ROOT, stdio: 'inherit' })
}

/** 真实子进程需要 lib/ 产物：protocol、launcher(txn)、release、web-server、broker 都按需构建一次。 */
export function ensureUpdateBuild(): void {
  if (ensured) return
  if (
    !existsSync(PROTOCOL_LIB) ||
    newestSourceMtime(path.join(REPO_ROOT, 'packages', 'protocol', 'src')) >
      statSync(PROTOCOL_LIB).mtimeMs
  ) {
    runBuild('@starhive/protocol')
  }
  if (!existsSync(TXN_LIB) || !existsSync(LAUNCHER_BIN)) runBuild('@starhive/launcher')
  if (!existsSync(RELEASE_LIB)) runBuild('@starhive/release')
  if (
    !existsSync(WEB_SERVER_LIB) ||
    newestSourceMtime(path.join(REPO_ROOT, 'packages', 'web-server', 'src')) >
      statSync(WEB_SERVER_LIB).mtimeMs
  ) {
    runBuild('@starhive/web-server')
  }
  const brokerStale =
    !existsSync(BROKER_MAIN) ||
    newestSourceMtime(path.join(BROKER_ROOT, 'src')) > statSync(BROKER_MAIN).mtimeMs
  if (brokerStale) runBuild('@starhive/broker')
  ensured = true
}

export interface RootHandle {
  root: string
  tmuxSocket: string
}

/** 建隔离 root：releases/ 与 state/ 预先创建，tmux socket 全局唯一。 */
export function makeRoot(prefix = 'starhive-broker-update-'): RootHandle {
  const root = mkdtempSync(path.join(tmpdir(), prefix))
  mkdirSync(path.join(root, 'releases'), { recursive: true })
  mkdirSync(stateDir(root), { recursive: true })
  const tmuxSocket = `sh2upd-${process.pid}-${Math.random().toString(16).slice(2, 10)}`
  return { root, tmuxSocket }
}

export interface ReleaseOptions {
  version: string
  tmuxSocket: string
  drainMs?: number
}

/** 正常 broker 版本入口：设置版本号后调用构建好的 main(['run', …])。 */
export function normalReleaseMain(options: ReleaseOptions): string {
  const mainUrl = pathToFileURL(BROKER_MAIN).href
  const args = [
    'run',
    '--tmux-socket',
    options.tmuxSocket,
    ...(options.drainMs !== undefined ? ['--drain-ms', String(options.drainMs)] : []),
  ]
  return `${[
    `process.env.STARHIVE_BROKER_VERSION = ${JSON.stringify(options.version)}`,
    `const { main } = await import(${JSON.stringify(mainUrl)})`,
    `const code = await main(${JSON.stringify(args)})`,
    `if (typeof code === 'number' && code !== 0) process.exitCode = code`,
    '',
  ].join('\n')}`
}

/** 启动即失败的坏版本。 */
export function crashingReleaseMain(): string {
  return `process.stderr.write('bad release: exiting immediately\\n')\nprocess.exit(1)\n`
}

export function writeRelease(root: string, ref: string, mainSource: string): string {
  const dir = path.join(root, ref)
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'main.mjs'), mainSource)
  return ref
}

export function setCurrent(root: string, ref: string): void {
  atomicSymlink(toLinkTarget(root, ref), currentLink(root))
}

export function currentRef(root: string): string {
  return readlinkSync(currentLink(root))
}

export function readReleases(root: string): string[] {
  return readdirSync(path.join(root, 'releases')).sort()
}

export interface ArtifactOptions {
  version: string
  mainSource: string
  privateKeyPem: string
  /** 覆盖 manifest.sha256（模拟摘要不符）。 */
  manifestSha256?: string
  /** 覆盖 manifest.platform（模拟平台不符）。 */
  platform?: string
  /** 覆盖 manifest.name（模拟种类不符）。 */
  name?: string
}

function manifestFor(
  version: string,
  sha256: string,
  overrides: { platform?: string; name?: string } = {},
): Record<string, unknown> {
  return {
    name: overrides.name ?? '@starhive/broker',
    version,
    protocol: { min: 1, max: 1 },
    sha256,
    node: '>=22.0.0',
    platform:
      overrides.platform ?? normalizePlatform(process.platform, process.arch) ?? 'linux-x64',
  }
}

/** 打一个最小 broker 版本目录并签名，返回 fake gateway 需要的三件套。 */
export async function buildArtifact(options: ArtifactOptions): Promise<FakeArtifact> {
  const staging = await mkdtemp(path.join(tmpdir(), 'starhive-broker-artifact-'))
  try {
    await writeFile(path.join(staging, 'main.mjs'), options.mainSource)
    const tgz = await packTarGz({ srcDir: staging })
    const manifest = manifestFor(options.version, options.manifestSha256 ?? sha256Hex(tgz), {
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
      ...(options.name !== undefined ? { name: options.name } : {}),
    })
    const manifestBytes = Buffer.from(JSON.stringify(manifest))
    const sig = signManifest(manifestBytes, options.privateKeyPem)
    return { tgz, manifest: manifestBytes, sig }
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function writeOctal(header: Buffer, offset: number, width: number, value: number): void {
  header.write(`${value.toString(8).padStart(width - 1, '0')}\0`, offset, width, 'ascii')
}

/** 构造包含不安全路径（默认 `../x`）的 tar.gz：packTarGz 会拒绝，只能手工打。 */
export function unsafeArtifact(
  version: string,
  privateKeyPem: string,
  entryName = '../x',
): FakeArtifact {
  const data = Buffer.from('escape attempt\n')
  const header = Buffer.alloc(512)
  header.write(entryName, 0, 100, 'utf8')
  writeOctal(header, 100, 8, 0o644)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, data.length)
  writeOctal(header, 136, 12, 0)
  header.fill(0x20, 148, 156)
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'binary')
  header.write('00', 263, 2, 'ascii')
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii')
  header[154] = 0
  header[155] = 0x20

  const tgz = gzipSync(Buffer.concat([header, data, Buffer.alloc(1024 - (data.length % 512))]))
  const manifest = manifestFor(version, sha256Hex(tgz))
  const manifestBytes = Buffer.from(JSON.stringify(manifest))
  return { tgz, manifest: manifestBytes, sig: signManifest(manifestBytes, privateKeyPem) }
}

export interface LauncherHandle {
  proc: ChildProcess
  stdout(): string
  stderr(): string
  stop(): Promise<void>
}

export interface LauncherOptions {
  confirmMs?: number
  termGraceMs?: number
  backoffMs?: number
  backoffMaxMs?: number
  hookTimeoutMs?: number
}

export function startLauncher(root: string, options: LauncherOptions = {}): LauncherHandle {
  const proc = spawn(
    process.execPath,
    [
      LAUNCHER_BIN,
      '--root',
      root,
      '--confirm-ms',
      String(options.confirmMs ?? 800),
      '--term-grace-ms',
      String(options.termGraceMs ?? 150),
      '--backoff-ms',
      String(options.backoffMs ?? 50),
      '--backoff-max-ms',
      String(options.backoffMaxMs ?? 500),
      '--hook-timeout-ms',
      String(options.hookTimeoutMs ?? 5_000),
    ],
    { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stdout = ''
  let stderr = ''
  proc.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
  })
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  return {
    proc,
    stdout: () => stdout,
    stderr: () => stderr,
    async stop() {
      if (proc.exitCode === null && proc.signalCode === null) {
        const exitPromise = new Promise<void>(resolve => {
          proc.once('exit', () => resolve())
        })
        proc.kill('SIGTERM')
        const exitedGracefully = await Promise.race([
          exitPromise.then(() => true),
          new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2_000)),
        ])
        if (!exitedGracefully && proc.exitCode === null && proc.signalCode === null) {
          proc.kill('SIGKILL')
          await Promise.race([
            exitPromise,
            new Promise<void>(resolve => setTimeout(resolve, 2_000)),
          ])
        }
      }
      await cleanupRootProcesses(root)
    },
  }
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function isPathWithinRoot(candidate: string, resolvedRoot: string, prefix: string): boolean {
  const normalized = path.resolve(candidate)
  return normalized === resolvedRoot || normalized.startsWith(prefix)
}

function isPidUnderRootLinux(pid: number, resolvedRoot: string, prefix: string): boolean {
  try {
    const cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8')
    const matchedCmdline = cmdline
      .split('\0')
      .filter(part => part !== '')
      .some(part => path.isAbsolute(part) && isPathWithinRoot(part, resolvedRoot, prefix))
    if (matchedCmdline) return true
  } catch {
    // 进程可能已退出或不可读，继续检查 cwd
  }
  try {
    const cwd = readlinkSync(`/proc/${pid}/cwd`).replace(/ \(deleted\)$/, '')
    if (path.isAbsolute(cwd) && isPathWithinRoot(cwd, resolvedRoot, prefix)) return true
  } catch {
    // ignore
  }
  return false
}

function scanProcPidsForRoot(resolvedRoot: string, prefix: string): number[] {
  if (process.platform !== 'linux') return []
  let entries: string[]
  try {
    entries = readdirSync('/proc')
  } catch {
    return []
  }
  const found: number[] = []
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid <= 0 || pid === process.pid) continue
    if (isPidUnderRootLinux(pid, resolvedRoot, prefix)) found.push(pid)
  }
  return found
}

function signalPidOrGroup(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 0 || pid === process.pid) return
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
    } catch {
      // 非进程组长或已退出时回退单进程信号
    }
  }
  try {
    process.kill(pid, signal)
  } catch {
    // gone
  }
}

/** 查找归属于当前测试 root 的全部存活子进程（合并 PID 文件与 Linux /proc 扫描）。 */
export function findLingeringRootPids(root: string): number[] {
  const resolvedRoot = path.resolve(root)
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`
  const tracked = new Set<number>()
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(stateDir(root), 'launcher-child.json'), 'utf8'),
    ) as { pid?: unknown }
    if (typeof parsed.pid === 'number') tracked.add(parsed.pid)
  } catch {
    // no pid file
  }
  const result = new Set<number>()
  for (const pid of tracked) {
    if (pid <= 0 || pid === process.pid || !isAlive(pid)) continue
    if (process.platform === 'linux' && !isPidUnderRootLinux(pid, resolvedRoot, prefix)) continue
    result.add(pid)
  }
  for (const pid of scanProcPidsForRoot(resolvedRoot, prefix)) {
    if (isAlive(pid)) result.add(pid)
  }
  return [...result].sort((a, b) => a - b)
}

/** 清理 launcher 退出后遗留的 broker/后代进程（SIGTERM → SIGKILL 并等待退出后再删 PID 文件）。 */
export async function cleanupRootProcesses(
  root: string,
  options: { graceMs?: number; killWaitMs?: number } = {},
): Promise<void> {
  const graceMs = options.graceMs ?? 200
  const killWaitMs = options.killWaitMs ?? 2_000
  const initial = findLingeringRootPids(root)
  if (initial.length > 0) {
    for (const pid of initial) signalPidOrGroup(pid, 'SIGTERM')
    const graceDeadline = Date.now() + graceMs
    while (Date.now() < graceDeadline && findLingeringRootPids(root).length > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, 20))
    }
    const killDeadline = Date.now() + killWaitMs
    while (true) {
      const remaining = findLingeringRootPids(root)
      if (remaining.length === 0) break
      for (const pid of remaining) signalPidOrGroup(pid, 'SIGKILL')
      if (Date.now() >= killDeadline) break
      await new Promise<void>(resolve => setTimeout(resolve, 20))
    }
  }
  rmSync(path.join(stateDir(root), 'launcher-child.json'), { force: true })
}

/** 同步兜底：清理归属于本 root 的残留进程。 */
export function killLingering(root: string): void {
  for (const pid of findLingeringRootPids(root)) {
    signalPidOrGroup(pid, 'SIGKILL')
  }
  rmSync(path.join(stateDir(root), 'launcher-child.json'), { force: true })
}
