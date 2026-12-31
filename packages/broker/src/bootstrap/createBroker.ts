import { arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os'

import type { DeviceTools, TailnetInfo } from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { AgentRuntimeProvider } from '../chat/contracts.js'
import {
  BrokerClient,
  type BrokerChatOptions,
  type BrokerClientOptions,
  type ClientTimeouts,
  type ReadyInfo,
} from '../client.js'
import type { EngineManager } from '../engines/index.js'
import { createConsoleLogger, type Logger } from '../log.js'
import type { LocalWebService } from '../mesh/localWeb.js'
import type { TmuxCommands } from '../tmux.js'
import type { UpdaterTimeouts } from '../updater.js'
import { getBrokerVersion } from '../version.js'
import type { WindowsPtyHostRecoveryController } from '../win/ptyHostRecovery.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'

export interface CreateBrokerOptions {
  /** broker 根目录（`<root>/state/workspace` 所在）；与 `mesh.workspace` 二选一。 */
  root?: string
  /** tmux 私有 socket，默认 starhive2。 */
  tmuxSocket?: string
  commands?: TmuxCommands
  /** 托管模式：tmux 命令加 -N，server 由 systemd 管理（run --tmux-managed）。 */
  tmuxManaged?: boolean
  /** Windows 平台共享 `StarhivePtyHost` 受控恢复器。 */
  ptyHostRecovery?: WindowsPtyHostRecoveryController
  /** 工具探测所用环境；默认 process.env。 */
  toolsEnv?: NodeJS.ProcessEnv
  /** 注入工具检测覆盖（存在时跳过系统引擎自动探测，供测试/嵌入式使用）。 */
  toolsDetector?: () => Promise<DeviceTools>
  /** 直接注入 tailnet 身份探测（测试/嵌入式）。 */
  tailnetDetector?: () => Promise<TailnetInfo | null>
  timeouts?: Partial<ClientTimeouts>
  /** 升级各阶段时限（drain 默认 60s），测试可注入短值。 */
  updaterTimeouts?: Partial<UpdaterTimeouts>
  version?: string
  hostname?: string
  os?: string
  arch?: string
  /** 设备用户 home 与 `~` 展开目标；默认 os.homedir()。 */
  home?: string
  logger?: Logger
  updaterExit?: (code: number) => void
  onReady?: (info: ReadyInfo) => void
  /** 对话列表变化回调。 */
  onChatsChanged?: () => void
  /** 对话能力注入（运行时 provider / host launcher）。 */
  chat?: BrokerChatOptions
  /** 本 broker 是否具备 chat 能力；为 true 时 Peer 握手请求 chat.v2。 */
  chatSupported?: boolean
  /** 测试/嵌入式：注入引擎安装器。 */
  engines?: EngineManager
  /** mesh.v1 分布式节点选项。 */
  mesh?: BrokerClientOptions['mesh']
  random?: () => number
}

export interface Broker {
  /** 加载 Zero-Hub WorkspaceRuntime 并启动 mTLS PeerServer 与后台服务。 */
  start(): Promise<void>
  /** 停止 PeerServer、本地 Web 与后台服务并清理会话 exec/pty（tmux session 保留）。 */
  stop(): Promise<void>
  readonly deviceId: string | null
  readonly peerPort: number
  readonly localWeb: LocalWebService | null
  /** 给 agent-host 车道取引擎运行时；未配置 root 时为 null。 */
  readonly runtimeProvider: AgentRuntimeProvider | null
  /** 引擎安装器（host 登记运行中的引擎版本）。 */
  readonly engineManager: EngineManager | null
  /** Agent 配置管理器（host 登记运行中的配置 rev）。 */
  readonly agentConfigManager: AgentConfigManager | null
}

/**
 * Zero-Hub broker 入口工厂。所有时限、命令、tmux socket 与 WorkspaceRuntime 可注入，供生产与单测使用。
 */
export function createBroker(options: CreateBrokerOptions): Broker {
  if (options.root === undefined && options.mesh?.workspace == null) {
    throw new Error('createBroker requires root or mesh.workspace')
  }

  let client: BrokerClient | null = null

  return {
    get deviceId(): string | null {
      return client?.deviceId ?? null
    },

    get peerPort(): number {
      return client?.peerPort ?? 0
    },

    get localWeb(): LocalWebService | null {
      return client?.localWeb ?? null
    },

    get runtimeProvider(): AgentRuntimeProvider | null {
      return client?.runtimeProvider ?? null
    },

    get engineManager(): EngineManager | null {
      return client?.engineManager ?? null
    },

    get agentConfigManager(): AgentConfigManager | null {
      return client?.agentConfigManager ?? null
    },

    async start(): Promise<void> {
      if (client !== null) return
      const logger = options.logger ?? createConsoleLogger()
      const ws =
        options.mesh?.workspace ??
        (options.root !== undefined ? WorkspaceRuntime.load({ root: options.root, logger }) : null)
      if (ws === null) {
        throw new Error(
          options.root !== undefined
            ? `workspace is not initialized at ${options.root}; run 'workspace init' or 'workspace apply-bundle' first`
            : 'createBroker requires root or mesh.workspace',
        )
      }
      const meshOptions: NonNullable<BrokerClientOptions['mesh']> = {
        ...options.mesh,
        workspace: ws,
        peerEnabled: options.mesh?.peerEnabled ?? true,
      }
      const clientOptions: BrokerClientOptions = {
        deviceId: ws.deviceId,
        tmuxSocket: options.tmuxSocket ?? 'starhive2',
        ...(options.root !== undefined ? { root: options.root } : {}),
        ...(options.tmuxManaged !== undefined ? { tmuxManaged: options.tmuxManaged } : {}),
        ...(options.ptyHostRecovery !== undefined ? { ptyHostRecovery: options.ptyHostRecovery } : {}),
        ...(options.toolsEnv !== undefined ? { toolsEnv: options.toolsEnv } : {}),
        ...(options.toolsDetector !== undefined
          ? { toolsDetector: options.toolsDetector }
          : {}),
        ...(options.tailnetDetector !== undefined
          ? { tailnetDetector: options.tailnetDetector }
          : {}),
        ...(options.commands !== undefined ? { commands: options.commands } : {}),
        ...(options.timeouts !== undefined ? { timeouts: options.timeouts } : {}),
        ...(options.updaterTimeouts !== undefined
          ? { updaterTimeouts: options.updaterTimeouts }
          : {}),
        version: options.version ?? getBrokerVersion(),
        hostname: options.hostname ?? osHostname(),
        os: options.os ?? osPlatform(),
        arch: options.arch ?? osArch(),
        ...(options.home !== undefined ? { home: options.home } : {}),
        logger,
        ...(options.updaterExit !== undefined ? { updaterExit: options.updaterExit } : {}),
        ...(options.onReady !== undefined ? { onReady: options.onReady } : {}),
        ...(options.onChatsChanged !== undefined
          ? { onChatsChanged: options.onChatsChanged }
          : {}),
        ...(options.chat !== undefined ? { chat: options.chat } : {}),
        ...(options.chatSupported !== undefined ? { chatSupported: options.chatSupported } : {}),
        ...(options.engines !== undefined ? { engines: options.engines } : {}),
        mesh: meshOptions,
        ...(options.random !== undefined ? { random: options.random } : {}),
      }
      client = new BrokerClient(clientOptions)
      client.start()
    },

    async stop(): Promise<void> {
      await client?.stop()
    },
  }
}
