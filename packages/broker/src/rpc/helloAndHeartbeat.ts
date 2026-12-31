import {
  PROTOCOL_VERSION,
  buildBrokerHeartbeatBody,
  buildBrokerHelloBody,
  type BrokerFeature,
  type BrokerReqBody,
  type DeviceCap,
  type DeviceSummary,
  type DeviceTools,
  type Metrics,
  type NodeWebConfig,
  type TailnetInfo,
  type WebBindMode,
} from '@starhive/protocol'

import { probeAllLocalEngineAuth, type EngineManager } from '../engines/index.js'
import type { Logger } from '../log.js'
import { collectMetrics } from '../metrics.js'
import { detectTailnet } from '../tailnet.js'
import type { TmuxManager } from '../tmux.js'
import { detectTools } from '../tools.js'
import type { PendingUpdateReceipt } from '../update-receipt.js'

/**
 * 构造终端守护服务就绪态探测函数：
 * - 仅在依赖独立守护服务的模式（Windows `StarhivePtyHost` 或 Linux/macOS `--tmux-managed`）启用；
 * - 非托管 POSIX 模式下 tmux 会按需拉起 server，返回 undefined 以避免把无活跃会话误判为未就绪；
 * - 探测异常时静默降级为 undefined，绝不阻断 hello/heartbeat 或误拦调度。
 */
export function createTerminalReadyProbe(
  tmux: Pick<TmuxManager, 'hasServer'>,
  enabled: boolean,
  onResult?: (ready: boolean) => void,
): (() => Promise<boolean | undefined>) | undefined {
  if (!enabled) return undefined
  return async () => {
    try {
      const ready = await tmux.hasServer()
      onResult?.(ready)
      return ready
    } catch {
      return undefined
    }
  }
}

export interface HelloPayloadOptions {
  negotiated: readonly BrokerFeature[]
  version: string
  hostname: string
  os: string
  arch: string
  home: string
  toolsEnv: NodeJS.ProcessEnv
  toolsTimeoutMs: number
  tailnetTimeoutMs: number
  toolsDetector?: () => Promise<DeviceTools>
  tailnetDetector?: () => Promise<TailnetInfo | null>
  probeTerminalReady?: () => Promise<boolean | undefined>
  engines: EngineManager | null
  pendingUpdateReceipt: PendingUpdateReceipt | null
  peerPort?: number
  webEnabled?: boolean
  webBind?: WebBindMode
  webPort?: number
  logger: Logger
}

export async function collectBrokerHelloBody(
  opts: HelloPayloadOptions,
): Promise<BrokerReqBody<'hello'>> {
  // 首次 hello 前扫描已安装引擎版本；之后安装状态由安装器维护。
  await opts.engines?.scan()

  let tools: DeviceTools
  try {
    tools =
      opts.toolsDetector !== undefined
        ? await opts.toolsDetector()
        : await detectTools({
            env: opts.toolsEnv,
            timeoutMs: opts.toolsTimeoutMs,
          })
  } catch (error) {
    opts.logger.warn(`tool detection failed: ${(error as Error).message}`)
    tools = { codex: false, agy: false }
  }

  let tailnet: TailnetInfo | null
  try {
    tailnet =
      opts.tailnetDetector !== undefined
        ? await opts.tailnetDetector()
        : await detectTailnet({
            env: opts.toolsEnv,
            timeoutMs: opts.tailnetTimeoutMs,
          })
  } catch (error) {
    opts.logger.warn(`tailnet detection failed: ${(error as Error).message}`)
    tailnet = null
  }

  let terminalReady: boolean | undefined
  if (opts.probeTerminalReady !== undefined) {
    try {
      terminalReady = await opts.probeTerminalReady()
    } catch {
      terminalReady = undefined
    }
  }

  return buildBrokerHelloBody(opts.negotiated, {
    protocol: PROTOCOL_VERSION,
    version: opts.version,
    hostname: opts.hostname,
    os: opts.os,
    arch: opts.arch,
    home: opts.home,
    tools,
    // chat 能力由 chatSupported + 升级握手协商决定；buildBrokerHelloBody 按协商结果追加。
    caps: ['fs', 'git'],
    tailnet,
    ...(opts.pendingUpdateReceipt !== null ? { update: opts.pendingUpdateReceipt.receipt } : {}),
    ...(opts.engines !== null ? { engines: opts.engines.status() } : {}),
    ...(opts.peerPort !== undefined ? { peerPort: opts.peerPort } : {}),
    ...(opts.webEnabled !== undefined ? { webEnabled: opts.webEnabled } : {}),
    ...(opts.webBind !== undefined ? { webBind: opts.webBind } : {}),
    ...(opts.webPort !== undefined ? { webPort: opts.webPort } : {}),
    ...(terminalReady !== undefined ? { terminalReady } : {}),
  })
}

export function buildBrokerRequestedFeatures(flags: {
  hasAgentConfig: boolean
  hasEngines: boolean
  hasChat: boolean
  hasScm: boolean
  hasUsage: boolean
  hasRoot: boolean
  hasWorkspace: boolean
}): BrokerFeature[] {
  const features: BrokerFeature[] = []
  if (flags.hasAgentConfig) {
    features.push(
      'agentConfig.v1',
      'agentConfig.v2',
      'agentConfig.v3',
      'agentConfig.v4',
      'agentConfig.v5',
      'agentConfig.v6',
      'agentConfig.v7',
      'agentConfig.v8',
    )
  }
  if (flags.hasEngines) features.push('engines.v1', 'engines.v2')
  if (flags.hasChat) {
    features.push(
      'chat.v2',
      'chat.v3',
      'chat.lazy.v1',
      'chat.childEvents.v1',
      'chat.images.v1',
      'chat.attachments.v1',
      'tasks.v1',
      'tasks.v2',
      'subtasks.v1',
      'hostAgent.v1',
      'hostAgent.v2',
      'hostAgent.projectVcs.v1',
      'hostAgent.queue.v1',
      'hostAgent.retry.v1',
      'bot.v1',
    )
  }
  if (flags.hasScm) features.push('scm.v1')
  if (flags.hasUsage) features.push('usage.v1')
  if (flags.hasRoot) features.push('mesh.v1', 'telemetry.pull.v1')
  if (flags.hasChat && flags.hasRoot) features.push('hostAgent.remote.v1')
  if (flags.hasWorkspace) features.push('workspace.v1')
  return features
}

export function buildBrokerLocalSummary(input: {
  deviceId: string
  hostname: string
  os: string
  arch: string
  version: string
  home: string
  hasChat: boolean
  hasTailnetPolicy: boolean
  tailnet: TailnetInfo | null
  engines: EngineManager | null
  metrics?: Metrics
  terminalReady?: boolean
  peerPort: number
  web?: NodeWebConfig
}): DeviceSummary {
  const caps: DeviceCap[] = ['fs', 'git']
  if (input.hasChat) caps.push('chat')
  if (input.hasTailnetPolicy) caps.push('tailnet-admin')
  const { web } = input
  return {
    deviceId: input.deviceId,
    hostname: input.hostname,
    os: input.os,
    arch: input.arch,
    version: input.version,
    protocol: PROTOCOL_VERSION,
    status: 'online',
    lastSeenAt: input.metrics?.sampledAt ?? new Date().toISOString(),
    ...(input.metrics !== undefined ? { metrics: input.metrics } : {}),
    ...(input.terminalReady !== undefined ? { terminalReady: input.terminalReady } : {}),
    home: input.home,
    caps,
    ...(input.tailnet !== null ? { tailnet: input.tailnet } : {}),
    ...(input.engines !== null ? { engines: input.engines.status() } : {}),
    ...(input.peerPort > 0 ? { peerPort: input.peerPort } : {}),
    ...(web !== undefined
      ? {
          webEnabled: web.enabled,
          webBind: web.bind,
          ...(web.port > 0 ? { webPort: web.port } : {}),
        }
      : {}),
  }
}

export interface EngineAuthProbeController {
  start(): void
  stop(): void
  probeNow(): Promise<void>
}

/** 创建定时 + 按需探测四引擎本地登录态的控制器。 */
export function createEngineAuthProbeController(
  engines: EngineManager | null,
  home: string,
  toolsEnv: NodeJS.ProcessEnv,
  logger: Logger,
): EngineAuthProbeController | null {
  if (engines === null) return null
  let timer: ReturnType<typeof setInterval> | null = null
  return {
    async probeNow(): Promise<void> {
      const auth = await probeAllLocalEngineAuth(home, toolsEnv)
      engines.setAuthStatuses(auth)
    },
    start(): void {
      if (timer !== null) return
      void this.probeNow().catch(error => {
        logger.warn(`engine auth probe failed: ${String(error)}`)
      })
      timer = setInterval(() => {
        void this.probeNow().catch(error => {
          logger.warn(`engine auth probe failed: ${String(error)}`)
        })
      }, 60_000)
      timer.unref?.()
    },
    stop(): void {
      if (timer === null) return
      clearInterval(timer)
      timer = null
    },
  }
}

export interface HeartbeatControllerDeps {
  intervalMs: number
  isOpen: () => boolean
  isStopping: () => boolean
  getNegotiated: () => readonly BrokerFeature[]
  engines: EngineManager | null
  probeTerminalReady?: () => Promise<boolean | undefined>
  logger: Logger
  sendHeartbeat: (body: BrokerReqBody<'heartbeat'>) => Promise<unknown>
}

export class HeartbeatController {
  private timer: NodeJS.Timeout | null = null
  private inFlight = false
  private intervalMs: number

  constructor(private readonly deps: HeartbeatControllerDeps) {
    this.intervalMs = deps.intervalMs
  }

  setIntervalMs(intervalMs: number): void {
    this.intervalMs = intervalMs
  }

  reschedule(): void {
    this.clear()
    if (!this.deps.isOpen() || this.deps.isStopping()) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.tick()
    }, this.intervalMs)
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  private async tick(): Promise<void> {
    if (!this.deps.isOpen() || this.deps.isStopping()) return
    if (this.inFlight) {
      this.reschedule()
      return
    }
    this.inFlight = true
    try {
      const metrics = await collectMetrics()
      let terminalReady: boolean | undefined
      if (this.deps.probeTerminalReady !== undefined) {
        try {
          terminalReady = await this.deps.probeTerminalReady()
        } catch {
          terminalReady = undefined
        }
      }
      await this.deps.sendHeartbeat(
        buildBrokerHeartbeatBody(this.deps.getNegotiated(), {
          metrics,
          ...(this.deps.engines !== null ? { engines: this.deps.engines.status() } : {}),
          ...(terminalReady !== undefined ? { terminalReady } : {}),
        }),
      )
    } catch (error) {
      this.deps.logger.warn(`heartbeat failed: ${(error as Error).message}`)
    } finally {
      this.inFlight = false
      this.reschedule()
    }
  }
}
