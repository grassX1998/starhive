import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'

import {
  DEFAULT_ARTIFACT_PLATFORM,
  ENGINE_LOCK,
  ENGINE_NAMES,
  engineLockEntrySchema,
  getAgentPlugin,
  isEnginePlatform,
  normalizePlatform,
  type EngineAuthStatus,
  type EngineLockEntry,
  type EngineName,
  type EnginePlatform,
  type EngineStatus,
  type EngineStatusMap,
} from '@starhive/protocol'
import { extractTarGzStrict } from '@starhive/release'

import { silentLogger, type Logger } from '../log.js'
import { downloadEngineTarball } from './download.js'
import {
  DEFAULT_NPM_INSTALL_TIMEOUT_MS,
  defaultNpmInstallExecutor,
  type NpmInstallExecutor,
} from './npmPackageInstall.js'
import {
  ACTIVE_TARGET_FILE,
  EngineError,
  MIN_DOWNLOAD_LIMIT,
  TARGET_META_FILE,
  VERSION_PATTERN,
  clearMacosQuarantine,
  compareVersions,
  decodeIntegrity,
  describeError,
  isExecutable,
  isExecutableFile,
  isSafeRelativeBin,
  isStandaloneExecutableUrl,
  readJsonSafe,
  sanitizeError,
  syncManagedBinLink,
  validateCustomEngineLockEntry,
  writeJsonAtomic,
} from './installerFs.js'

export { EngineError, isExecutable }

/**
 * 统一四引擎托管安装器（claude / codex / opencode / agy）：
 *
 * - 全部 4 个引擎统一安装到 `<root>/engines/<engine>/<version>/`，不依赖或污染系统目录；
 * - 接受内置 `ENGINE_LOCK` 或经官方白名单校验的动态 `lockEntry`；
 * - 流式下载 tarball 并校验 sha512，严格解包后原子切换并维护 `<root>/engines/bin/<binary>` 符号链接；
 * - 失败保留旧 `activeVersion`；同目标在途合并；GC 保留锁定、活跃与仍被 `retain` 引用的版本。
 */

export interface EngineManagerOptions {
  /** broker root；安装目录固定为 `<root>/engines/`。 */
  root: string
  /** 本机平台；缺省由 process 推出。 */
  platform?: EnginePlatform
  /** 测试可注入锁表（默认 ENGINE_LOCK）。 */
  lock?: Partial<Record<EngineName, Partial<Record<EnginePlatform, EngineLockEntry>>>>
  logger?: Logger
  /** 单个下载的超时，默认 10 分钟。 */
  downloadTimeoutMs?: number
  /** 单次下载大小上限的倍数（相对 unpackedSize），默认 2 倍且至少 64 MiB。 */
  maxDownloadFactor?: number
  /** 测试用：允许非官方白名单 URL（例如本地 http 测试服务器）。 */
  allowTestUrls?: boolean
  /** 代理环境获取器（默认回退 process.env）。 */
  getProxyEnv?: () => Promise<Readonly<Record<string, string | undefined>>>
  /** 测试可注入的隔离前缀 npm 安装执行器。 */
  npmInstallImpl?: NpmInstallExecutor
}

export type EngineStatusListener = (engines: EngineStatusMap) => void

export interface EngineManager {
  status(): EngineStatusMap
  statusOf(engine: EngineName): EngineStatus
  setSystemStatus(engine: EngineName, status: EngineStatus, binPath?: string): void
  setAuthStatuses(map: Partial<Record<EngineName, EngineAuthStatus>>): void
  ensure(engine: EngineName, version: string, lockEntry?: EngineLockEntry): Promise<'accepted'>
  installed(engine: EngineName): { version: string; binPath: string } | null
  managedBinDir(): string
  scan(): Promise<void>
  retain(engine: EngineName, version: string): void
  release(engine: EngineName, version: string): void
  gc(): Promise<void>
  waitForIdle(): Promise<void>
  onChange(listener: EngineStatusListener): () => void
}

function normalizeLock(
  lock: EngineManagerOptions['lock'],
): Partial<Record<EngineName, Partial<Record<EnginePlatform, EngineLockEntry>>>> {
  return lock ?? ENGINE_LOCK
}

export function createEngineManager(options: EngineManagerOptions): EngineManager {
  const logger = options.logger ?? silentLogger
  const root = resolve(options.root)
  const enginesRoot = join(root, 'engines')
  const binRoot = join(enginesRoot, 'bin')
  const lock = normalizeLock(options.lock)
  const detectedPlatform = options.platform ?? normalizePlatform(process.platform, process.arch)
  const platform: EnginePlatform | undefined =
    detectedPlatform === undefined
      ? (isEnginePlatform(DEFAULT_ARTIFACT_PLATFORM) ? DEFAULT_ARTIFACT_PLATFORM : undefined)
      : isEnginePlatform(detectedPlatform)
        ? detectedPlatform
        : undefined
  const platformLabel = detectedPlatform ?? DEFAULT_ARTIFACT_PLATFORM
  const targetOs: NodeJS.Platform = platform === 'win32-x64' ? 'win32' : process.platform
  const downloadTimeoutMs = options.downloadTimeoutMs ?? 10 * 60 * 1000
  const maxDownloadFactor = options.maxDownloadFactor ?? 2
  const allowTestUrls = options.allowTestUrls === true
  const npmInstallImpl = options.npmInstallImpl ?? defaultNpmInstallExecutor

  const states = new Map<EngineName, EngineStatus>()
  for (const engine of ENGINE_NAMES) {
    states.set(engine, { status: 'missing' })
  }
  const activeBins = new Map<EngineName, { version: string; binPath: string }>()
  const activeSources = new Map<EngineName, 'managed' | 'system'>()
  const authMap = new Map<EngineName, EngineAuthStatus>()
  const retained = new Map<string, number>()
  const inflight = new Map<string, Promise<void>>()
  const hasManagedInflight = (engine: EngineName): boolean => [...inflight.keys()].some(key => key.startsWith(`${engine}\u0000`))
  const inflightTmpNames = new Set<string>()
  const listeners = new Set<EngineStatusListener>()
  let scanned = false

  function entryFor(engine: EngineName): EngineLockEntry {
    const entry = platform !== undefined ? lock[engine]?.[platform] : undefined
    if (entry === undefined) {
      throw new EngineError('BAD_REQUEST', `${engine} is not available for platform ${platformLabel}`)
    }
    return entry
  }

  function engineDir(engine: EngineName): string {
    return join(enginesRoot, engine)
  }

  function versionDir(engine: EngineName, version: string): string {
    return join(engineDir(engine), version)
  }

  function binPathFor(engine: EngineName, version: string, entry: EngineLockEntry): string {
    return join(versionDir(engine, version), ...entry.bin.split('/'))
  }

  function withAuth(engine: EngineName, base: EngineStatus): EngineStatus {
    const auth = authMap.get(engine)
    return auth !== undefined ? { ...base, auth: { ...auth } } : { ...base }
  }

  function statusMap(): EngineStatusMap {
    const map: Partial<Record<EngineName, EngineStatus>> = {}
    for (const engine of ENGINE_NAMES) {
      map[engine] = withAuth(engine, states.get(engine) ?? { status: 'missing' })
    }
    return map as EngineStatusMap
  }

  function statusOf(engine: EngineName): EngineStatus {
    return withAuth(engine, states.get(engine) ?? { status: 'missing' })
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

  function setStatus(engine: EngineName, status: EngineStatus): void {
    const previous = states.get(engine)
    if (previous !== undefined && JSON.stringify(previous) === JSON.stringify(status)) return
    states.set(engine, { ...status })
    notify()
  }

  function setSystemStatus(engine: EngineName, status: EngineStatus, binPath?: string): void {
    if (activeSources.get(engine) === 'managed' || hasManagedInflight(engine)) return
    const previous = states.get(engine)
    const prevBin = activeBins.get(engine)
    if (status.status === 'missing') {
      activeBins.delete(engine)
      activeSources.delete(engine)
    } else if (binPath !== undefined && status.activeVersion !== undefined) {
      activeBins.set(engine, { version: status.activeVersion, binPath })
      activeSources.set(engine, 'system')
    }
    const nextBin = activeBins.get(engine)
    const statusChanged = previous === undefined || JSON.stringify(previous) !== JSON.stringify(status)
    const binChanged = JSON.stringify(prevBin) !== JSON.stringify(nextBin)
    states.set(engine, { ...status })
    if (statusChanged || binChanged) notify()
  }

  function setAuthStatuses(map: Partial<Record<EngineName, EngineAuthStatus>>): void {
    let changed = false
    for (const engine of ENGINE_NAMES) {
      if (!Object.prototype.hasOwnProperty.call(map, engine)) continue
      const next = map[engine]
      if (next === undefined) continue
      const prev = authMap.get(engine)
      if (prev !== undefined && JSON.stringify(prev) === JSON.stringify(next)) continue
      authMap.set(engine, { ...next })
      changed = true
    }
    if (changed) notify()
  }

  async function syncManagedBinSymlink(engine: EngineName, targetBinPath: string | null): Promise<void> {
    await syncManagedBinLink({
      binRoot,
      engine,
      targetOs,
      targetBinPath,
      warn: msg => logger.warn(msg),
    })
  }

  async function readVersionMeta(
    engine: EngineName,
    version: string,
  ): Promise<{ version: string; bin: string } | null> {
    const raw = await readJsonSafe(join(versionDir(engine, version), TARGET_META_FILE))
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    if (record.version !== version || typeof record.bin !== 'string' || !isSafeRelativeBin(record.bin)) {
      return null
    }
    return { version: record.version, bin: record.bin }
  }

  async function readActiveTarget(engine: EngineName): Promise<EngineLockEntry | null> {
    const raw = await readJsonSafe(join(engineDir(engine), ACTIVE_TARGET_FILE))
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    const record = raw as Record<string, unknown>
    if (allowTestUrls) {
      const entry = record.entry as EngineLockEntry | undefined
      if (
        entry !== undefined &&
        typeof entry.version === 'string' &&
        record.version === entry.version &&
        typeof entry.bin === 'string' &&
        isSafeRelativeBin(entry.bin)
      ) {
        return entry
      }
      return null
    }
    const parsed = engineLockEntrySchema.safeParse(record.entry)
    if (!parsed.success) return null
    if (record.version !== parsed.data.version || !isSafeRelativeBin(parsed.data.bin)) return null
    return parsed.data
  }

  async function readInstalledVersion(
    engine: EngineName,
    version: string,
    activeTarget?: EngineLockEntry | null,
  ): Promise<string | null> {
    if (!VERSION_PATTERN.test(version)) return null
    const meta = await readVersionMeta(engine, version)
    const relBin =
      meta?.bin ??
      (activeTarget !== undefined && activeTarget !== null && activeTarget.version === version
        ? activeTarget.bin
        : platform !== undefined
          ? lock[engine]?.[platform]?.bin
          : undefined)
    if (relBin === undefined || !isSafeRelativeBin(relBin)) return null
    const binPath = join(versionDir(engine, version), ...relBin.split('/'))
    return (await isExecutableFile(binPath, targetOs)) ? binPath : null
  }

  async function listInstalledVersions(
    engine: EngineName,
    activeTarget: EngineLockEntry | null,
  ): Promise<Array<{ version: string; binPath: string }>> {
    const dir = engineDir(engine)
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const versions: Array<{ version: string; binPath: string }> = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!VERSION_PATTERN.test(entry.name)) continue
      const binPath = await readInstalledVersion(engine, entry.name, activeTarget)
      if (binPath !== null) versions.push({ version: entry.name, binPath })
    }
    versions.sort((left, right) => compareVersions(left.version, right.version))
    return versions
  }

  async function scanEngine(engine: EngineName): Promise<void> {
    const activeTarget = await readActiveTarget(engine)
    const versions = await listInstalledVersions(engine, activeTarget)
    const targetVer = activeTarget?.version
    const locked = platform !== undefined ? lock[engine]?.[platform]?.version : undefined
    const active =
      (targetVer !== undefined ? versions.find(v => v.version === targetVer) : undefined) ??
      (locked !== undefined ? versions.find(v => v.version === locked) : undefined) ??
      versions[0]
    if (active === undefined) {
      if (activeSources.get(engine) === 'system') return
      activeBins.delete(engine)
      activeSources.delete(engine)
      await syncManagedBinSymlink(engine, null)
      setStatus(engine, { status: 'missing' })
      return
    }
    activeBins.set(engine, active)
    activeSources.set(engine, 'managed')
    await syncManagedBinSymlink(engine, active.binPath)
    setStatus(engine, { status: 'ready', activeVersion: active.version })
  }

  async function scan(): Promise<void> {
    if (scanned) return
    scanned = true
    for (const engine of ENGINE_NAMES) {
      try {
        await scanEngine(engine)
      } catch (error) {
        logger.warn(`engine scan failed for ${engine}: ${describeError(error)}`)
      }
    }
  }

  async function mergedProxyEnv(): Promise<Readonly<Record<string, string | undefined>>> {
    if (options.getProxyEnv === undefined) return process.env
    try {
      const fromShell = await options.getProxyEnv()
      return { ...process.env, ...fromShell }
    } catch {
      return process.env
    }
  }

  async function performInstall(
    engine: EngineName,
    entry: EngineLockEntry,
    customTarget: boolean,
  ): Promise<void> {
    const version = entry.version
    const dir = engineDir(engine)
    const finalDir = versionDir(engine, version)
    const suffix = `${process.pid}-${randomBytes(6).toString('hex')}`
    const isNpmPackage = entry.installKind === 'npm-package'
    const tmpName = isNpmPackage ? `.staging-${version}-${suffix}` : `${version}.tmp-${suffix}`
    const tmpDir = join(dir, tmpName)
    const tmpTgz = join(dir, `${tmpName}.tgz`)
    const expectedIntegrity = decodeIntegrity(entry.integrity)
    const previous = states.get(engine)
    inflightTmpNames.add(tmpName)
    if (!isNpmPackage) inflightTmpNames.add(`${tmpName}.tgz`)

    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const proxyEnv = await mergedProxyEnv()
      const tmpBinPath = join(tmpDir, ...entry.bin.split('/'))
      if (isNpmPackage) {
        const packageName = entry.npmPackage ?? getAgentPlugin(engine).lifecycle.npmPackage?.packageName
        if (packageName === undefined) {
          throw new EngineError('INTERNAL', `missing npmPackage metadata for ${engine}`)
        }
        setStatus(engine, {
          status: 'installing',
          targetVersion: version,
          ...(previous?.activeVersion !== undefined ? { activeVersion: previous.activeVersion } : {}),
          progress: 0.25,
        })
        await npmInstallImpl({
          stagingDir: tmpDir,
          packageName,
          version,
          proxyEnv,
          timeoutMs: Math.min(downloadTimeoutMs, DEFAULT_NPM_INSTALL_TIMEOUT_MS),
        })
      } else {
        await downloadEngineTarball({
          engine,
          entry,
          destPath: tmpTgz,
          expectedIntegrity,
          downloadTimeoutMs,
          maxDownloadFactor,
          allowTestUrls,
          proxyEnv,
          onProgress: progress => {
            setStatus(engine, {
              status: 'installing',
              targetVersion: version,
              ...(previous?.activeVersion !== undefined ? { activeVersion: previous.activeVersion } : {}),
              progress: Math.max(0, Math.min(1, progress)),
            })
          },
          createError: (code, msg) => new EngineError(code, msg),
        })
        setStatus(engine, {
          status: 'installing',
          targetVersion: version,
          ...(previous?.activeVersion !== undefined ? { activeVersion: previous.activeVersion } : {}),
          progress: 0.95,
        })
        if (isStandaloneExecutableUrl(entry.tarballUrl)) {
          await mkdir(dirname(tmpBinPath), { recursive: true, mode: 0o700 })
          await rename(tmpTgz, tmpBinPath)
          if (targetOs !== 'win32') await chmod(tmpBinPath, 0o755)
        } else {
          await extractTarGzStrict({
            archive: tmpTgz,
            destDir: tmpDir,
            limits: {
              maxTotalBytes: Math.max(entry.unpackedSize * 2, MIN_DOWNLOAD_LIMIT),
              maxEntries: 100_000,
              maxFileBytes: Math.max(entry.unpackedSize * 2, MIN_DOWNLOAD_LIMIT),
            },
          })
        }
      }

      await clearMacosQuarantine(tmpBinPath)
      if (!(await isExecutableFile(tmpBinPath, targetOs))) {
        throw new EngineError(
          'INTERNAL',
          `engine archive does not contain an executable ${entry.bin}`,
        )
      }
      await writeJsonAtomic(join(tmpDir, TARGET_META_FILE), { version, bin: entry.bin })

      await rm(finalDir, { recursive: true, force: true })
      await rename(tmpDir, finalDir)

      const finalBinPath = binPathFor(engine, version, entry)
      await clearMacosQuarantine(finalBinPath)
      if (!(await isExecutableFile(finalBinPath, targetOs))) {
        await rm(finalDir, { recursive: true, force: true })
        throw new EngineError('INTERNAL', `published engine ${engine} ${version} is not executable`)
      }

      if (customTarget) {
        await writeJsonAtomic(join(dir, ACTIVE_TARGET_FILE), { version, entry })
      } else {
        await rm(join(dir, ACTIVE_TARGET_FILE), { force: true }).catch(() => undefined)
      }
      activeBins.set(engine, { version, binPath: finalBinPath })
      activeSources.set(engine, 'managed')
      await syncManagedBinSymlink(engine, finalBinPath)
      setStatus(engine, { status: 'ready', activeVersion: version })
      logger.info(`engine ${engine} ${version} installed (${finalBinPath})`)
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

  async function ensure(
    engine: EngineName,
    version: string,
    lockEntry?: EngineLockEntry,
  ): Promise<'accepted'> {
    if (!scanned) await scan()
    let entry: EngineLockEntry
    let customTarget = false
    if (lockEntry !== undefined) {
      if (platform === undefined) {
        throw new EngineError('BAD_REQUEST', `${engine} is not available for platform ${platformLabel}`)
      }
      entry = validateCustomEngineLockEntry({
        engine,
        version,
        lockEntry,
        platform,
        allowTestUrls,
        lock,
      })
      customTarget = true
    } else {
      entry = entryFor(engine)
      if (entry.version !== version) {
        throw new EngineError(
          'BAD_REQUEST',
          `${engine} version ${version} does not match locked ${entry.version}`,
        )
      }
    }

    const existingBin = await readInstalledVersion(engine, version, entry)
    if (existingBin !== null) {
      const dir = engineDir(engine)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      if (customTarget) {
        await writeJsonAtomic(join(dir, ACTIVE_TARGET_FILE), { version, entry })
      } else {
        await rm(join(dir, ACTIVE_TARGET_FILE), { force: true }).catch(() => undefined)
      }
      activeBins.set(engine, { version, binPath: existingBin })
      activeSources.set(engine, 'managed')
      await syncManagedBinSymlink(engine, existingBin)
      setStatus(engine, { status: 'ready', activeVersion: version })
      return 'accepted'
    }

    const key = `${engine}\u0000${version}`
    if (inflight.has(key)) return 'accepted'

    const previous = states.get(engine)
    setStatus(engine, {
      status: 'installing',
      ...(previous?.activeVersion !== undefined ? { activeVersion: previous.activeVersion } : {}),
      targetVersion: version,
      progress: 0,
    })

    const task = performInstall(engine, entry, customTarget)
      .catch(() => {
        // 失败状态已由 performInstall 上报；ensure 的调用方只收 accepted。
      })
      .finally(() => {
        inflight.delete(key)
      })
    inflight.set(key, task)
    return 'accepted'
  }

  function installed(engine: EngineName): { version: string; binPath: string } | null {
    const entry = activeBins.get(engine)
    return entry === undefined ? null : { ...entry }
  }

  function managedBinDir(): string {
    return binRoot
  }

  function retainKey(engine: EngineName, version: string): string {
    return `${engine}\u0000${version}`
  }

  function retain(engine: EngineName, version: string): void {
    const key = retainKey(engine, version)
    retained.set(key, (retained.get(key) ?? 0) + 1)
  }

  function release(engine: EngineName, version: string): void {
    const key = retainKey(engine, version)
    const count = retained.get(key) ?? 0
    if (count <= 1) retained.delete(key)
    else retained.set(key, count - 1)
  }

  async function gc(): Promise<void> {
    for (const engine of ENGINE_NAMES) {
      const dir = engineDir(engine)
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      const keep = new Set<string>()
      const locked = platform !== undefined ? lock[engine]?.[platform]?.version : undefined
      if (locked !== undefined) keep.add(locked)
      const active = activeBins.get(engine)?.version
      if (active !== undefined) keep.add(active)
      const activeTarget = await readActiveTarget(engine)
      if (activeTarget !== null) keep.add(activeTarget.version)
      for (const key of retained.keys()) {
        const prefix = `${engine}\u0000`
        if (key.startsWith(prefix)) keep.add(key.slice(prefix.length))
      }

      for (const entry of entries) {
        if (entry.name === ACTIVE_TARGET_FILE) continue
        if (inflightTmpNames.has(entry.name)) continue
        if (entry.isDirectory() && keep.has(entry.name)) continue
        const target = join(dir, entry.name)
        await rm(target, { recursive: true, force: true }).catch(error => {
          logger.warn(`engine gc failed to remove ${target}: ${describeError(error)}`)
        })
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
    return () => {
      listeners.delete(listener)
    }
  }

  return {
    status: statusMap,
    statusOf,
    setSystemStatus,
    setAuthStatuses,
    ensure,
    installed,
    managedBinDir,
    scan,
    retain,
    release,
    gc,
    waitForIdle,
    onChange,
  }
}
