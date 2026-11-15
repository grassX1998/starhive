import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import type { BrokerConfig, BrokerConfigParams } from './config.js'
import { ConfigManager, DEFAULT_CONFIG_PARAMS } from './config.js'
import { Auth } from './auth.js'
import { BrokerHub } from './brokerHub.js'
import { ReleasesHub, readCurrentVersion, type UpdateTimeouts } from './releases.js'
import { createHttpServer } from './server.js'
import { Store } from './store.js'
import { consoleLogger, nowIso, type Clock, type Logger } from './types.js'
import { UiHub } from './uiHub.js'

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 18080
export const DEFAULT_ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000
export const DEFAULT_JOIN_TOKEN_TTL_MS = 60 * 60 * 1000
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
export const DEFAULT_HEARTBEAT_CHECK_INTERVAL_MS = 1000

export interface GatewayTimeouts {
  adminSessionTtlMs: number
  joinTokenTtlMs: number
  requestTimeoutMs: number
  heartbeatCheckIntervalMs: number
}

export interface CreateGatewayOptions {
  root: string
  host?: string
  port?: number
  /** 默认 `<root>/current/web`；目录不存在时返回占位页。 */
  webDir?: string
  /** 管理员令牌；省略时读取 STARHIVE_ADMIN_TOKEN，再退到 `<root>/state/admin-token`。 */
  adminToken?: string
  clock?: Clock
  logger?: Logger
  /** 所有时限可注入，测试传短值。 */
  timeouts?: Partial<GatewayTimeouts>
  /** 初始 config（state/config.json 存在时以文件为准）。 */
  config?: BrokerConfigParams
  /** 升级编排时限（测试注入短值）。 */
  updateTimeouts?: Partial<UpdateTimeouts>
}

export interface GatewayInstance {
  url: string
  close(): Promise<void>
  /** SIGHUP / POST /api/config/reload 的进程内入口。 */
  reloadConfig(): BrokerConfig
  getConfig(): BrokerConfig
  /** launcher ready 上报之后调用；启动自升级事务对账轮询。 */
  markReady(): void
  /** 当前打开的终端 channel 数（诊断用）。 */
  terminalChannelCount(): number
  hasTerminalChannel(channel: number): boolean
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '0:0:0:0:0:0:0:1', 'localhost'])

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host) || host.startsWith('127.')
}

function assertListenable(host: string): void {
  if (isLoopbackHost(host)) return
  // 本期没有 TLS listener；非 loopback 明文监听会造成凭据泄露。
  throw new Error(
    `refusing to listen on non-loopback address ${host} without TLS (TLS is not implemented yet)`,
  )
}

function formatUrlHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host
}

/**
 * 创建 gateway（hub）：SQLite 状态 + HTTP/REST + /ws/ui + /ws/broker。
 * 不注册进程信号；main.ts 负责 SIGTERM/SIGHUP，测试直接调用 close()。
 */
export async function createGateway(options: CreateGatewayOptions): Promise<GatewayInstance> {
  const root = resolve(options.root)
  const host = options.host ?? DEFAULT_HOST
  const port = options.port ?? DEFAULT_PORT
  assertListenable(host)

  const clock = options.clock ?? Date.now
  const logger = options.logger ?? consoleLogger()
  const startedAt = nowIso(clock)
  const getGatewayVersion = (): string => readCurrentVersion(root)
  const timeouts: GatewayTimeouts = {
    adminSessionTtlMs: DEFAULT_ADMIN_SESSION_TTL_MS,
    joinTokenTtlMs: DEFAULT_JOIN_TOKEN_TTL_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    heartbeatCheckIntervalMs: DEFAULT_HEARTBEAT_CHECK_INTERVAL_MS,
    ...options.timeouts,
  }

  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
  const store = new Store(join(root, 'state', 'gateway.db'))
  store.migrate()

  try {
    const configManager = new ConfigManager(
      root,
      { ...DEFAULT_CONFIG_PARAMS, ...(options.config ?? {}) },
      logger,
    )
    configManager.load()

    const auth = new Auth(store, {
      root,
      adminToken: options.adminToken,
      clock,
      logger,
      adminSessionTtlMs: timeouts.adminSessionTtlMs,
      joinTokenTtlMs: timeouts.joinTokenTtlMs,
    })

    // brokerHub 与 uiHub 通过闭包互连：broker 事件推给 ui，ui 请求走 broker。
    let uiHub: UiHub | undefined
    let releasesHub: ReleasesHub | undefined
    const brokerHub = new BrokerHub({
      store,
      getConfig: () => configManager.get(),
      clock,
      logger,
      requestTimeoutMs: timeouts.requestTimeoutMs,
      heartbeatCheckIntervalMs: timeouts.heartbeatCheckIntervalMs,
      onDeviceChanged: device => uiHub?.deviceStatus(device),
      onExecOutput: (deviceId, body) => uiHub?.execOutput(deviceId, body),
      onExecExit: (deviceId, body) => uiHub?.execExit(deviceId, body),
      onTerminalData: (deviceId, channel, payload, gen) =>
        uiHub?.terminalData(deviceId, channel, payload, gen),
      onTermClosed: (deviceId, channel, reason, gen) =>
        uiHub?.termClosed(deviceId, channel, reason, gen),
      onBrokerDisconnected: (deviceId, gen) => {
        uiHub?.brokerDisconnected(deviceId, gen)
        releasesHub?.onBrokerDisconnected(deviceId)
      },
      onBrokerHello: (deviceId, update) => {
        releasesHub?.onBrokerConnected(deviceId)
        releasesHub?.reconcileBrokerReceipt(deviceId, update)
      },
      onUpdateProgress: (deviceId, body) => releasesHub?.onUpdateProgress(deviceId, body),
      onUpdateFailed: (deviceId, body) => releasesHub?.onUpdateFailed(deviceId, body),
      getUpdateAvailable: version => releasesHub?.getUpdateAvailable('broker', version),
      isMaintenance: () => releasesHub?.isMaintenance() ?? false,
    })
    uiHub = new UiHub({
      brokerHub,
      getConfig: () => configManager.get(),
      listUpdates: ids => {
        if (ids === undefined || ids.length === 0) return releasesHub?.listUpdates({ limit: 50 }) ?? []
        const updates = ids
          .map(id => releasesHub?.getUpdate(id))
          .filter((update): update is NonNullable<typeof update> => update !== undefined)
        return updates
      },
      logger,
    })
    releasesHub = new ReleasesHub({
      root,
      store,
      brokerHub,
      clock,
      logger,
      getGatewayVersion,
      onUpdateStatus: update => {
        uiHub?.updateStatus(update)
        // 升级完成（含回滚/失败）后设备版本可能变化，重算 updateAvailable 并推送。
        if (
          update.status === 'succeeded' ||
          update.status === 'failed' ||
          update.status === 'rolled_back' ||
          update.status === 'halted'
        ) {
          brokerHub.refreshSummaries()
        }
      },
      ...(options.updateTimeouts !== undefined ? { timeouts: options.updateTimeouts } : {}),
    })
    releasesHub.reconcileStartup()

    const httpServer = createHttpServer({
      webDir: resolve(options.webDir ?? join(root, 'current', 'web')),
      store,
      auth,
      config: configManager,
      brokerHub,
      uiHub,
      releases: releasesHub,
      isMaintenance: () => releasesHub?.isMaintenance() ?? false,
      getGatewayVersion,
      startedAt,
      logger,
      clock,
    })

    try {
      await httpServer.listen(host, port)
    } catch (error) {
      uiHub.close()
      brokerHub.close()
      await httpServer.close().catch(() => {})
      throw error
    }

    const address = httpServer.server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('gateway server did not bind a TCP address')
    }
    const url = `http://${formatUrlHost(host)}:${address.port}`

    let closePromise: Promise<void> | undefined
    const close = (): Promise<void> => {
      closePromise ??= (async () => {
        releasesHub?.close()
        uiHub?.close()
        brokerHub.close()
        await httpServer.close()
        store.close()
      })()
      return closePromise
    }

    return {
      url,
      close,
      reloadConfig(): BrokerConfig {
        const result = configManager.reload()
        if (result.changed) brokerHub.broadcastConfig()
        return result.config
      },
      getConfig: () => configManager.get(),
      markReady: () => releasesHub?.markReady(),
      terminalChannelCount: () => uiHub?.channelCount() ?? 0,
      hasTerminalChannel: (channel: number) => uiHub?.hasChannel(channel) ?? false,
    }
  } catch (error) {
    store.close()
    throw error
  }
}
