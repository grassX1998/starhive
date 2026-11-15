import { arch as osArch, hostname as osHostname, platform as osPlatform } from 'node:os'

import type { ProtocolError } from '@starhive/protocol'

import {
  BrokerClient,
  type BrokerClientOptions,
  type ClientTimeouts,
  type ReadyInfo,
} from './client.js'
import { readCredentials, type Credentials } from './enroll.js'
import { createConsoleLogger, type Logger } from './log.js'
import type { TmuxCommands } from './tmux.js'
import type { PendingUpdateReceipt } from './update-receipt.js'
import type { UpdaterTimeouts } from './updater.js'
import { getBrokerVersion } from './version.js'

export interface CreateBrokerOptions {
  /** broker 根目录（state/credentials.json 所在）；与 credentials 二选一。 */
  root?: string
  /** 直接注入凭据（测试/嵌入式使用），优先于 root。 */
  credentials?: Credentials
  /** 覆盖凭据里的 gatewayUrl。 */
  gatewayUrl?: string
  /** tmux 私有 socket，默认 starhive2。 */
  tmuxSocket?: string
  commands?: TmuxCommands
  timeouts?: Partial<ClientTimeouts>
  /** 升级各阶段时限（drain 默认 60s），测试可注入短值。 */
  updaterTimeouts?: Partial<UpdaterTimeouts>
  version?: string
  hostname?: string
  os?: string
  arch?: string
  /** hello 上报的设备 home 与 `~` 展开目标；默认 os.homedir()。 */
  home?: string
  logger?: Logger
  pendingUpdateReceipt?: PendingUpdateReceipt
  onUpdateReceiptReported?: (txnId: string) => void
  updaterExit?: (code: number) => void
  onReady?: (info: ReadyInfo) => void
  onHandshakeRejected?: (error: ProtocolError) => void
  random?: () => number
}

export interface Broker {
  /** 读取凭据并启动连接；首次连接在后台继续（断线自动重连）。 */
  start(): Promise<void>
  /** 停止连接、杀 exec、关闭 pty（tmux session 保留）。 */
  stop(): Promise<void>
  readonly deviceId: string | null
}

/**
 * broker 入口工厂。所有时限、命令、tmux socket 可注入，供 e2e 与单元测试使用。
 */
export function createBroker(options: CreateBrokerOptions): Broker {
  if (options.credentials === undefined && options.root === undefined) {
    throw new Error('createBroker requires root or credentials')
  }

  let client: BrokerClient | null = null

  return {
    get deviceId(): string | null {
      return client?.deviceId ?? null
    },

    async start(): Promise<void> {
      if (client !== null) return
      const credentials = options.credentials ?? (await readCredentials(options.root as string))
      const clientOptions: BrokerClientOptions = {
        credentials,
        gatewayUrl: options.gatewayUrl ?? credentials.gatewayUrl,
        tmuxSocket: options.tmuxSocket ?? 'starhive2',
        ...(options.root !== undefined ? { root: options.root } : {}),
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
        logger: options.logger ?? createConsoleLogger(),
        ...(options.pendingUpdateReceipt !== undefined
          ? { pendingUpdateReceipt: options.pendingUpdateReceipt }
          : {}),
        ...(options.onUpdateReceiptReported !== undefined
          ? { onUpdateReceiptReported: options.onUpdateReceiptReported }
          : {}),
        ...(options.updaterExit !== undefined ? { updaterExit: options.updaterExit } : {}),
        ...(options.onReady !== undefined ? { onReady: options.onReady } : {}),
        ...(options.onHandshakeRejected !== undefined
          ? { onHandshakeRejected: options.onHandshakeRejected }
          : {}),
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

export { BrokerClient, BrokerRequestError, DEFAULT_TIMEOUTS, expandHomeCwd, resolveSessionCwd } from './client.js'
export type {
  BrokerClientOptions,
  BrokerClientState,
  ClientTimeouts,
  ReadyInfo,
} from './client.js'
export { credentialsPath, enrollDevice, readCredentials, writeCredentials } from './enroll.js'
export type { Credentials, EnrollOptions } from './enroll.js'
export { createExecManager } from './exec.js'
export type {
  ExecEventSink,
  ExecManager,
  ExecManagerOptions,
  StartExecInput,
} from './exec.js'
export { createConsoleLogger, silentLogger } from './log.js'
export type { Logger } from './log.js'
export { collectMetrics } from './metrics.js'
export type { MetricsOptions } from './metrics.js'
export {
  createTerminalManager,
  TerminalChannelBusyError,
  TerminalSessionGoneError,
} from './terminal.js'
export type {
  OpenTerminalInput,
  TerminalManager,
  TerminalManagerOptions,
  TerminalSink,
} from './terminal.js'
export { createTmuxManager, splitCommand, TmuxSessionNotFoundError } from './tmux.js'
export type {
  CreateSessionInput,
  TmuxCommands,
  TmuxManager,
  TmuxManagerOptions,
} from './tmux.js'
export { addTrustKey, addTrustKeyFile, readTrustKeys, trustPath } from './trust.js'
export type { AddTrustKeyResult } from './trust.js'
export {
  loadPendingUpdateReceipt,
  markUpdateReceiptReported,
  receiptFromTxn,
  reportedPath,
} from './update-receipt.js'
export type { PendingUpdateReceipt } from './update-receipt.js'
export {
  DEFAULT_UPDATER_TIMEOUTS,
  UpdateInProgressError,
  UpdateInvalidError,
  UpdateStepError,
  createUpdater,
} from './updater.js'
export type {
  StartUpdateInput,
  StartUpdateResult,
  Updater,
  UpdaterOptions,
  UpdaterSink,
  UpdaterTimeouts,
} from './updater.js'
export { brokerArtifactUrls, brokerUrl, enrollUrl, normalizeGatewayUrl } from './url.js'
export type { BrokerArtifactUrls } from './url.js'
export { getBrokerVersion } from './version.js'
