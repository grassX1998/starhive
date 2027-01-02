import {
  PROTOCOL_VERSION,
  type AccountRuntimeSnapshot,
  type BrokerFeature,
  type DeviceCap,
  type DeviceSummary,
  type Metrics,
  type NodeWebConfig,
  type TailnetInfo,
} from '@starhive/protocol'

import { probeAllLocalEngineAuth, type EngineManager } from '../engines/index.js'
import type { Logger } from '../log.js'
import type { TmuxManager } from '../tmux.js'

/**
 * 构造终端守护服务就绪态探测函数：
 * - 仅在依赖独立守护服务的模式（Windows `StarhivePtyHost` 或 Linux/macOS `--tmux-managed`）启用；
 * - 非托管 POSIX 模式下 tmux 会按需拉起 server，返回 undefined 以避免把无活跃会话误判为未就绪；
 * - 探测异常时静默降级为 undefined，绝不误拦调度。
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
  accounts?: AccountRuntimeSnapshot[]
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
    ...(input.accounts !== undefined && input.accounts.length > 0 ? { accounts: input.accounts } : {}),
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

/** 创建定时 + 按需探测本地引擎登录态的控制器。 */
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
