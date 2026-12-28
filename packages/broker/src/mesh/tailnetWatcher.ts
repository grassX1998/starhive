import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os'

import {
  toAnnouncedFeatures,
  type BrokerFeature,
  type DeviceSummary,
  type TailnetInfo,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { filterLanIps, isLoopbackIp } from '../tailnet.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { LocalWebService } from './localWeb.js'
import type { MtlsPeerPool } from './peerPool.js'
import type { PeerServer } from './peerServer.js'
import type { WebConfigController } from './peerSession.js'

export const DEFAULT_COLD_START_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const
export const DEFAULT_STEADY_POLL_MS = 15_000

/**
 * 跨平台提取本机非回环网卡地址指纹（纯 Node.js `os.networkInterfaces()`，零子进程开销）。
 * 用于稳态轮询的前置过滤：网卡地址集合未变时直接跳过 `tailscale status --json`。
 */
export function computeNetworkFingerprint(
  ifaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string {
  const entries: string[] = []
  for (const [name, list] of Object.entries(ifaces)) {
    if (list === undefined) continue
    for (const info of list) {
      if (info.internal) continue
      const addr = info.address.trim()
      if (addr === '' || isLoopbackIp(addr)) continue
      entries.push(`${name}=${addr}`)
    }
  }
  entries.sort()
  return entries.join(',')
}

export interface TailnetWatcherOptions {
  initialTailnet?: TailnetInfo | null
  detect: () => Promise<TailnetInfo | null>
  getNetworkFingerprint?: () => string
  /**
   * 检测到新的 Tailnet 身份（首次就绪或 IP/名称变化）时回调。
   * 返回 `false` 或抛出异常表示本次热重绑未完成，Watcher 将保留旧状态并按冷启动退避继续重试。
   */
  onTailnetChanged: (next: TailnetInfo, prev: TailnetInfo | null) => Promise<boolean | void> | boolean | void
  coldStartBackoffMs?: readonly number[]
  steadyPollMs?: number
  logger?: Logger
}

/**
 * 跨平台 Tailnet 网卡就绪与 IP 变更监听器：
 * - 冷启动未拿到 Tailnet IP 时：按快退避（默认 2s→4s→8s→15s→30s）探测；
 * - 稳态已拿到 Tailnet IP 后：每 15s 先以 `os.networkInterfaces()` 计算指纹，指纹不变直接跳过（零子进程）；
 * - 指纹变化时才调用 `detect()` 核实，确认变化后单飞触发热重绑回调。
 */
export class TailnetWatcher {
  private readonly detect: () => Promise<TailnetInfo | null>
  private readonly getNetworkFingerprint: () => string
  private readonly onTailnetChanged: TailnetWatcherOptions['onTailnetChanged']
  private readonly coldStartBackoffMs: readonly number[]
  private readonly steadyPollMs: number
  private readonly logger: Logger
  private current: TailnetInfo | null
  private lastFingerprint = ''
  private coldAttempt = 0
  private pendingRetry = false
  private timer: NodeJS.Timeout | null = null
  private started = false
  private stopped = false
  private inFlight = false

  constructor(options: TailnetWatcherOptions) {
    this.detect = options.detect
    this.getNetworkFingerprint = options.getNetworkFingerprint ?? (() => computeNetworkFingerprint())
    this.onTailnetChanged = options.onTailnetChanged
    this.coldStartBackoffMs =
      options.coldStartBackoffMs !== undefined && options.coldStartBackoffMs.length > 0
        ? options.coldStartBackoffMs
        : DEFAULT_COLD_START_BACKOFF_MS
    this.steadyPollMs = options.steadyPollMs ?? DEFAULT_STEADY_POLL_MS
    this.logger = options.logger ?? silentLogger
    this.current = options.initialTailnet ?? null
  }

  get currentTailnet(): TailnetInfo | null {
    return this.current
  }

  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.lastFingerprint = this.safeFingerprint()
    this.scheduleNext()
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private safeFingerprint(): string {
    try {
      return this.getNetworkFingerprint()
    } catch {
      return ''
    }
  }

  private nextDelayMs(): number {
    if (this.current !== null && !this.pendingRetry) return this.steadyPollMs
    const idx = Math.min(this.coldAttempt, this.coldStartBackoffMs.length - 1)
    return this.coldStartBackoffMs[idx] ?? DEFAULT_COLD_START_BACKOFF_MS[0]
  }

  private markRetryNeeded(): void {
    if (this.current === null || this.pendingRetry) {
      this.coldAttempt += 1
    }
    if (this.current !== null) {
      this.pendingRetry = true
    }
  }

  private scheduleNext(): void {
    if (this.stopped || this.timer !== null) return
    const delay = this.nextDelayMs()
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick()
    }, delay)
    this.timer.unref?.()
  }

  private async tick(): Promise<void> {
    if (this.stopped || this.inFlight) return
    this.inFlight = true
    try {
      const fingerprint = this.safeFingerprint()
      const fingerprintChanged = fingerprint !== this.lastFingerprint

      // 稳态前置过滤：已持有 Tailnet IP、无待重试状态且网卡地址指纹未变化，零子进程直接跳过。
      if (this.current !== null && !this.pendingRetry && !fingerprintChanged) {
        return
      }

      let detected: TailnetInfo | null = null
      try {
        detected = await this.detect()
      } catch (error) {
        this.logger.warn(`tailnet watcher detection failed: ${(error as Error).message}`)
      }
      if (this.stopped) return

      if (detected === null) {
        this.markRetryNeeded()
        return
      }

      const unchanged =
        this.current !== null &&
        this.current.ip === detected.ip &&
        this.current.name === detected.name
      if (unchanged) {
        this.lastFingerprint = fingerprint
        this.pendingRetry = false
        this.coldAttempt = 0
        return
      }

      const prev = this.current
      try {
        const applied = await this.onTailnetChanged(detected, prev)
        if (this.stopped) return
        if (applied === false) {
          this.markRetryNeeded()
          return
        }
        this.current = detected
        this.lastFingerprint = fingerprint
        this.pendingRetry = false
        this.coldAttempt = 0
      } catch (error) {
        this.logger.warn(`tailnet watcher rebind failed: ${(error as Error).message}`)
        this.markRetryNeeded()
      }
    } finally {
      this.inFlight = false
      if (!this.stopped) this.scheduleNext()
    }
  }
}

/** 构造并上报本机 NS4 Presence：保留上次持久化非回环 Tailnet IP，并严格过滤 lanIps 中的回环、Tailnet、链路本地与通配符地址。 */
export async function publishBrokerSelfPresence(input: {
  deviceId: string
  workspace: WorkspaceRuntime
  tailnet: TailnetInfo | null
  boundHosts: readonly string[]
  peerPort: number
  hostname: string
  os: string
  arch: string
  version: string
  home: string
  webController: WebConfigController | null
  requestedFeatures: () => BrokerFeature[]
  buildLocalSummary: () => DeviceSummary
}): Promise<void> {
  const prev = input.workspace.store.getSnapshot().ns4[input.deviceId]?.data
  const persistedTailnetIp =
    prev?.tailnetIp !== undefined && !isLoopbackIp(prev.tailnetIp) ? prev.tailnetIp : undefined
  const effectiveTailnetIp = input.tailnet?.ip ?? persistedTailnetIp
  const effectiveTailnetName =
    input.tailnet?.name ?? (persistedTailnetIp !== undefined ? prev?.tailnetName : undefined)
  const web = input.webController?.getConfig().config
  const summary = input.buildLocalSummary()

  await input.workspace.updateSelfPresence({
    ...(effectiveTailnetIp !== undefined ? { tailnetIp: effectiveTailnetIp } : {}),
    ...(effectiveTailnetName !== undefined ? { tailnetName: effectiveTailnetName } : {}),
    lanIps: filterLanIps(input.boundHosts),
    peerPort: input.peerPort,
    hostname: input.hostname,
    os: input.os,
    arch: input.arch,
    version: input.version,
    home: input.home,
    webEnabled: web?.enabled ?? false,
    ...(web?.bind !== undefined ? { webBind: web.bind } : {}),
    ...(web !== undefined && web.port > 0 ? { webPort: web.port } : {}),
    features: toAnnouncedFeatures(input.requestedFeatures()),
    caps: summary.caps ?? ['fs', 'git'],
  })
}

/**
 * Tailnet 网卡晚就绪或 IP 变更后的四步热重绑闭环：
 * 1. ensureTlsMaterial(next.ip) + PeerServer/LocalWeb 无损 reloadTls；
 * 2. PeerServer.reconcileHosts(['127.0.0.1', next.ip])（绝不退化为 0.0.0.0；旧 IP 仅 server.close()）+ LocalWeb.syncTailnetIp；
 * 3. updateSelfPresence 广播最新地址并刷新本地目录；
 * 4. MtlsPeerPool.nudgeReconnect() 即时打破退避加速双向恢复。
 */
export async function rebindBrokerOnTailnetChange(input: {
  next: TailnetInfo
  prev: TailnetInfo | null
  deviceId: string
  hostname: string
  os: string
  arch: string
  version: string
  home: string
  isStopping: () => boolean
  workspace: WorkspaceRuntime
  peerServer: PeerServer
  localWebService: LocalWebService | null
  webController: WebConfigController | null
  getActivePeerPool: () => MtlsPeerPool | null
  setLastTailnet: (info: TailnetInfo | null) => void
  requestedFeatures: () => BrokerFeature[]
  buildLocalSummary: () => DeviceSummary
  logger: Logger
}): Promise<boolean> {
  if (input.isStopping()) return false
  const nextIp = input.next.ip.trim()
  if (nextIp === '') return false

  // 1. 刷新证书 SAN 并无损热重载
  const material = input.workspace.ensureTlsMaterial(nextIp)
  input.peerServer.reloadTls(material)
  input.localWebService?.reloadTls(material)

  // 2. PeerServer 补绑新 Tailnet IP 并优雅摘除过期旧 IP（永不退化为 0.0.0.0）
  const desiredHosts = ['127.0.0.1', ...(!isLoopbackIp(nextIp) ? [nextIp] : [])]
  const reconcileRes = await input.peerServer.reconcileHosts(desiredHosts)
  if (!isLoopbackIp(nextIp) && !reconcileRes.bound.includes(nextIp)) {
    input.logger.warn(
      `tailnet rebind deferred: peer server could not bind ${nextIp}:${input.peerServer.port} yet`,
    )
    return false
  }

  input.setLastTailnet(input.next)
  input.localWebService?.setPeerPort?.(input.peerServer.port, reconcileRes.bound)

  if (input.localWebService !== null) {
    await input.localWebService.syncTailnetIp(nextIp).catch(error => {
      input.logger.warn(`local web tailnet sync failed: ${(error as Error).message}`)
    })
  }

  // 3. 更新本机 NS4 Presence 并广播给全网 Peer
  await publishBrokerSelfPresence({
    deviceId: input.deviceId,
    workspace: input.workspace,
    tailnet: input.next,
    boundHosts: reconcileRes.bound,
    peerPort: input.peerServer.port,
    hostname: input.hostname,
    os: input.os,
    arch: input.arch,
    version: input.version,
    home: input.home,
    webController: input.webController,
    requestedFeatures: input.requestedFeatures,
    buildLocalSummary: input.buildLocalSummary,
  }).catch(error => {
    input.logger.warn(`workspace presence update after tailnet rebind failed: ${(error as Error).message}`)
  })

  // 4. 刷新本地出站连接池目录并即时打破退避加速双向恢复
  const pool = input.getActivePeerPool()
  pool?.syncDirectory(input.workspace.toPeerDirectoryDocument())
  pool?.nudgeReconnect()

  input.logger.info(
    `tailnet rebind complete (${input.prev?.ip ?? 'none'} -> ${nextIp}): peer server bound [${reconcileRes.bound.join(', ')}]:${input.peerServer.port}`,
  )
  return true
}
