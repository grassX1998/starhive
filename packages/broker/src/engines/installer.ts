import { access, lstat, stat } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'

import {
  ENGINE_NAMES,
  getAgentPlugin,
  type EngineAuthStatus,
  type EngineLockEntry,
  type EngineName,
  type EnginePlatform,
  type EngineStatus,
  type EngineStatusMap,
  type ManagedEngine,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'

/**
 * 统一系统引擎状态管理器：
 * - 四引擎（claude / codex / opencode / agy）均统一为本机系统 CLI，不再由 broker 从 npm 下载锁表；
 * - 所有引擎的二进制探测、版本号与自更新状态均由 `SystemEngineProbe` 经 `setSystemStatus` 写入；
 * - 汇总本机订阅登录态（`setAuthStatuses`），通过 `status()` / `onChange` 统一向 Gateway 与 Mesh 节点上报。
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
  /** broker root（兼容保留）。 */
  root: string
  /** 兼容保留。 */
  platform?: EnginePlatform
  /** 兼容保留。 */
  lock?: Partial<Record<ManagedEngine, Partial<Record<EnginePlatform, EngineLockEntry>>>>
  logger?: Logger
  /** 兼容保留。 */
  downloadTimeoutMs?: number
  /** 兼容保留。 */
  maxDownloadFactor?: number
  /** 兼容保留。 */
  allowTestUrls?: boolean
}

export type EngineStatusListener = (engines: EngineStatusMap) => void

export interface EngineManager {
  /** 当前引擎状态（包含全部四个系统引擎及各自登录态）。 */
  status(): EngineStatusMap
  statusOf(engine: EngineName): EngineStatus
  /**
   * 写入系统引擎探测或自更新状态（全部四个引擎均走此入口）。
   * 未写入前为 `{status:'missing'}`；变化时触发 onChange。
   */
  setSystemStatus(engine: EngineName, status: EngineStatus, binPath?: string): void
  /** 更新各引擎本机官方订阅登录态探测结果；变化时触发 onChange。 */
  setAuthStatuses(map: Partial<Record<EngineName, EngineAuthStatus>>): void
  /** 兼容旧版 RPC：不再下载 npm 锁表，提示改用系统引擎自更新。 */
  ensure(engine: ManagedEngine, version: string, lockEntry?: EngineLockEntry): Promise<'accepted'>
  /** 已探测就绪的版本与可执行文件路径；未就绪返回 null。 */
  installed(engine: EngineName): { version: string; binPath: string } | null
  /** 兼容保留（空操作，系统探测由 SystemEngineProbe 驱动）。 */
  scan(): Promise<void>
  /** 兼容保留（系统二进制由本机管理，无本地缓存目录 GC）。 */
  retain(engine: EngineName, version: string): void
  release(engine: EngineName, version: string): void
  gc(): Promise<void>
  waitForIdle(): Promise<void>
  onChange(listener: EngineStatusListener): () => void
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** 检查路径是否存在、为普通文件（允许符号链接指向文件）且具备可执行权限。 */
export async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath)
    const info = await stat(filePath)
    if (!info.isFile()) return false
    await access(filePath, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

export function createEngineManager(options: EngineManagerOptions): EngineManager {
  const logger = options.logger ?? silentLogger

  const states = new Map<EngineName, EngineStatus>()
  for (const engine of ENGINE_NAMES) {
    states.set(engine, { status: 'missing' })
  }
  const activeBins = new Map<EngineName, { version: string; binPath: string }>()
  const authMap = new Map<EngineName, EngineAuthStatus>()
  const listeners = new Set<EngineStatusListener>()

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

  function setSystemStatus(engine: EngineName, status: EngineStatus, binPath?: string): void {
    const previous = states.get(engine)
    const prevBin = activeBins.get(engine)
    if (status.status === 'ready' && binPath !== undefined && status.activeVersion !== undefined) {
      activeBins.set(engine, { version: status.activeVersion, binPath })
    } else if (status.status === 'missing') {
      activeBins.delete(engine)
    } else if (binPath !== undefined && status.activeVersion !== undefined) {
      activeBins.set(engine, { version: status.activeVersion, binPath })
    }
    const nextBin = activeBins.get(engine)
    const statusChanged =
      previous === undefined || JSON.stringify(previous) !== JSON.stringify(status)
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

  async function ensure(
    engine: ManagedEngine,
    _version: string,
    _lockEntry?: EngineLockEntry,
  ): Promise<'accepted'> {
    const cmd = getAgentPlugin(engine).lifecycle.updateCommandDisplay
    throw new EngineError(
      'BAD_REQUEST',
      `${engine} 已统一为系统引擎，请在本机安装并通过 \`${cmd}\`（或远程系统更新）升级`,
    )
  }

  function installed(engine: EngineName): { version: string; binPath: string } | null {
    const entry = activeBins.get(engine)
    return entry === undefined ? null : { ...entry }
  }

  async function scan(): Promise<void> {
    // 系统引擎由 SystemEngineProbe 探测，无需扫描本地 npm 解包目录。
  }

  function retain(_engine: EngineName, _version: string): void {
    // 系统引擎二进制由本机管理。
  }

  function release(_engine: EngineName, _version: string): void {
    // 系统引擎二进制由本机管理。
  }

  async function gc(): Promise<void> {
    // 无本地 npm 解包目录可回收。
  }

  async function waitForIdle(): Promise<void> {
    // 无异步 npm 下载队列。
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
    scan,
    retain,
    release,
    gc,
    waitForIdle,
    onChange,
  }
}
