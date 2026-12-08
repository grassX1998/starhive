import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  type WriteStream,
} from 'node:fs'
import { join } from 'node:path'

import {
  computeFileSha256Hex,
  extractBundleTarGzStrict,
  loadDesktopBundleTrust,
  sha256HexMatches,
  verifySignedBundleManifest,
  type DesktopBundleManifest,
  type DesktopBundleTrustConfig,
} from './bundleCrypto.js'
export { loadDesktopBundleTrust, type DesktopBundleTrustConfig }
import {
  DEFAULT_DESKTOP_RELEASE_OWNER,
  DEFAULT_DESKTOP_RELEASE_REPO,
} from './macSelfUpdater.js'
import type { DesktopUpdateState } from './types.js'
import {
  DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
  DEFAULT_MANIFEST_MAX_BYTES,
  DEFAULT_MANIFEST_MAX_RETRIES,
  DEFAULT_MANIFEST_RETRY_DELAY_MS,
  DEFAULT_MANIFEST_TIMEOUT_MS,
  compareSemverStrict,
  fetchWithTimeout,
  fetchWithTimeoutAndRetry,
  formatDesktopNetworkError,
  readBoundedResponseBytes,
  streamResponseToFile,
} from './updateUtils.js'

export interface DesktopRuntimePaths {
  /** 当前生效的业务版本号（热更后为热更包版本，否则等于壳版本）。 */
  version: string
  /** 当前 Electron 安装包壳版本号。 */
  shellVersion: string
  /** 当前生效的静态 Web SPA 目录。 */
  webDir: string
  /** 当前生效的纯 JS `desktop-host.mjs` 绝对路径。 */
  hostScriptPath: string
  /** 当前运行时来源：`builtin` 为安装包内置，`bundle` 为热更新槽位。 */
  source: 'builtin' | 'bundle'
}

interface BundleStateFile {
  schemaVersion: 1
  activeVersion?: string
  pendingVersion?: string
  previousVersion?: string
  badVersions: string[]
}

interface BundleMetaFile {
  version: string
  sha256: string
  signerFingerprint: string
  installedAt: string
}

export interface DesktopBundleManagerOptions {
  resourcesDir: string
  userDataDir: string
  shellVersion: string
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmpPath, filePath)
}

/**
 * 桌面客户端热更新槽位管理器：
 * - 负责 `userData/bundles/` 状态持久化、版本解析、坏版本隔离、启动自愈回滚与旧版清理；
 * - 仅当热更包版本严格高于内置壳版本、未在坏版本黑名单中且产物完整时才会激活。
 */
export class DesktopBundleManager {
  private readonly bundlesDir: string
  private readonly versionsDir: string
  private readonly statePath: string
  private readonly shellVersion: string
  private readonly builtinWebDir: string
  private readonly builtinHostScriptPath: string
  private state: BundleStateFile

  constructor(options: DesktopBundleManagerOptions) {
    this.bundlesDir = join(options.userDataDir, 'bundles')
    this.versionsDir = join(this.bundlesDir, 'versions')
    this.statePath = join(this.bundlesDir, 'state.json')
    this.shellVersion = options.shellVersion
    this.builtinWebDir = join(options.resourcesDir, 'web')
    this.builtinHostScriptPath = join(options.resourcesDir, 'host', 'desktop-host.mjs')
    this.state = this.loadState()
  }

  private loadState(): BundleStateFile {
    if (!existsSync(this.statePath)) {
      return { schemaVersion: 1, badVersions: [] }
    }
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<BundleStateFile>
      return {
        schemaVersion: 1,
        ...(typeof parsed.activeVersion === 'string' ? { activeVersion: parsed.activeVersion } : {}),
        ...(typeof parsed.pendingVersion === 'string'
          ? { pendingVersion: parsed.pendingVersion }
          : {}),
        ...(typeof parsed.previousVersion === 'string'
          ? { previousVersion: parsed.previousVersion }
          : {}),
        badVersions: Array.isArray(parsed.badVersions)
          ? parsed.badVersions.filter((v): v is string => typeof v === 'string')
          : [],
      }
    } catch {
      return { schemaVersion: 1, badVersions: [] }
    }
  }

  private saveState(): void {
    mkdirSync(this.bundlesDir, { recursive: true, mode: 0o700 })
    atomicWriteJson(this.statePath, this.state)
  }

  getBuiltinRuntime(): DesktopRuntimePaths {
    return {
      version: this.shellVersion,
      shellVersion: this.shellVersion,
      webDir: this.builtinWebDir,
      hostScriptPath: this.builtinHostScriptPath,
      source: 'builtin',
    }
  }

  getVersionDir(version: string): string {
    return join(this.versionsDir, version)
  }

  private resolveBundleRuntimeIfValid(version: string | undefined): DesktopRuntimePaths | null {
    if (version === undefined) return null
    if (this.state.badVersions.includes(version)) return null
    // 若用户已覆盖安装更新的完整 Electron 壳，或版本号非法，则不再沿用热更包。
    const cmp = compareSemverStrict(version, this.shellVersion)
    if (cmp === null || cmp <= 0) return null
    const dir = this.getVersionDir(version)
    const webDir = join(dir, 'web')
    const hostScriptPath = join(dir, 'host', 'desktop-host.mjs')
    if (!existsSync(join(webDir, 'index.html')) || !existsSync(hostScriptPath)) {
      return null
    }
    return {
      version,
      shellVersion: this.shellVersion,
      webDir,
      hostScriptPath,
      source: 'bundle',
    }
  }

  /** 是否存在尚未通过稳定观察窗口确认的待确认热更新版本。 */
  hasPendingBundle(): boolean {
    return (
      this.state.pendingVersion !== undefined &&
      this.state.pendingVersion === this.state.activeVersion
    )
  }

  /** 启动时解析运行时：若检测到上次切入的新热更包未完成健康确认（崩溃/异常退出），自动回滚并拉黑。 */
  resolveStartupRuntime(): DesktopRuntimePaths {
    if (
      this.state.pendingVersion !== undefined &&
      this.state.pendingVersion === this.state.activeVersion
    ) {
      return this.rollbackActiveBundle()
    }
    return this.getActiveRuntime()
  }

  getActiveRuntime(): DesktopRuntimePaths {
    return this.resolveBundleRuntimeIfValid(this.state.activeVersion) ?? this.getBuiltinRuntime()
  }

  isBadVersion(version: string): boolean {
    return this.state.badVersions.includes(version)
  }

  hasVerifiedStagedBundle(version: string, expectedSha256: string): boolean {
    const dir = this.getVersionDir(version)
    const metaPath = join(dir, 'bundle-meta.json')
    if (
      !existsSync(join(dir, 'web', 'index.html')) ||
      !existsSync(join(dir, 'host', 'desktop-host.mjs')) ||
      !existsSync(metaPath)
    ) {
      return false
    }
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<BundleMetaFile>
      return meta.version === version && typeof meta.sha256 === 'string' && sha256HexMatches(meta.sha256, expectedSha256)
    } catch {
      return false
    }
  }

  /** 安全解包已验签的 `.tgz` 到 `versions/<version>` 并校验关键入口文件齐全。 */
  async stageVerifiedBundle(
    version: string,
    tgzPath: string,
    meta: { sha256: string; signerFingerprint: string },
  ): Promise<string> {
    mkdirSync(this.versionsDir, { recursive: true, mode: 0o700 })
    const destDir = this.getVersionDir(version)
    await extractBundleTarGzStrict(tgzPath, destDir)

    const webIndex = join(destDir, 'web', 'index.html')
    const hostEntry = join(destDir, 'host', 'desktop-host.mjs')
    if (!existsSync(webIndex) || !existsSync(hostEntry)) {
      rmSync(destDir, { recursive: true, force: true })
      throw new Error('热更新包缺少 web/index.html 或 host/desktop-host.mjs，已中止激活')
    }
    const metaDoc: BundleMetaFile = {
      version,
      sha256: meta.sha256,
      signerFingerprint: meta.signerFingerprint,
      installedAt: new Date().toISOString(),
    }
    atomicWriteJson(join(destDir, 'bundle-meta.json'), metaDoc)
    return destDir
  }

  /** 将目标版本标记为激活且待健康确认（pendingVersion），返回新的运行时路径。 */
  beginActivateBundle(version: string): DesktopRuntimePaths {
    const nextRuntime = this.resolveBundleRuntimeIfValid(version)
    if (nextRuntime === null) {
      throw new Error(`热更新版本 v${version} 不可激活或已损坏`)
    }
    const prev = this.getActiveRuntime()
    const cmp = compareSemverStrict(version, prev.version)
    if (cmp === null || cmp <= 0) {
      throw new Error(`热更新版本 v${version} 不高于当前运行版本 v${prev.version}，已拒绝降级激活`)
    }
    const nextState: BundleStateFile = {
      schemaVersion: 1,
      activeVersion: version,
      pendingVersion: version,
      ...(prev.source === 'bundle' && prev.version !== version
        ? { previousVersion: prev.version }
        : {}),
      badVersions: this.state.badVersions.filter(v => v !== version),
    }
    this.state = nextState
    this.saveState()
    return nextRuntime
  }

  /** 标记当前激活的热更新包已健康运行，并清理多余旧版本目录。 */
  confirmActiveBundle(): void {
    if (this.state.pendingVersion !== undefined) {
      delete this.state.pendingVersion
      this.saveState()
    }
    this.pruneOldVersions()
  }

  /**
   * 当前激活热更包启动失败或短时间崩溃时调用：拉黑坏版本并回滚到上一健康版本或内置基线。
   * 当传入 `expectedVersion` 且该版本已非当前激活/待确认版本时幂等返回 `null`，防止并发双重回滚误拉黑健康旧版。
   */
  rollbackActiveBundle(): DesktopRuntimePaths
  rollbackActiveBundle(expectedVersion: string): DesktopRuntimePaths | null
  rollbackActiveBundle(expectedVersion?: string): DesktopRuntimePaths | null {
    const bad = this.state.activeVersion ?? this.state.pendingVersion
    if (
      expectedVersion !== undefined &&
      this.state.activeVersion !== expectedVersion &&
      this.state.pendingVersion !== expectedVersion
    ) {
      return null
    }
    if (bad !== undefined && !this.state.badVersions.includes(bad)) {
      this.state.badVersions.push(bad)
    }
    const candidatePrev = this.state.previousVersion
    delete this.state.pendingVersion
    delete this.state.previousVersion
    if (candidatePrev !== undefined && this.resolveBundleRuntimeIfValid(candidatePrev) !== null) {
      this.state.activeVersion = candidatePrev
    } else {
      delete this.state.activeVersion
    }
    this.saveState()
    return this.getActiveRuntime()
  }

  private pruneOldVersions(): void {
    if (!existsSync(this.versionsDir)) return
    const keep = new Set<string>()
    if (this.state.activeVersion !== undefined) keep.add(this.state.activeVersion)
    if (this.state.previousVersion !== undefined) keep.add(this.state.previousVersion)
    let entries: string[]
    try {
      entries = readdirSync(this.versionsDir)
    } catch {
      return
    }
    for (const entry of entries) {
      if (keep.has(entry) || entry.startsWith('.staging-')) continue
      try {
        rmSync(join(this.versionsDir, entry), { recursive: true, force: true })
      } catch {
        // 忽略 Windows 文件锁（EBUSY/EPERM）等瞬时清理异常，绝不因清理旧版触发回滚或拉黑新版。
      }
    }
  }
}

export type BundleCheckOutcome =
  | { kind: 'up-to-date' }
  | { kind: 'downloaded'; version: string }
  | { kind: 'requires-shell-update'; version: string; reason: string }
  | { kind: 'unavailable' }
  | { kind: 'error'; error: string }

export interface DesktopBundleUpdaterOptions {
  bundleManager: DesktopBundleManager
  trustedPublicKeys: readonly string[]
  shellApiVersion: number
  userDataDir: string
  owner?: string
  repo?: string
  onStateChange: (state: DesktopUpdateState) => void
  onApplyHotBundle: (runtime: DesktopRuntimePaths) => Promise<void>
  fetchImpl?: typeof fetch
  /** 返回当前实际出网方式标签（发布源代理 / 系统代理 / 直连），用于中文错误诊断。 */
  describeRoute?: () => string
  manifestTimeoutMs?: number
  manifestMaxRetries?: number
  manifestRetryDelayMs?: number
  downloadIdleTimeoutMs?: number
  manifestMaxBytes?: number
  createWriter?: (filePath: string) => WriteStream
}

export interface DesktopBundleUpdaterController {
  readonly trustedPublicKeys: readonly string[]
  getState(): DesktopUpdateState
  hasDownloadedUpdate(): boolean
  checkAndDownload(): Promise<BundleCheckOutcome>
  applyDownloadedBundle(): Promise<void>
}

/**
 * 桌面客户端纯 JS 热更新控制器：
 * - 拉取 `latest-desktop-bundle.json` + `.sig` 并严格 Ed25519 验签；
 * - 若 `shellApiVersion` / `minShellVersion` 不兼容当前壳，返回 `requires-shell-update` 交由上层走整包更新；
 * - 否则流式下载 `.tgz`、校验大小与 SHA-256 并安全解包，应用后保留 `pendingVersion` 待上层稳定窗口确认。
 */
export function createDesktopBundleUpdater(
  options: DesktopBundleUpdaterOptions,
): DesktopBundleUpdaterController {
  const owner = options.owner ?? DEFAULT_DESKTOP_RELEASE_OWNER
  const repo = options.repo ?? DEFAULT_DESKTOP_RELEASE_REPO
  const fetchFn = options.fetchImpl ?? fetch
  const manifestTimeoutMs = options.manifestTimeoutMs ?? DEFAULT_MANIFEST_TIMEOUT_MS
  const manifestMaxRetries =
    options.manifestMaxRetries ?? (options.fetchImpl !== undefined && options.describeRoute === undefined ? 0 : DEFAULT_MANIFEST_MAX_RETRIES)
  const manifestRetryDelayMs = options.manifestRetryDelayMs ?? DEFAULT_MANIFEST_RETRY_DELAY_MS
  const downloadIdleTimeoutMs = options.downloadIdleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS
  const manifestMaxBytes = options.manifestMaxBytes ?? DEFAULT_MANIFEST_MAX_BYTES
  const downloadsDir = join(options.userDataDir, 'bundles', 'downloads')

  let state: DesktopUpdateState = { status: 'idle' }
  let pendingManifest: DesktopBundleManifest | null = null
  let inFlightCheck: Promise<BundleCheckOutcome> | null = null
  let applying = false

  const updateState = (next: DesktopUpdateState): DesktopUpdateState => {
    state = next
    options.onStateChange(next)
    return next
  }

  const downloadTgzAndVerify = async (manifest: DesktopBundleManifest): Promise<string> => {
    mkdirSync(downloadsDir, { recursive: true, mode: 0o700 })
    const tgzPath = join(downloadsDir, manifest.artifactFile)
    if (existsSync(tgzPath)) {
      const existingSha = await computeFileSha256Hex(tgzPath).catch(() => '')
      if (sha256HexMatches(existingSha, manifest.sha256)) {
        return tgzPath
      }
      rmSync(tgzPath, { force: true })
    }

    const downloadUrl = `https://github.com/${owner}/${repo}/releases/download/v${encodeURIComponent(manifest.version)}/${encodeURIComponent(manifest.artifactFile)}`
    const activeVer = options.bundleManager.getActiveRuntime().version
    const res = await fetchWithTimeout(
      fetchFn,
      downloadUrl,
      {
        redirect: 'follow',
        headers: { 'user-agent': `Starhive-Desktop/${activeVer}` },
      },
      downloadIdleTimeoutMs,
      '下载热更新包',
    )
    if (!res.ok || res.body === null) {
      throw new Error(`下载热更新包失败（HTTP ${String(res.status)}）`)
    }

    const partPath = `${tgzPath}.part.${process.pid}.${Date.now()}`
    let lastPercent = -1
    const downloadedBytes = await streamResponseToFile({
      res,
      partPath,
      maxBytes: manifest.sizeBytes,
      idleTimeoutMs: downloadIdleTimeoutMs,
      progressTotalBytes: manifest.sizeBytes,
      ...(options.createWriter !== undefined ? { createWriter: options.createWriter } : {}),
      onProgress: (downloaded, total) => {
        if (total > 0) {
          const percent = Math.min(99, Math.round((downloaded / total) * 100))
          if (percent !== lastPercent) {
            lastPercent = percent
            updateState({
              status: 'downloading',
              version: manifest.version,
              progress: percent,
              mode: 'hot',
            })
          }
        }
      },
    })

    if (downloadedBytes !== manifest.sizeBytes) {
      rmSync(partPath, { force: true })
      throw new Error(
        `热更新包下载字节数不匹配（期望 ${String(manifest.sizeBytes)}，实际 ${String(downloadedBytes)}），已中止安装`,
      )
    }

    const actualSha = await computeFileSha256Hex(partPath)
    if (!sha256HexMatches(actualSha, manifest.sha256)) {
      rmSync(partPath, { force: true })
      throw new Error('热更新包 SHA-256 校验失败，已中止安装')
    }
    renameSync(partPath, tgzPath)
    return tgzPath
  }

  const runCheck = async (): Promise<BundleCheckOutcome> => {
    if (options.trustedPublicKeys.length === 0) {
      return { kind: 'unavailable' }
    }
    try {
      updateState({ status: 'checking' })
      const base = `https://github.com/${owner}/${repo}/releases/latest/download`
      const headers = {
        'user-agent': `Starhive-Desktop/${options.bundleManager.getActiveRuntime().version}`,
      }
      const retryOpts = {
        maxRetries: manifestMaxRetries,
        retryDelayMs: manifestRetryDelayMs,
        ...(options.describeRoute !== undefined ? { describeRoute: options.describeRoute } : {}),
      }
      const [manifestRes, sigRes] = await Promise.all([
        fetchWithTimeoutAndRetry(
          fetchFn,
          `${base}/latest-desktop-bundle.json`,
          { redirect: 'follow', headers },
          manifestTimeoutMs,
          '获取热更新清单',
          retryOpts,
        ),
        fetchWithTimeoutAndRetry(
          fetchFn,
          `${base}/latest-desktop-bundle.json.sig`,
          { redirect: 'follow', headers },
          manifestTimeoutMs,
          '获取热更新签名',
          retryOpts,
        ),
      ])
      // 区分清单 404 与签名 404：若清单存在但 .sig 为 404，绝不可返回 unavailable 降级！
      if (manifestRes.status === 404) {
        return { kind: 'unavailable' }
      }
      if (sigRes.status === 404) {
        const msg = '热更新清单签名文件缺失（HTTP 404），已拒绝降级更新'
        updateState({ status: 'error', error: msg })
        return { kind: 'error', error: msg }
      }
      if (!manifestRes.ok || !sigRes.ok) {
        const msg = `获取热更新清单失败（HTTP ${String(manifestRes.status)}/${String(sigRes.status)}）`
        updateState({ status: 'error', error: msg })
        return { kind: 'error', error: msg }
      }

      const [manifestBytes, sigBytes] = await Promise.all([
        readBoundedResponseBytes(manifestRes, manifestMaxBytes, manifestTimeoutMs, '热更新清单'),
        readBoundedResponseBytes(sigRes, manifestMaxBytes, manifestTimeoutMs, '热更新签名'),
      ])
      const sigText = Buffer.from(sigBytes).toString('utf8').trim()
      const verified = verifySignedBundleManifest(
        manifestBytes,
        sigText,
        options.trustedPublicKeys,
      )
      if (!verified.ok) {
        updateState({ status: 'error', error: verified.error })
        return { kind: 'error', error: verified.error }
      }

      const { manifest, signerFingerprint } = verified
      const activeRuntime = options.bundleManager.getActiveRuntime()

      const minShellCmp = compareSemverStrict(activeRuntime.shellVersion, manifest.minShellVersion)
      const versionCmp = compareSemverStrict(manifest.version, activeRuntime.version)
      if (minShellCmp === null || versionCmp === null) {
        const msg = `热更新版本号非法（manifest=${manifest.version}, minShell=${manifest.minShellVersion}, current=${activeRuntime.version}）`
        updateState({ status: 'error', error: msg })
        return { kind: 'error', error: msg }
      }

      if (manifest.shellApiVersion !== options.shellApiVersion || minShellCmp < 0) {
        pendingManifest = null
        return {
          kind: 'requires-shell-update',
          version: manifest.version,
          reason: `需要更新客户端宿主（要求 shellApiVersion=${String(manifest.shellApiVersion)}, minShellVersion=${manifest.minShellVersion}）`,
        }
      }

      if (versionCmp <= 0) {
        pendingManifest = null
        updateState({ status: 'idle' })
        return { kind: 'up-to-date' }
      }

      if (options.bundleManager.isBadVersion(manifest.version)) {
        pendingManifest = null
        return {
          kind: 'requires-shell-update',
          version: manifest.version,
          reason: `热更新版本 v${manifest.version} 此前启动异常已被跳过，转为检查整包更新`,
        }
      }

      updateState({ status: 'available', version: manifest.version, mode: 'hot' })
      updateState({ status: 'downloading', version: manifest.version, progress: 0, mode: 'hot' })

      if (!options.bundleManager.hasVerifiedStagedBundle(manifest.version, manifest.sha256)) {
        const tgzPath = await downloadTgzAndVerify(manifest)
        await options.bundleManager.stageVerifiedBundle(manifest.version, tgzPath, {
          sha256: manifest.sha256,
          signerFingerprint,
        })
        rmSync(tgzPath, { force: true })
      }

      pendingManifest = manifest
      updateState({
        status: 'downloaded',
        version: manifest.version,
        progress: 100,
        mode: 'hot',
      })
      return { kind: 'downloaded', version: manifest.version }
    } catch (error) {
      const msg = formatDesktopNetworkError(error, '检查热更新', options.describeRoute?.())
      updateState({ status: 'error', error: msg })
      return { kind: 'error', error: msg }
    }
  }

  const isPendingManifestNewer = (): boolean => {
    if (pendingManifest === null) return false
    const cmp = compareSemverStrict(pendingManifest.version, options.bundleManager.getActiveRuntime().version)
    return cmp !== null && cmp > 0
  }

  return {
    trustedPublicKeys: options.trustedPublicKeys,
    getState: () => (state.status === 'downloaded' && !isPendingManifestNewer() ? { status: 'idle' } : state),
    hasDownloadedUpdate: () => state.status === 'downloaded' && isPendingManifestNewer(),
    async checkAndDownload(): Promise<BundleCheckOutcome> {
      if (inFlightCheck !== null) return inFlightCheck
      if (state.status === 'downloaded' && pendingManifest !== null) {
        if (!isPendingManifestNewer()) {
          pendingManifest = null
          updateState({ status: 'idle' })
        } else if (options.bundleManager.hasVerifiedStagedBundle(pendingManifest.version, pendingManifest.sha256)) {
          return { kind: 'downloaded', version: pendingManifest.version }
        }
      }
      inFlightCheck = runCheck().finally(() => {
        inFlightCheck = null
      })
      return inFlightCheck
    },
    async applyDownloadedBundle(): Promise<void> {
      if (applying || state.status !== 'downloaded' || pendingManifest === null) return
      if (!isPendingManifestNewer()) {
        pendingManifest = null
        updateState({ status: 'idle' })
        return
      }
      applying = true
      const target = pendingManifest
      try {
        const nextRuntime = options.bundleManager.beginActivateBundle(target.version)
        await options.onApplyHotBundle(nextRuntime)
        // 不在此处立即 confirmActiveBundle()：保留 pendingVersion，待渲染层通过稳定观察窗口后再确认。
        pendingManifest = null
        updateState({ status: 'idle' })
      } catch (error) {
        const rolledBack = options.bundleManager.rollbackActiveBundle(target.version)
        const fallback = rolledBack ?? options.bundleManager.getActiveRuntime()
        pendingManifest = null
        if (rolledBack !== null) {
          await options.onApplyHotBundle(fallback).catch(() => undefined)
        }
        updateState({
          status: 'error',
          error: `热更新激活失败，已自动回滚至 v${fallback.version}：${error instanceof Error ? error.message : String(error)}`,
        })
      } finally {
        applying = false
      }
    },
  }
}
