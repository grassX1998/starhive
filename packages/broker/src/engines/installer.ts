import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { access, lstat, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { dirname, join, resolve } from 'node:path'

import {
  DEFAULT_ARTIFACT_PLATFORM,
  ENGINE_LOCK,
  isSystemEngine,
  MANAGED_ENGINES,
  normalizePlatform,
  SYSTEM_ENGINES,
  type EngineLockEntry,
  type EngineName,
  type EnginePlatform,
  type EngineStatus,
  type EngineStatusMap,
  type ManagedEngine,
  type SystemEngine,
} from '@starhive/protocol'
import { extractTarGzStrict } from '@starhive/release'

import { silentLogger, type Logger } from '../log.js'

/**
 * 引擎安装器（Phase C W2）。
 *
 * - 只接受 `ENGINE_LOCK` 中本平台条目；版本不一致返回 BAD_REQUEST。
 * - 流式下载 tarball，边下边算 sha512，与 integrity 比对；有超时与大小上限。
 * - 安全解包（复用 release 的严格解包：拒绝绝对路径、`..`、链接与设备文件，保留执行位），
 *   先解到 `<root>/engines/<engine>/<version>.tmp-<rand>/.staging-*`，校验 bin 可执行后
 *   原子 rename 成 `<root>/engines/<engine>/<version>/`。
 * - 失败清理临时目录与下载文件，activeVersion 保持不变。
 * - 同目标在途请求合并；ACK 只表示已受理。
 * - GC 只保留锁定版本与仍被 `retain` 引用的版本。
 * - 只管托管引擎（`MANAGED_ENGINES`）；系统引擎（agy）不安装，状态由外部探测经
 *   `setSystemStatus` 写入，随 `status()` / `onChange` 一并上报（A1）。
 */

export class EngineError extends Error {
  readonly code: 'BAD_REQUEST' | 'CONFLICT' | 'INTERNAL'

  constructor(code: 'BAD_REQUEST' | 'CONFLICT' | 'INTERNAL', message: string) {
    super(message)
    this.name = 'EngineError'
    this.code = code
  }
}

export interface EngineManagerOptions {
  /** broker root；安装目录固定为 `<root>/engines/`。 */
  root: string
  /** 本机平台；缺省由 process 推出。未知平台时所有 ensure 返回 BAD_REQUEST。 */
  platform?: EnginePlatform
  /** 测试可注入锁表（默认 ENGINE_LOCK）。 */
  lock?: Partial<Record<ManagedEngine, Partial<Record<EnginePlatform, EngineLockEntry>>>>
  logger?: Logger
  /** 单个下载的超时，默认 10 分钟。 */
  downloadTimeoutMs?: number
  /** 单次下载大小上限的倍数（相对 unpackedSize），默认 2 倍且至少 64 MiB。 */
  maxDownloadFactor?: number
  /** 测试用：允许非 https://registry.npmjs.org/ 的 URL。 */
  allowTestUrls?: boolean
}

export type EngineStatusListener = (engines: EngineStatusMap) => void

interface EngineRuntimeState {
  status: EngineStatus
}

export interface EngineManager {
  /** 当前引擎状态（始终包含三个托管引擎与系统引擎）。是否上报 agy 由发送端按协商裁剪。 */
  status(): EngineStatusMap
  statusOf(engine: EngineName): EngineStatus
  /**
   * 写入系统引擎状态（A1：broker 用登录 shell 探测 `agy --version`）。
   * 未写入前为 `{status:'missing'}`；变化时触发 onChange。
   */
  setSystemStatus(engine: SystemEngine, status: EngineStatus): void
  /** 受理安装；返回 accepted。版本不在锁表返回 EngineError(BAD_REQUEST)。 */
  ensure(engine: ManagedEngine, version: string): Promise<'accepted'>
  /** 已安装且通过校验的版本与可执行文件路径；未安装返回 null。 */
  installed(engine: ManagedEngine): { version: string; binPath: string } | null
  /** 启动时扫描 `<root>/engines/` 下已安装版本。 */
  scan(): Promise<void>
  /** 运行中对话引用某版本；GC 不会删除被引用的版本。 */
  retain(engine: ManagedEngine, version: string): void
  release(engine: ManagedEngine, version: string): void
  /** 删除锁定版本与引用版本之外的所有版本（含残留临时目录）。 */
  gc(): Promise<void>
  /** 测试等待所有在途安装结束。 */
  waitForIdle(): Promise<void>
  onChange(listener: EngineStatusListener): () => void
}

const ENGINE_DIR_NAME: Record<ManagedEngine, string> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
}

const INTEGRITY_PREFIX = 'sha512-'
const MIN_DOWNLOAD_LIMIT = 64 * 1024 * 1024
const ERROR_MAX_CHARS = 4000

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function sanitizeError(message: string): string {
  const trimmed = message.replace(/[\r\n]+/g, ' ').trim()
  return trimmed.length > ERROR_MAX_CHARS ? `${trimmed.slice(0, ERROR_MAX_CHARS - 1)}…` : trimmed
}

/** 版本目录名只允许安全字符，杜绝 `..` / 路径分隔符。 */
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/

function decodeIntegrity(integrity: string): Buffer {
  if (!integrity.startsWith(INTEGRITY_PREFIX)) {
    throw new EngineError('INTERNAL', 'engine lock integrity is not sha512')
  }
  const decoded = Buffer.from(integrity.slice(INTEGRITY_PREFIX.length), 'base64')
  if (decoded.length !== 64) {
    throw new EngineError('INTERNAL', 'engine lock integrity must decode to 64 bytes')
  }
  return decoded
}

function normalizeLock(
  lock: EngineManagerOptions['lock'],
): Partial<Record<ManagedEngine, Partial<Record<EnginePlatform, EngineLockEntry>>>> {
  return lock ?? ENGINE_LOCK
}

export function createEngineManager(options: EngineManagerOptions): EngineManager {
  const logger = options.logger ?? silentLogger
  const root = resolve(options.root)
  const enginesRoot = join(root, 'engines')
  const lock = normalizeLock(options.lock)
  const platform =
    options.platform ?? normalizePlatform(process.platform, process.arch) ?? DEFAULT_ARTIFACT_PLATFORM
  const downloadTimeoutMs = options.downloadTimeoutMs ?? 10 * 60 * 1000
  const maxDownloadFactor = options.maxDownloadFactor ?? 2
  const allowTestUrls = options.allowTestUrls === true

  const states = new Map<ManagedEngine, EngineRuntimeState>()
  for (const engine of MANAGED_ENGINES) states.set(engine, { status: { status: 'missing' } })
  const systemStates = new Map<SystemEngine, EngineStatus>()
  for (const engine of SYSTEM_ENGINES) systemStates.set(engine, { status: 'missing' })

  const retained = new Map<string, number>()
  const inflight = new Map<string, Promise<void>>()
  /** 在途安装的临时目录/压缩包文件名（`<version>.tmp-<suffix>[.tgz]`），gc 不得删除。 */
  const inflightTmpNames = new Set<string>()
  const listeners = new Set<EngineStatusListener>()
  let scanned = false

  function entryFor(engine: ManagedEngine): EngineLockEntry {
    const entry = lock[engine]?.[platform]
    if (entry === undefined) {
      throw new EngineError(
        'BAD_REQUEST',
        `${engine} is not available for platform ${platform}`,
      )
    }
    return entry
  }

  function engineDir(engine: ManagedEngine): string {
    return join(enginesRoot, ENGINE_DIR_NAME[engine])
  }

  function versionDir(engine: ManagedEngine, version: string): string {
    return join(engineDir(engine), version)
  }

  function binPathFor(engine: ManagedEngine, version: string, entry: EngineLockEntry): string {
    return join(versionDir(engine, version), ...entry.bin.split('/'))
  }

  function statusMap(): EngineStatusMap {
    const map: Partial<Record<EngineName, EngineStatus>> = {}
    for (const engine of MANAGED_ENGINES) {
      map[engine] = { ...(states.get(engine)?.status ?? { status: 'missing' }) }
    }
    for (const engine of SYSTEM_ENGINES) {
      map[engine] = { ...(systemStates.get(engine) ?? { status: 'missing' }) }
    }
    return map as EngineStatusMap
  }

  function statusOf(engine: EngineName): EngineStatus {
    if (isSystemEngine(engine)) return { ...(systemStates.get(engine) ?? { status: 'missing' }) }
    return { ...(states.get(engine)?.status ?? { status: 'missing' }) }
  }

  function setSystemStatus(engine: SystemEngine, status: EngineStatus): void {
    const previous = systemStates.get(engine)
    if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(status)) return
    systemStates.set(engine, { ...status })
    notify()
  }

  function notify(): void {
    if (listeners.size === 0) return
    const snapshot = statusMap()
    for (const listener of listeners) {
      try {
        listener(snapshot)
      } catch (error) {
        logger.warn(`engine status listener threw: ${describeError(error)}`)
      }
    }
  }

  function setStatus(engine: ManagedEngine, status: EngineStatus): void {
    states.set(engine, { status })
    notify()
  }

  async function isExecutableFile(path: string): Promise<boolean> {
    try {
      const stats = await stat(path)
      if (!stats.isFile()) return false
      await access(path, 0o1)
      return (stats.mode & 0o111) !== 0
    } catch {
      return false
    }
  }

  async function readInstalledVersion(
    engine: ManagedEngine,
    version: string,
  ): Promise<boolean> {
    if (!VERSION_PATTERN.test(version)) return false
    const entry = lock[engine]?.[platform]
    if (entry === undefined) return false
    return isExecutableFile(binPathFor(engine, version, entry))
  }

  async function listInstalledVersions(engine: ManagedEngine): Promise<string[]> {
    const dir = engineDir(engine)
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const versions: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!VERSION_PATTERN.test(entry.name)) continue
      if (await readInstalledVersion(engine, entry.name)) versions.push(entry.name)
    }
    versions.sort(compareVersions)
    return versions
  }

  function compareVersions(left: string, right: string): number {
    const parse = (value: string): number[] =>
      value.split(/[.+-]/).map(part => {
        const numeric = Number.parseInt(part, 10)
        return Number.isNaN(numeric) ? 0 : numeric
      })
    const a = parse(left)
    const b = parse(right)
    const length = Math.max(a.length, b.length)
    for (let index = 0; index < length; index += 1) {
      const diff = (b[index] ?? 0) - (a[index] ?? 0)
      if (diff !== 0) return diff
    }
    return 0
  }

  async function scanEngine(engine: ManagedEngine): Promise<void> {
    const versions = await listInstalledVersions(engine)
    const locked = lock[engine]?.[platform]?.version
    const active = locked !== undefined && versions.includes(locked) ? locked : versions[0]
    if (active === undefined) {
      setStatus(engine, { status: 'missing' })
      return
    }
    setStatus(engine, { status: 'ready', activeVersion: active })
  }

  async function scan(): Promise<void> {
    if (scanned) return
    scanned = true
    for (const engine of MANAGED_ENGINES) {
      try {
        await scanEngine(engine)
      } catch (error) {
        logger.warn(`engine scan failed for ${engine}: ${describeError(error)}`)
        setStatus(engine, {
          status: 'failed',
          error: sanitizeError(`cannot scan installed versions: ${describeError(error)}`),
        })
      }
    }
  }

  function validateUrl(rawUrl: string): URL {
    let url: URL
    try {
      url = new URL(rawUrl)
    } catch {
      throw new EngineError('BAD_REQUEST', 'invalid engine tarball URL')
    }
    if (allowTestUrls) {
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new EngineError('BAD_REQUEST', 'engine tarball URL must be http(s) for tests')
      }
      return url
    }
    if (url.protocol !== 'https:' || url.origin !== 'https://registry.npmjs.org') {
      throw new EngineError('BAD_REQUEST', 'engine tarball URL must be on https://registry.npmjs.org/')
    }
    return url
  }

  async function downloadAndHash(
    engine: ManagedEngine,
    entry: EngineLockEntry,
    destPath: string,
    expected: Buffer,
    onProgress: (progress: number) => void,
  ): Promise<void> {
    const url = validateUrl(entry.tarballUrl)
    const maxBytes = Math.max(Math.floor(entry.unpackedSize * maxDownloadFactor), MIN_DOWNLOAD_LIMIT)
    await mkdir(dirname(destPath), { recursive: true, mode: 0o700 })

    await new Promise<void>((resolvePromise, rejectPromise) => {
      let settled = false
      let received = 0
      const hash = createHash('sha512')
      const stream = createWriteStream(destPath, { mode: 0o600 })

      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        stream.destroy()
        rejectPromise(error)
      }
      const succeed = (): void => {
        if (settled) return
        settled = true
        resolvePromise()
      }

      const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest
      const request = requestFn(url, { method: 'GET' }, response => {
        if (response.statusCode === undefined || response.statusCode < 200 || response.statusCode > 299) {
          response.resume()
          fail(new EngineError('INTERNAL', `GET ${url.toString()} returned HTTP ${response.statusCode ?? 0}`))
          return
        }
        const declared = Number.parseInt(String(response.headers['content-length'] ?? ''), 10)
        if (Number.isSafeInteger(declared) && declared > maxBytes) {
          response.destroy()
          fail(new EngineError('INTERNAL', `engine tarball is too large: ${declared} bytes`))
          return
        }
        response.on('data', (chunk: Buffer) => {
          if (settled) return
          received += chunk.byteLength
          if (received > maxBytes) {
            response.destroy()
            fail(new EngineError('INTERNAL', `engine tarball exceeds ${maxBytes} bytes`))
            return
          }
          hash.update(chunk)
          stream.write(chunk)
          const total = Number.isSafeInteger(declared) && declared > 0 ? declared : maxBytes
          onProgress(Math.min(0.99, received / total))
        })
        response.on('end', () => {
          if (settled) return
          const actual = hash.digest()
          if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
            stream.destroy()
            fail(
              new EngineError(
                'INTERNAL',
                `engine integrity mismatch for ${engine} ${entry.version}`,
              ),
            )
            return
          }
          // 等写入流真正落盘（finish）后再解包，避免读到半截文件。
          stream.end(() => succeed())
        })
        response.on('error', error => fail(error as Error))
      })
      request.on('error', error => fail(error))
      if (downloadTimeoutMs > 0) {
        request.setTimeout(downloadTimeoutMs, () => {
          request.destroy(new Error(`download timed out after ${downloadTimeoutMs}ms`))
        })
      }
      stream.on('error', error => fail(error))
      request.end()
    })
  }

  async function performInstall(engine: ManagedEngine, entry: EngineLockEntry): Promise<void> {
    const version = entry.version
    const dir = engineDir(engine)
    const finalDir = versionDir(engine, version)
    const suffix = `${process.pid}-${randomBytes(6).toString('hex')}`
    const tmpName = `${version}.tmp-${suffix}`
    const tmpDir = join(dir, tmpName)
    const tmpTgz = join(dir, `${tmpName}.tgz`)
    const expected = decodeIntegrity(entry.integrity)
    const previous = states.get(engine)?.status
    // 多个引擎并发安装时，先装完的引擎会触发全量 gc；登记临时名，避免误删其他在途安装。
    inflightTmpNames.add(tmpName)
    inflightTmpNames.add(`${tmpName}.tgz`)

    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await downloadAndHash(engine, entry, tmpTgz, expected, progress => {
        setStatus(engine, {
          status: 'installing',
          targetVersion: version,
          ...(previous?.activeVersion !== undefined ? { activeVersion: previous.activeVersion } : {}),
          progress: Math.max(0, Math.min(1, progress)),
        })
      })

      setStatus(engine, {
        status: 'installing',
        targetVersion: version,
        ...(previous?.activeVersion !== undefined ? { activeVersion: previous.activeVersion } : {}),
        progress: 0.95,
      })

      await extractTarGzStrict({
        archive: tmpTgz,
        destDir: tmpDir,
        limits: {
          maxTotalBytes: Math.max(entry.unpackedSize * 2, MIN_DOWNLOAD_LIMIT),
          maxEntries: 100_000,
          maxFileBytes: Math.max(entry.unpackedSize, MIN_DOWNLOAD_LIMIT),
        },
      })

      const binPath = join(tmpDir, ...entry.bin.split('/'))
      if (!(await isExecutableFile(binPath))) {
        throw new EngineError(
          'INTERNAL',
          `engine archive does not contain an executable ${entry.bin}`,
        )
      }

      // 已有同版本目录（并发/半成品）先清理；此时 activeVersion 尚未指向它。
      await rm(finalDir, { recursive: true, force: true })
      await rename(tmpDir, finalDir)

      // 再校验一次落位后的 bin；失败则回滚刚发布的目录。
      if (!(await isExecutableFile(binPathFor(engine, version, entry)))) {
        await rm(finalDir, { recursive: true, force: true })
        throw new EngineError('INTERNAL', `published engine ${engine} ${version} is not executable`)
      }

      setStatus(engine, { status: 'ready', activeVersion: version })
      logger.info(`engine ${engine} ${version} installed`)
      await gc().catch(error => {
        logger.warn(`engine gc failed after ${engine} install: ${describeError(error)}`)
      })
    } catch (error) {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
      const message = error instanceof EngineError ? error.message : describeError(error)
      setStatus(engine, {
        status: 'failed',
        ...(previous?.activeVersion !== undefined ? { activeVersion: previous.activeVersion } : {}),
        targetVersion: version,
        error: sanitizeError(message),
      })
      logger.warn(`engine ${engine} ${version} install failed: ${message}`)
      throw error
    } finally {
      await rm(tmpTgz, { force: true }).catch(() => undefined)
      inflightTmpNames.delete(tmpName)
      inflightTmpNames.delete(`${tmpName}.tgz`)
    }
  }

  function ensure(engine: ManagedEngine, version: string): Promise<'accepted'> {
    let entry: EngineLockEntry
    try {
      entry = entryFor(engine)
    } catch (error) {
      return Promise.reject(error)
    }
    if (version !== entry.version) {
      return Promise.reject(
        new EngineError(
          'BAD_REQUEST',
          `engine ${engine} version ${version} is not in the lock table (expected ${entry.version})`,
        ),
      )
    }
    const key = `${engine}:${version}`
    if (inflight.has(key)) return Promise.resolve('accepted' as const)

    const active = states.get(engine)?.status.activeVersion
    if (active === version) return Promise.resolve('accepted' as const)

    // ACK 只表示已受理：安装继续在后台执行，结果经 engines.status 上报。
    const task = performInstall(engine, entry)
      .catch(() => undefined)
      .finally(() => inflight.delete(key))
    inflight.set(key, task)
    return Promise.resolve('accepted' as const)
  }

  function installed(engine: ManagedEngine): { version: string; binPath: string } | null {
    const status = states.get(engine)?.status
    if (status === undefined) return null
    const version = status.activeVersion
    if (version === undefined) return null
    const entry = lock[engine]?.[platform]
    if (entry === undefined) return null
    return { version, binPath: binPathFor(engine, version, entry) }
  }

  function retain(engine: ManagedEngine, version: string): void {
    const key = `${engine}:${version}`
    retained.set(key, (retained.get(key) ?? 0) + 1)
  }

  function release(engine: ManagedEngine, version: string): void {
    const key = `${engine}:${version}`
    const current = retained.get(key) ?? 0
    if (current <= 1) retained.delete(key)
    else retained.set(key, current - 1)
  }

  async function gc(): Promise<void> {
    for (const engine of MANAGED_ENGINES) {
      const dir = engineDir(engine)
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      const locked = lock[engine]?.[platform]?.version
      for (const item of entries) {
        const key = `${engine}:${item.name}`
        const keep =
          item.name === locked ||
          (retained.get(key) ?? 0) > 0 ||
          inflightTmpNames.has(item.name)
        if (keep) continue
        await rm(join(dir, item.name), { recursive: true, force: true })
      }
    }
  }

  async function waitForIdle(): Promise<void> {
    while (inflight.size > 0) {
      await Promise.allSettled([...inflight.values()])
    }
  }

  function onChange(listener: EngineStatusListener): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  return {
    status: statusMap,
    statusOf,
    setSystemStatus,
    ensure,
    installed,
    scan,
    retain,
    release,
    gc,
    waitForIdle,
    onChange,
  }
}

/** 供测试与调试：检查一个路径是否是可执行文件。 */
export async function isExecutable(path: string): Promise<boolean> {
  try {
    const stats = await lstat(path)
    if (!stats.isFile()) return false
    await access(path, 0o1)
    return (stats.mode & 0o111) !== 0
  } catch {
    return false
  }
}
