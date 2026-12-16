import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'

import { isValidBotUiPageId, type HostAgentStreamEvent } from '@starhive/protocol'

import type { Logger } from '../log.js'
import { safeBotDirName } from './uiWorkspace.js'

const DEFAULT_DEBOUNCE_MS = 150
const MAX_EVENT_PAGE_IDS = 12
const MAX_EVENT_DATA_KEYS = 64

export interface BotUiWatcherOptions {
  brokerRoot: string
  publishBotEvent: (botId: string, event: HostAgentStreamEvent) => boolean
  debounceMs?: number
  now?: () => Date
  logger?: Logger
}

interface WatchedBotState {
  botId: string
  dirName: string
  wsDir: string
  wsWatcher?: FSWatcher
  uiWatcher?: FSWatcher
  dataWatcher?: FSWatcher
  uiTimer?: ReturnType<typeof setTimeout>
  dataTimer?: ReturnType<typeof setTimeout>
  pendingPageIds: Set<string>
  pendingUiDirty: boolean
  pendingDataKeys: Set<string>
}

function normalizeWatchFilename(filename: string | Buffer | null): string {
  if (filename === null) return ''
  const raw = typeof filename === 'string' ? filename : filename.toString('utf8')
  return raw.replaceAll('\\', '/').replace(/^\/+/, '').trim()
}

/**
 * Bot 自定义 UI 工作区热监听器：
 * - 防抖监听各托管 Bot（含 `bot:host:<selfDeviceId>`）的 `ui/` 与 `data/` 目录变更；
 * - 通过 `publishBotEvent(botId, event)` 扇出 `ui_pages_changed` 与 `ui_data_changed`；
 * - 支持按托管 Bot 列表动态对账（`syncBots`）与 `dispose()` 彻底释放句柄与定时器。
 */
export class BotUiWatcher {
  readonly baseDir: string
  private readonly debounceMs: number
  private readonly now: () => Date
  private readonly bots = new Map<string, WatchedBotState>()
  private readonly dirNameToBotId = new Map<string, string>()
  private baseWatcher: FSWatcher | null = null
  private disposed = false
  private revSeq = 0

  constructor(private readonly options: BotUiWatcherOptions) {
    this.baseDir = join(options.brokerRoot, 'bot-workspaces')
    this.debounceMs = Math.max(10, options.debounceMs ?? DEFAULT_DEBOUNCE_MS)
    this.now = options.now ?? (() => new Date())
  }

  /** 对齐当前节点托管的 Bot 集合：新增缺失监听并释放已下线/迁移 Bot 的监听句柄。 */
  syncBots(botIds: readonly string[]): void {
    if (this.disposed) return
    this.ensureBaseWatcher()
    const targetSet = new Set(botIds)
    for (const existingId of [...this.bots.keys()]) {
      if (!targetSet.has(existingId)) {
        this.unwatchBot(existingId)
      }
    }
    for (const botId of targetSet) {
      this.watchBot(botId)
    }
  }

  /** 开始监听指定 Bot 的 `ui/` 与 `data/` 目录（幂等）。 */
  watchBot(botId: string): void {
    if (this.disposed) return
    this.ensureBaseWatcher()
    let state = this.bots.get(botId)
    if (state === undefined) {
      const dirName = safeBotDirName(botId)
      state = {
        botId,
        dirName,
        wsDir: join(this.baseDir, dirName),
        pendingPageIds: new Set<string>(),
        pendingUiDirty: false,
        pendingDataKeys: new Set<string>(),
      }
      this.bots.set(botId, state)
      this.dirNameToBotId.set(dirName, botId)
    }
    this.attachBotWatchers(state)
  }

  /** 停止监听并释放单个 Bot 的句柄与定时器。 */
  unwatchBot(botId: string): void {
    const state = this.bots.get(botId)
    if (state === undefined) return
    this.bots.delete(botId)
    this.dirNameToBotId.delete(state.dirName)
    this.closeState(state)
  }

  /** 释放全部监听句柄与防抖定时器。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.baseWatcher !== null) {
      try {
        this.baseWatcher.close()
      } catch {
        // ignore close error
      }
      this.baseWatcher = null
    }
    for (const state of this.bots.values()) {
      this.closeState(state)
    }
    this.bots.clear()
    this.dirNameToBotId.clear()
  }

  private closeState(state: WatchedBotState): void {
    if (state.uiTimer !== undefined) {
      clearTimeout(state.uiTimer)
      state.uiTimer = undefined
    }
    if (state.dataTimer !== undefined) {
      clearTimeout(state.dataTimer)
      state.dataTimer = undefined
    }
    for (const watcher of [state.wsWatcher, state.uiWatcher, state.dataWatcher]) {
      if (watcher !== undefined) {
        try {
          watcher.close()
        } catch {
          // ignore close error
        }
      }
    }
    state.wsWatcher = undefined
    state.uiWatcher = undefined
    state.dataWatcher = undefined
  }

  private ensureBaseWatcher(): void {
    if (this.disposed || this.baseWatcher !== null) return
    try {
      mkdirSync(this.baseDir, { recursive: true })
      const watcher = watch(this.baseDir, (_eventType, filename) => {
        if (this.disposed) return
        const name = normalizeWatchFilename(filename)
        if (name.length === 0) {
          for (const state of this.bots.values()) {
            this.attachBotWatchers(state)
          }
          return
        }
        const botId = this.dirNameToBotId.get(name)
        if (botId !== undefined) {
          const state = this.bots.get(botId)
          if (state !== undefined) this.attachBotWatchers(state)
        }
      })
      watcher.on('error', err => {
        this.options.logger?.warn(`bot ui base watcher error: ${String(err)}`)
      })
      this.baseWatcher = watcher
    } catch (err) {
      this.options.logger?.warn(`bot ui base watcher init skipped: ${String(err)}`)
    }
  }

  private openDirWatcher(
    dirPath: string,
    onEvent: (filename: string) => void,
    label: string,
  ): FSWatcher | undefined {
    if (!existsSync(dirPath)) return undefined
    const create = (recursive: boolean): FSWatcher => {
      const watcher = watch(dirPath, { recursive }, (_eventType, filename) => {
        if (this.disposed) return
        onEvent(normalizeWatchFilename(filename))
      })
      watcher.on('error', err => {
        this.options.logger?.warn(`bot ui watcher error (${label}): ${String(err)}`)
      })
      return watcher
    }
    try {
      return create(true)
    } catch {
      try {
        return create(false)
      } catch (err) {
        this.options.logger?.warn(`bot ui watcher fallback failed (${label}): ${String(err)}`)
        return undefined
      }
    }
  }

  private attachBotWatchers(state: WatchedBotState): void {
    if (this.disposed || !existsSync(state.wsDir)) return
    const uiDir = join(state.wsDir, 'ui')
    const dataDir = join(state.wsDir, 'data')

    if (state.uiWatcher === undefined && existsSync(uiDir)) {
      state.uiWatcher = this.openDirWatcher(
        uiDir,
        rel => this.onUiChanged(state, rel),
        `${state.botId}:ui`,
      )
    }
    if (state.dataWatcher === undefined && existsSync(dataDir)) {
      state.dataWatcher = this.openDirWatcher(
        dataDir,
        rel => this.onDataChanged(state, rel),
        `${state.botId}:data`,
      )
    }
    if (state.wsWatcher === undefined && (state.uiWatcher === undefined || state.dataWatcher === undefined)) {
      state.wsWatcher = this.openDirWatcher(
        state.wsDir,
        rel => {
          if (rel === 'ui' || rel.startsWith('ui/') || rel === 'data' || rel.startsWith('data/') || rel === '') {
            this.attachBotWatchers(state)
          }
        },
        `${state.botId}:root`,
      )
    }
  }

  private onUiChanged(state: WatchedBotState, relPath: string): void {
    state.pendingUiDirty = true
    if (relPath.length > 0 && relPath !== 'pages.json') {
      const firstSeg = relPath.split('/')[0] ?? ''
      if (isValidBotUiPageId(firstSeg) && state.pendingPageIds.size < MAX_EVENT_PAGE_IDS) {
        state.pendingPageIds.add(firstSeg)
      }
    }
    if (state.uiTimer !== undefined) clearTimeout(state.uiTimer)
    state.uiTimer = setTimeout(() => {
      state.uiTimer = undefined
      if (this.disposed || !state.pendingUiDirty) return
      const changedPageIds = [...state.pendingPageIds]
      state.pendingUiDirty = false
      state.pendingPageIds.clear()
      this.revSeq += 1
      const rev = `${this.now().getTime()}-${this.revSeq}`
      this.options.publishBotEvent(state.botId, {
        type: 'ui_pages_changed',
        rev,
        ...(changedPageIds.length > 0 ? { changedPageIds } : {}),
      })
    }, this.debounceMs)
    state.uiTimer.unref?.()
  }

  private onDataChanged(state: WatchedBotState, relPath: string): void {
    const key = relPath.length > 0 ? relPath : '*'
    if (state.pendingDataKeys.size < MAX_EVENT_DATA_KEYS) {
      state.pendingDataKeys.add(key)
    }
    if (state.dataTimer !== undefined) clearTimeout(state.dataTimer)
    state.dataTimer = setTimeout(() => {
      state.dataTimer = undefined
      if (this.disposed || state.pendingDataKeys.size === 0) return
      const keys = [...state.pendingDataKeys].sort()
      state.pendingDataKeys.clear()
      this.options.publishBotEvent(state.botId, {
        type: 'ui_data_changed',
        keys,
        at: this.now().toISOString(),
      })
    }, this.debounceMs)
    state.dataTimer.unref?.()
  }
}
