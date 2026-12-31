import { createHash, randomBytes } from 'node:crypto'
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { unlinkSync } from 'node:fs'

import {
  getCurrentRef,
  isInFlightTxnPhase,
  prepareSwitch,
  readTxn,
  releasesDir,
  sameRelease,
  switchCurrent,
  TxnInProgressError,
  txnPath,
} from '@starhive/launcher/txn'
import {
  artifactKindOfName,
  artifactManifestSchema,
  DEFAULT_ARTIFACT_PLATFORM,
  normalizePlatform,
  type BrokerDirectUpdateBody,
  type BrokerEvtBody,
  type UpdatePhase,
} from '@starhive/protocol'
import { extractTarGzStrict, verifyArtifact } from '@starhive/release'

import type { Credentials } from './enroll.js'
import type { ExecManager } from './exec.js'
import { downloadToFile } from './http.js'
import { silentLogger, type Logger } from './log.js'
import { AutoUpdateGuardStore } from './releases/autoUpdateState.js'
import { fetchBrokerReleaseHttp } from './releases/httpClient.js'
import { isTrustedDirectReleaseTokenUrl } from './releases/httpClientTypes.js'
import type { TerminalManager } from './terminal.js'
import { readTrustKeys } from './trust.js'
import {
  evaluateIncomingUpdateGuard, resolveEffectiveCurrentVersion, verifyPreSwitchConsistency,
  UPDATE_GUARD_REASON_PREFIXES, UpdateGuardError, UpdateInProgressError, UpdateInvalidError, UpdateStepError,
  type UpdateGuardReason, type UpdaterSwitchGuard,
} from './updaterGuard.js'
import {
  DEFAULT_EXIT_CLEANUP_TIMEOUT_MS, DEFAULT_STALE_PREPARED_TXN_MS,
  downloadDirectWithFetchImpl, downloadGatewayWithFetchImpl, notifyLauncherExiting,
  parseCurrentLaunchGen, raceWithAbort, reclaimStalePreparedTxn,
  redactDirectDownloadError, runBoundedCleanup, sleepWithSignal,
} from './updaterTxnRecovery.js'
import { brokerArtifactUrls } from './url.js'
import { getBrokerVersion } from './version.js'

export {
  UPDATE_GUARD_REASON_PREFIXES, UpdateGuardError, UpdateInProgressError, UpdateInvalidError, UpdateStepError,
  type UpdateGuardReason, type UpdaterSwitchGuard,
}

export interface UpdaterTimeouts {
  /** drain 阶段等待进行中 exec 的上限，默认 60s（architecture.md §3）。 */
  drainMs: number
  /** 单个制品下载的总超时上限，默认 5 分钟（避免低速或共享代理大包下载被误杀）。 */
  downloadMs: number
  /** 单个制品下载响应流无数据流动时的空闲超时上限，默认 60s。 */
  downloadIdleMs: number
  pollMs: number; killWaitMs: number; flushMs: number
  /** 单次更新总耗时看门狗上限（默认 downloadMs * 2 + drainMs + 60s），防状态机永久卡死。 */
  watchdogMs?: number
  /** 陈旧 prepared 事务自动回收阈值（默认 15 分钟）。 */
  stalePreparedTxnMs?: number
}

export const DEFAULT_UPDATER_TIMEOUTS: UpdaterTimeouts = {
  drainMs: 60_000, downloadMs: 5 * 60_000, downloadIdleMs: 60_000, pollMs: 25, killWaitMs: 5_000, flushMs: 20,
}

export interface UpdaterSink {
  progress(body: BrokerEvtBody<'update.progress'>): void
  failed(body: BrokerEvtBody<'update.failed'>): void
}

export interface UpdaterHostAgentDrain {
  activeCount(): number
  isBusy?(): boolean
  drainAndFreeze(input: {
    timeoutMs: number
    reason: 'broker_updating'
    signal?: AbortSignal
    onProgress?: (detail: string) => void
  }): Promise<void>
}

export interface UpdaterOptions {
  root: string
  gatewayUrl: string
  credentials: Pick<Credentials, 'deviceId' | 'deviceSecret'>
  send: UpdaterSink
  exec: Pick<ExecManager, 'activeCount' | 'killAll'>
  terminal: Pick<TerminalManager, 'closeAll'>
  /** 可选：Host Agent 排空与断点冻结钩子（与 exec 共享 drainMs 预算）。 */
  hostAgent?: UpdaterHostAgentDrain
  ca?: string
  platform?: string
  getDirectReleaseToken?: () => string | undefined
  getDirectReleaseApiBaseUrl?: () => string | undefined
  getDirectReleaseFallbackProxyUrls?: () => readonly string[] | undefined
  allowInsecureLoopbackDirectToken?: boolean
  timeouts?: Partial<UpdaterTimeouts>
  now?: () => Date
  logger?: Logger
  fetchImpl?: typeof fetch
  /** 可选：当前运行版本号（未传时优先读取合法 SemVer 符号链，兜底 getBrokerVersion()）。 */
  currentVersion?: string | (() => string)
  /** 可选：持久化热切冷却与滑动窗口熔断守卫（未传时默认绑定 `<root>/state/auto-update-state.json`）。 */
  switchGuard?: UpdaterSwitchGuard | null
  /** 可选：热切冷却期毫秒数（默认 60_000）。 */
  switchCooldownMs?: number
  /** 可选：exit(75) 前释放 PeerServer / LocalWeb / ControlServer 监听端口（防 Windows 热切换 EADDRINUSE）。 */
  beforeExit?: () => Promise<void>
  exit?: (code: number) => void
}

export interface StartUpdateInput {
  updateId: string
  version: string
  allowDowngrade?: boolean
  expectedFromVersion?: string
}

export type StartUpdateResult = 'started' | 'duplicate'

export interface StartDirectUpdateOptions {
  deferIfHostBusy?: boolean
  onDeferred?: (reason: string) => void
}

export interface Updater {
  start(input: StartUpdateInput): StartUpdateResult
  /** Zero-Hub 直连更新：直接从给定 URL 下载签名三件套，经相同 Ed25519/SHA-256 验签与热切换流程升级。 */
  startDirect(input: BrokerDirectUpdateBody, opts?: StartDirectUpdateOptions): StartUpdateResult
  isUpdating(): boolean
  activeUpdateId(): string | null
}

interface UpdateState {
  updateId: string; version: string; from: string; fromVersion: string; to: string; phase: UpdatePhase; finished: boolean; hostAgentDrained: boolean
  allowDowngrade?: boolean; direct?: BrokerDirectUpdateBody; deferIfHostBusy?: boolean; onDeferred?: (reason: string) => void
}

/** 版本号进入目录名与 URL，只允许安全字符，杜绝 `..`/路径分隔符。 */
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/

const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

/**
 * broker 端升级执行器。
 *
 * 状态机（update.progress 细化阶段）：
 *   prepared → downloading → verifying → draining → switching → exit(75)
 * 任一阶段失败：清理下载/staging、撤销 prepared 事务、发 update.failed，
 * broker 继续以旧版本服务（不改 current）。
 */
export function createUpdater(options: UpdaterOptions): Updater {
  const logger = options.logger ?? silentLogger
  const timeouts: UpdaterTimeouts = { ...DEFAULT_UPDATER_TIMEOUTS, ...options.timeouts }
  const now = options.now ?? (() => new Date())
  const switchGuard: UpdaterSwitchGuard | null =
    options.switchGuard === undefined ? new AutoUpdateGuardStore({ root: options.root, now }) : options.switchGuard
  const stalePreparedTxnMs = timeouts.stalePreparedTxnMs ?? DEFAULT_STALE_PREPARED_TXN_MS
  const fetchImpl = options.fetchImpl
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const authHeader = `Bearer ${options.credentials.deviceId}.${options.credentials.deviceSecret}`
  const localPlatform =
    options.platform ??
    normalizePlatform(process.platform, process.arch) ??
    DEFAULT_ARTIFACT_PLATFORM

  let current: UpdateState | null = null
  const tryReclaimStalePrepared = (): boolean =>
    reclaimStalePreparedTxn({
      root: options.root,
      staleMs: stalePreparedTxnMs,
      ...(parseCurrentLaunchGen() !== undefined ? { currentLaunchGen: parseCurrentLaunchGen()! } : {}),
      nowMs: now().getTime(),
      logger,
    })
  tryReclaimStalePrepared()

  function progress(state: UpdateState, phase: UpdatePhase, detail?: string): void {
    try {
      options.send.progress({
        updateId: state.updateId,
        phase,
        ...(detail !== undefined ? { detail } : {}),
      })
    } catch (error) {
      logger.warn(`failed to send update.progress: ${describeError(error)}`)
    }
  }

  function downloadsDir(updateId: string): string {
    const digest = createHash('sha256').update(updateId).digest('hex').slice(0, 16)
    return join(options.root, 'state', 'downloads', digest)
  }

  async function cleanupDownloads(state: UpdateState): Promise<void> {
    await runBoundedCleanup(
      `cleanupDownloads(${state.updateId})`,
      () => rm(downloadsDir(state.updateId), { recursive: true, force: true }),
      DEFAULT_EXIT_CLEANUP_TIMEOUT_MS,
      logger,
    )
  }

  /** 失败回退：事务停在 prepared 且 current 未切向目标时删除事务文件，避免误报成功或回滚。 */
  function clearPreparedTxn(state: UpdateState): void {
    try {
      const txn = readTxn(options.root)
      if (txn === null || txn.txnId !== state.updateId || txn.phase !== 'prepared') return
      const currentRef = getCurrentRef(options.root)
      if (currentRef !== null && sameRelease(options.root, currentRef, state.to)) {
        logger.warn(`keeping prepared txn ${state.updateId}: current already points to ${state.to}`)
        return
      }
      unlinkSync(txnPath(options.root))
      logger.info(`cleared prepared update txn ${state.updateId}`)
    } catch (error) {
      logger.warn(`failed to clear prepared txn ${state.updateId}: ${describeError(error)}`)
    }
  }

  async function runBeforeExit(): Promise<void> {
    if (options.beforeExit === undefined) return
    await runBoundedCleanup('beforeExit', options.beforeExit, DEFAULT_EXIT_CLEANUP_TIMEOUT_MS, logger)
  }

  async function fail(state: UpdateState, phase: UpdatePhase, detail: string): Promise<void> {
    if (state.finished) return
    state.finished = true
    logger.warn(`update ${state.updateId} failed during ${phase}: ${detail}`)
    await cleanupDownloads(state)
    clearPreparedTxn(state)
    if (current === state) current = null
    try {
      options.send.failed({ updateId: state.updateId, phase, detail })
    } catch (error) {
      logger.warn(`failed to send update.failed: ${describeError(error)}`)
    }
    if (state.hostAgentDrained) {
      notifyLauncherExiting(1, state.updateId)
      await sleep(timeouts.flushMs)
      await runBeforeExit()
      logger.warn(`update ${state.updateId} failed after irreversible hostAgent drain; exiting 1 for launcher restart`)
      exit(1)
    }
  }

  async function downloadOne(
    url: string,
    dest: string,
    signal: AbortSignal,
    opts?: { direct?: { proxyUrl?: string } },
  ): Promise<void> {
    signal.throwIfAborted()
    if (opts?.direct !== undefined) {
      const token = options.getDirectReleaseToken?.()?.trim()
      const headers: Record<string, string> = {
        'user-agent': 'starhive-broker',
        accept: 'application/octet-stream',
      }
      const allowLoopbackHttp = options.allowInsecureLoopbackDirectToken === true
      if (
        token !== undefined &&
        token !== '' &&
        isTrustedDirectReleaseTokenUrl(url, options.getDirectReleaseApiBaseUrl?.(), { allowLoopbackHttp })
      ) {
        headers.authorization = `Bearer ${token}`
      }
      const proxyUrl = opts.direct.proxyUrl
      const fallbackProxyUrls = options.getDirectReleaseFallbackProxyUrls?.()
      try {
        if (fetchImpl !== undefined) {
          await downloadDirectWithFetchImpl({
            fetchImpl, url, dest, headers, timeoutMs: timeouts.downloadMs, maxBytes: MAX_DOWNLOAD_BYTES, signal,
          })
          return
        }
        const res = await fetchBrokerReleaseHttp({
          url, headers, timeoutMs: timeouts.downloadMs,
          idleTimeoutMs: Math.min(timeouts.downloadIdleMs, timeouts.downloadMs),
          maxRetries: 2, retryDelayMs: 2_000, maxBytes: MAX_DOWNLOAD_BYTES, signal,
          ...(proxyUrl !== undefined && proxyUrl !== '' ? { proxyUrl } : {}),
          ...(fallbackProxyUrls !== undefined && fallbackProxyUrls.length > 0 ? { fallbackProxyUrls } : {}),
        })
        if (res.status < 200 || res.status >= 300) throw new Error(`GET ${url} returned HTTP ${res.status}`)
        signal.throwIfAborted()
        await writeFile(dest, res.body, { mode: 0o600 })
        return
      } catch (error) {
        throw new Error(redactDirectDownloadError(describeError(error), {
          ...(token !== undefined ? { token } : {}),
          ...(proxyUrl !== undefined ? { proxyUrl } : {}),
          ...(fallbackProxyUrls !== undefined ? { fallbackProxyUrls } : {}),
        }))
      }
    }

    const headers: Record<string, string> = { authorization: authHeader }
    if (fetchImpl !== undefined) {
      await downloadGatewayWithFetchImpl({
        fetchImpl, url, dest, headers, timeoutMs: timeouts.downloadMs, maxBytes: MAX_DOWNLOAD_BYTES, signal,
      })
      return
    }
    await downloadToFile(url, dest, {
      headers,
      ...(options.ca !== undefined ? { ca: options.ca } : {}),
      timeoutMs: timeouts.downloadMs,
      maxBytes: MAX_DOWNLOAD_BYTES,
      signal,
    })
  }

  async function downloadArtifacts(state: UpdateState, signal: AbortSignal): Promise<{
    tgzPath: string
    manifestBytes: Buffer
    sig: string
  }> {
    const dir = downloadsDir(state.updateId)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const manifestPath = join(dir, 'artifact.manifest.json')
    const tgzPath = join(dir, 'artifact.tgz')
    const sigPath = join(dir, 'artifact.manifest.sig')

    if (state.direct !== undefined) {
      const directOpts = {
        direct: {
          ...(state.direct.proxyUrl !== undefined ? { proxyUrl: state.direct.proxyUrl } : {}),
        },
      }
      try {
        // 先顺序下载极小的 manifest 与 sig，再下载大体积 tgz，避免三路并发打满低速 DERP 代理。
        await downloadOne(state.direct.manifestUrl, manifestPath, signal, directOpts)
        await downloadOne(state.direct.sigUrl, sigPath, signal, directOpts)
        await downloadOne(state.direct.tgzUrl, tgzPath, signal, directOpts)
      } catch (error) {
        throw new UpdateStepError('downloading', `direct download failed: ${describeError(error)}`)
      }
      const manifestBytes = await readFile(manifestPath)
      const sig = (await readFile(sigPath, 'utf8')).trim()
      return { tgzPath, manifestBytes, sig }
    }

    if (options.gatewayUrl.trim() === '') {
      throw new UpdateStepError('downloading', 'gatewayUrl is not configured; use direct release update')
    }

    // 先取 manifest 定版本，再按 version + platform 取 tgz/sig，避免中途有新制品上传时三件对不上。
    const initial = brokerArtifactUrls(options.gatewayUrl, state.version, localPlatform)
    try {
      await downloadOne(initial.manifest, manifestPath, signal)
    } catch (error) {
      throw new UpdateStepError('downloading', `download failed: ${describeError(error)}`)
    }

    let manifestBytes: Buffer
    try {
      manifestBytes = await readFile(manifestPath)
      const parsed = artifactManifestSchema.safeParse(
        JSON.parse(manifestBytes.toString('utf8')) as unknown,
      )
      if (!parsed.success) {
        throw new UpdateStepError('downloading', 'manifest is not a valid artifact manifest')
      }
      const urls = brokerArtifactUrls(options.gatewayUrl, parsed.data.version, localPlatform)
      await Promise.all([downloadOne(urls.tgz, tgzPath, signal), downloadOne(urls.sig, sigPath, signal)])
    } catch (error) {
      if (error instanceof UpdateStepError) throw error
      throw new UpdateStepError('downloading', `download failed: ${describeError(error)}`)
    }

    const sig = (await readFile(sigPath, 'utf8')).trim()
    return { tgzPath, manifestBytes, sig }
  }

  function artifactRef(version: string): string {
    return `releases/${version}`
  }

  async function verifyAndExtract(
    state: UpdateState,
    downloaded: { tgzPath: string; manifestBytes: Buffer; sig: string },
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted()
    let trustedKeys: string[]
    try {
      trustedKeys = await readTrustKeys(options.root)
    } catch (error) {
      throw new UpdateStepError('verifying', `trust store error: ${describeError(error)}`)
    }
    signal.throwIfAborted()

    const verified = await verifyArtifact({
      tgzPath: downloaded.tgzPath,
      manifestBytes: downloaded.manifestBytes,
      sig: downloaded.sig,
      trustedKeys,
    })
    signal.throwIfAborted()
    if (!verified.ok) throw new UpdateStepError('verifying', `artifact verification failed: ${verified.error.code}: ${verified.error.message}`)
    if (artifactKindOfName(verified.manifest.name) !== 'broker') throw new UpdateStepError('verifying', `manifest kind ${verified.manifest.name} is not a broker artifact`)
    if (verified.manifest.version !== state.version) throw new UpdateStepError('verifying', `manifest version ${verified.manifest.version} does not match requested ${state.version}`)
    if (verified.manifest.platform !== localPlatform) throw new UpdateStepError('verifying', `manifest platform ${verified.manifest.platform} does not match local platform ${localPlatform}`)

    const relRoot = releasesDir(options.root)
    const target = join(relRoot, state.version)
    const manifestPath = join(target, 'manifest.json')

    const verifyExistingTarget = async (): Promise<void> => {
      let existing: Buffer | null = null
      try {
        existing = await readFile(manifestPath)
      } catch {
        existing = null
      }
      if (existing === null || !existing.equals(downloaded.manifestBytes)) {
        throw new UpdateStepError(
          'verifying',
          `release directory ${state.version} exists with a different manifest`,
        )
      }
      if (!(await exists(join(target, 'main.mjs')))) {
        throw new UpdateStepError('verifying', `release ${state.version} has no main.mjs`)
      }
      logger.info(`reusing verified release ${state.version}`)
    }

    if (await exists(target)) {
      await verifyExistingTarget()
      return
    }

    await mkdir(relRoot, { recursive: true, mode: 0o755 })
    const stagingDir = join(relRoot, `.staging-${state.version}-${randomBytes(6).toString('hex')}`)
    try {
      try {
        await extractTarGzStrict({ archive: downloaded.tgzPath, destDir: stagingDir })
      } catch (error) {
        const code = (error as { code?: unknown }).code
        throw new UpdateStepError(
          'verifying',
          `extract rejected${typeof code === 'string' ? ` (${code})` : ''}: ${describeError(error)}`,
        )
      }

      // 把已验证的 manifest 固化为版本目录的一部分，供下次复用比对。
      try {
        await writeFile(join(stagingDir, 'manifest.json'), downloaded.manifestBytes, { mode: 0o644 })
      } catch (error) {
        throw new UpdateStepError('verifying', `cannot write manifest: ${describeError(error)}`)
      }
      if (!(await exists(join(stagingDir, 'main.mjs')))) {
        throw new UpdateStepError('verifying', `release ${state.version} has no main.mjs`)
      }
      signal.throwIfAborted()

      try {
        await rename(stagingDir, target)
      } catch (error) {
        if (await exists(target)) {
          await verifyExistingTarget()
          return
        }
        throw new UpdateStepError('verifying', `cannot commit release directory: ${describeError(error)}`)
      }
    } finally {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  async function drain(state: UpdateState, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    state.phase = 'draining'
    progress(state, 'draining')
    if (options.hostAgent !== undefined) state.hostAgentDrained = true
    const hostDrain = options.hostAgent
      ?.drainAndFreeze({
        timeoutMs: timeouts.drainMs,
        reason: 'broker_updating',
        signal,
        onProgress: detail => progress(state, 'draining', detail),
      })
      .catch(error => { logger.warn(`hostAgent drain failed: ${describeError(error)}`) })
    const deadline = Date.now() + timeouts.drainMs
    while (options.exec.activeCount() > 0 && Date.now() < deadline) await sleepWithSignal(timeouts.pollMs, signal)
    signal.throwIfAborted()
    if (options.exec.activeCount() > 0) {
      logger.info(`drain timeout (${timeouts.drainMs}ms), killing active execs`)
      options.exec.killAll('killed')
      const killDeadline = Date.now() + timeouts.killWaitMs
      while (options.exec.activeCount() > 0 && Date.now() < killDeadline) await sleepWithSignal(timeouts.pollMs, signal)
    }
    if (hostDrain !== undefined) await raceWithAbort(hostDrain, signal)
  }

  async function defer(state: UpdateState, reason: string): Promise<void> {
    if (state.finished) return
    state.finished = true
    logger.info(`update ${state.updateId} deferred before drain: ${reason}`)
    await cleanupDownloads(state); clearPreparedTxn(state)
    if (current === state) current = null
    try { state.onDeferred?.(reason) } catch (error) { logger.warn(`onDeferred callback failed: ${describeError(error)}`) }
  }

  function isHostAgentBusy(): boolean {
    return options.hostAgent?.isBusy?.() === true || (options.hostAgent?.activeCount() ?? 0) > 0
  }

  async function run(state: UpdateState): Promise<void> {
    const watchdogMs = timeouts.watchdogMs ?? timeouts.downloadMs * 2 + timeouts.drainMs + 60_000
    const controller = new AbortController()
    const { signal } = controller
    const watchdogTimer = setTimeout(() => {
      controller.abort(new UpdateStepError(state.phase, 'update watchdog timeout'))
    }, Math.max(10, watchdogMs))
    watchdogTimer.unref?.()
    try {
      state.phase = 'downloading'
      progress(state, 'downloading')
      const downloaded = await downloadArtifacts(state, signal)
      signal.throwIfAborted()

      state.phase = 'verifying'
      await verifyAndExtract(state, downloaded, signal)
      signal.throwIfAborted()
      progress(state, 'verifying')

      if (state.deferIfHostBusy === true && isHostAgentBusy()) {
        await defer(state, 'host_agent_busy')
        return
      }

      await drain(state, signal)
      signal.throwIfAborted()
      // 进入不可逆 switching 前立即清除看门狗，避免 flushMs / beforeExit 窗口双触发 update.failed 与 exit(75)。
      clearTimeout(watchdogTimer)

      state.phase = 'switching'
      const liveFrom = getCurrentRef(options.root)
      const liveVersion = resolveEffectiveCurrentVersion(options.currentVersion, liveFrom, getBrokerVersion)
      verifyPreSwitchConsistency({
        root: options.root, expectedFromRef: state.from, actualFromRef: liveFrom,
        expectedFromVersion: state.fromVersion, actualCurrentVersion: liveVersion,
        targetVersion: state.version, ...(state.allowDowngrade === true ? { allowDowngrade: true } : {}),
      })
      // pty 发 term.closed{broker_updating}；tmux session 保留。
      options.terminal.closeAll('broker_updating', { notify: true })
      switchGuard?.recordSwitch(state.fromVersion, state.version, now().getTime())
      switchCurrent({
        root: options.root, from: state.from, to: state.to, txnId: state.updateId,
        meta: { updateId: state.updateId, version: state.version },
      })
      notifyLauncherExiting(75, state.updateId)
      progress(state, 'switching')
      await sleep(timeouts.flushMs)
      await cleanupDownloads(state)
      await runBeforeExit()

      state.finished = true
      if (current === state) current = null
      logger.info(`update ${state.updateId} switched to ${state.version}; exiting 75`)
      exit(75)
    } catch (error) {
      const effective = signal.aborted && signal.reason instanceof Error ? signal.reason : error
      const phase = effective instanceof UpdateStepError ? effective.phase : state.phase
      await fail(state, phase, describeError(effective))
    } finally {
      clearTimeout(watchdogTimer)
      if (current === state) current = null
    }
  }

  function startWithState(input: StartUpdateInput, direct?: BrokerDirectUpdateBody, directOpts?: StartDirectUpdateOptions): StartUpdateResult {
    if (current !== null) {
      if (!current.finished && current.updateId === input.updateId) return 'duplicate'
      throw new UpdateInProgressError(current.updateId)
    }
    if (!VERSION_PATTERN.test(input.version)) throw new UpdateInvalidError(`invalid update version: ${input.version}`)
    try {
      let existingTxn = readTxn(options.root)
      if (existingTxn !== null && existingTxn.phase === 'prepared' && tryReclaimStalePrepared()) {
        existingTxn = readTxn(options.root)
      }
      if (existingTxn !== null && isInFlightTxnPhase(existingTxn.phase)) throw new UpdateInProgressError(existingTxn.txnId)
    } catch (error) {
      if (error instanceof UpdateInProgressError) throw error
      throw new UpdateInvalidError(`cannot read update transaction: ${describeError(error)}`)
    }
    const from = getCurrentRef(options.root)
    if (from === null) throw new UpdateInvalidError('cannot determine current release (no current symlink)')
    const fromVersion = resolveEffectiveCurrentVersion(options.currentVersion, from, getBrokerVersion)
    const allowDowngrade = input.allowDowngrade === true || direct?.allowDowngrade === true
    const expectedFromVersion = direct?.expectedFromVersion ?? input.expectedFromVersion
    evaluateIncomingUpdateGuard({
      currentVersion: fromVersion, targetVersion: input.version, allowDowngrade, switchGuard, nowMs: now().getTime(),
      ...(expectedFromVersion !== undefined ? { expectedFromVersion } : {}),
      ...(options.switchCooldownMs !== undefined ? { cooldownMs: options.switchCooldownMs } : {}),
    })
    const to = artifactRef(input.version)
    const state: UpdateState = {
      updateId: input.updateId, version: input.version, from, fromVersion, to, phase: 'prepared', finished: false, hostAgentDrained: false,
      ...(allowDowngrade ? { allowDowngrade: true } : {}),
      ...(direct !== undefined ? { direct } : {}),
      ...(directOpts?.deferIfHostBusy === true ? { deferIfHostBusy: true } : {}),
      ...(directOpts?.onDeferred !== undefined ? { onDeferred: directOpts.onDeferred } : {}),
    }
    try {
      prepareSwitch({ root: options.root, from, to, txnId: input.updateId, meta: { updateId: input.updateId, version: input.version } })
    } catch (error) {
      if (error instanceof TxnInProgressError) throw new UpdateInProgressError(error.existing.txnId)
      throw new UpdateInvalidError(`cannot prepare update transaction: ${describeError(error)}`)
    }
    current = state
    void run(state)
    return 'started'
  }

  return {
    start: input => startWithState(input),
    startDirect: (input, opts) => startWithState({ updateId: input.updateId, version: input.version }, input, opts),
    isUpdating: () => current !== null && !current.finished,
    activeUpdateId: () => (current !== null && !current.finished ? current.updateId : null),
  }
}
