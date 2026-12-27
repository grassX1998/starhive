import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { extname, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

import {
  BOT_UI_ALLOWED_DATA_EXTENSIONS,
  botUiPagesManifestSchema,
  isValidBotUiPageId,
  type HostAgentStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import { safeBotDirName } from './uiWorkspace.js'

const execFileAsync = promisify(execFile)
const DEFAULT_DEBOUNCE_MS = 150
const MAX_EVENT_PAGE_IDS = 12
const MAX_EVENT_DATA_KEYS = 64
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i
const ALLOWED_DATA_EXT_SET = new Set<string>(BOT_UI_ALLOWED_DATA_EXTENSIONS)

export interface BotUiWatcherOptions {
  brokerRoot: string
  publishBotEvent: (botId: string, event: HostAgentStreamEvent) => boolean
  debounceMs?: number
  now?: () => Date
  logger?: Logger
}

export interface BotUiReconcileResult {
  pagesBroadcast: boolean
  dataBroadcast: boolean
  uiValid: boolean
  uiInvalidReason?: string
}

interface BotUiWorkspaceSnapshot {
  uiManifestHash: string | null
  pageSignatures: Map<string, string>
  dataSignatures: Map<string, string>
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
  baseline: BotUiWorkspaceSnapshot
  reconcileChain: Promise<unknown>
}

function normalizeWatchFilename(filename: string | Buffer | null): string {
  if (filename === null) return ''
  const raw = typeof filename === 'string' ? filename : filename.toString('utf8')
  return raw.replaceAll('\\', '/').replace(/^\/+/, '').trim()
}

function sha256Text(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex')
}

function hashDirectoryFilesSync(dirPath: string): string {
  if (!existsSync(dirPath)) return ''
  const hash = createHash('sha256')
  const walk = (currentDir: string): void => {
    let entries
    try {
      entries = readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name === '.git') continue
      const abs = join(currentDir, entry.name)
      const rel = relative(dirPath, abs).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        walk(abs)
      } else if (entry.isFile()) {
        try {
          const buf = readFileSync(abs)
          hash.update(rel).update('\0').update(buf).update('\0')
        } catch {
          // ignore transient read error during concurrent write
        }
      }
    }
  }
  walk(dirPath)
  return hash.digest('hex')
}

export function validateBotUiWorkspaceSync(
  wsDir: string,
): { valid: true } | { valid: false; reason: string } {
  const snap = collectUiSnapshotSync(wsDir)
  return snap.valid ? { valid: true } : { valid: false, reason: snap.reason }
}

function collectUiSnapshotSync(
  wsDir: string,
): { valid: true; manifestHash: string | null; pageSignatures: Map<string, string> } | { valid: false; reason: string } {
  const uiDir = join(wsDir, 'ui')
  const manifestPath = join(uiDir, 'pages.json')
  if (!existsSync(manifestPath)) {
    const pageSignatures = new Map<string, string>()
    if (existsSync(uiDir)) {
      try {
        for (const entry of readdirSync(uiDir, { withFileTypes: true })) {
          if (entry.isDirectory() && isValidBotUiPageId(entry.name)) {
            pageSignatures.set(entry.name, hashDirectoryFilesSync(join(uiDir, entry.name)))
          }
        }
      } catch {
        // ignore transient read error
      }
    }
    return { valid: true, manifestHash: null, pageSignatures }
  }
  let raw: string
  try {
    raw = readFileSync(manifestPath, 'utf8')
  } catch (err) {
    return { valid: false, reason: `读取 ui/pages.json 失败：${String(err)}` }
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch {
    return { valid: false, reason: 'ui/pages.json 不是合法的 JSON' }
  }
  const parsed = botUiPagesManifestSchema.safeParse(parsedJson)
  if (!parsed.success) {
    return { valid: false, reason: `ui/pages.json 校验失败：${parsed.error.message}` }
  }
  const pageSignatures = new Map<string, string>()
  for (const page of parsed.data.pages) {
    if (page.kind === 'proxy-embed') {
      const metaHash = sha256Text(
        `proxy-embed\0${page.title}\0${page.order}\0${page.icon ?? ''}\0${(page.proxyTargets ?? []).join(',')}`,
      )
      pageSignatures.set(page.id, metaHash)
      continue
    }
    const pageDir = join(wsDir, 'ui', page.id)
    const entryPath = join(pageDir, page.entry)
    try {
      if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
        return { valid: false, reason: `页面 "${page.id}" 缺少入口文件 "${page.entry}"` }
      }
    } catch {
      return { valid: false, reason: `无法检查页面 "${page.id}" 入口文件 "${page.entry}"` }
    }
    const dirHash = hashDirectoryFilesSync(pageDir)
    const metaHash = sha256Text(`${page.title}\0${page.entry}\0${page.order}\0${page.icon ?? ''}\0${dirHash}`)
    pageSignatures.set(page.id, metaHash)
  }
  return { valid: true, manifestHash: sha256Text(raw), pageSignatures }
}

function collectDataSnapshotSync(wsDir: string): { validKeys: Map<string, string>; invalidKeys: Set<string> } {
  const dataDir = join(wsDir, 'data')
  const validKeys = new Map<string, string>()
  const invalidKeys = new Set<string>()
  if (!existsSync(dataDir)) return { validKeys, invalidKeys }

  const walk = (currentDir: string): void => {
    let entries
    try {
      entries = readdirSync(currentDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const abs = join(currentDir, entry.name)
      if (entry.isDirectory()) {
        walk(abs)
        continue
      }
      if (!entry.isFile()) continue
      const ext = extname(entry.name).toLowerCase()
      if (!ALLOWED_DATA_EXT_SET.has(ext)) continue
      const relPosix = relative(dataDir, abs).replaceAll('\\', '/')
      try {
        const content = readFileSync(abs, 'utf8')
        if (ext === '.json') {
          try {
            JSON.parse(content)
          } catch {
            invalidKeys.add(relPosix)
            continue
          }
        }
        validKeys.set(relPosix, sha256Text(content))
      } catch {
        invalidKeys.add(relPosix)
      }
    }
  }
  walk(dataDir)
  return { validKeys, invalidKeys }
}

async function readGitHead(wsDir: string): Promise<string | null> {
  const gitDir = join(wsDir, '.git')
  if (!existsSync(gitDir)) return null
  try {
    const headRaw = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    if (GIT_SHA_RE.test(headRaw)) return headRaw
    if (headRaw.startsWith('ref:')) {
      const refPath = join(gitDir, headRaw.slice(4).trim())
      if (existsSync(refPath)) {
        const sha = readFileSync(refPath, 'utf8').trim()
        if (GIT_SHA_RE.test(sha)) return sha
      }
    }
  } catch {
    // fallback to git rev-parse below
  }
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: wsDir,
      timeout: 3000,
      windowsHide: true,
    })
    const sha = stdout.trim()
    return GIT_SHA_RE.test(sha) ? sha : null
  } catch {
    return null
  }
}

function buildInitialBaseline(wsDir: string): BotUiWorkspaceSnapshot {
  const uiSnap = collectUiSnapshotSync(wsDir)
  const dataSnap = collectDataSnapshotSync(wsDir)
  return {
    uiManifestHash: uiSnap.valid ? uiSnap.manifestHash : null,
    pageSignatures: uiSnap.valid ? uiSnap.pageSignatures : new Map(),
    dataSignatures: dataSnap.validKeys,
  }
}

/**
 * Bot 自定义 UI 工作区热监听器与任务完成对账器：
 * - 防抖监听各托管 Bot（含 `bot:host:<selfDeviceId>`）的 `ui/` 与 `data/` 目录变更；
 * - 统一校验 `ui/pages.json`、页面入口文件与 `.json` 数据合法性，防止半成品刷坏前端；
 * - 支持按工作区路径反查归属 Bot 并在任务回合结束时执行确定性对账与指纹去重广播。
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
    this.baseDir = resolve(options.brokerRoot, 'bot-workspaces')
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
      const wsDir = resolve(this.baseDir, dirName)
      state = {
        botId,
        dirName,
        wsDir,
        baseline: buildInitialBaseline(wsDir),
        reconcileChain: Promise.resolve(),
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

  /** 按任务 `projectPath` 精确反查归属的托管 `botId`（命中 `bot-workspaces/<safeBotDirName>` 或其子目录）。 */
  resolveBotIdByWorkspacePath(projectPath: string): string | null {
    const trimmed = projectPath.trim()
    if (trimmed.length === 0) return null
    const normalized = resolve(trimmed)
    for (const state of this.bots.values()) {
      if (normalized === state.wsDir || normalized.startsWith(`${state.wsDir}${sep}`)) {
        return state.botId
      }
    }
    return null
  }

  /**
   * 对指定 Bot 工作区执行快照对账并在存在合法变更时广播 `ui_pages_changed` / `ui_data_changed`：
   * - 与 `fs.watch` 回调共享同一份指纹基线与串行队列，避免无改动或双通道重复推送；
   * - `ui/pages.json` 非法、入口文件缺失或 `.json` 数据损坏时跳过广播且不推进基线。
   */
  reconcileBotWorkspace(
    botId: string,
    scope: 'all' | 'ui' | 'data' = 'all',
  ): Promise<BotUiReconcileResult> {
    if (this.disposed) {
      return Promise.resolve({ pagesBroadcast: false, dataBroadcast: false, uiValid: true })
    }
    const state = this.bots.get(botId)
    if (state === undefined) {
      return Promise.resolve({ pagesBroadcast: false, dataBroadcast: false, uiValid: true })
    }
    this.attachBotWatchers(state)
    const next = state.reconcileChain
      .catch(() => undefined)
      .then(() => this.runReconcile(state, scope))
    state.reconcileChain = next
    return next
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

  private async runReconcile(
    state: WatchedBotState,
    scope: 'all' | 'ui' | 'data',
  ): Promise<BotUiReconcileResult> {
    if (this.disposed) return { pagesBroadcast: false, dataBroadcast: false, uiValid: true }
    let pagesBroadcast = false
    let dataBroadcast = false
    let uiValid = true
    let uiInvalidReason: string | undefined

    if (scope === 'all' || scope === 'ui') {
      const uiSnap = collectUiSnapshotSync(state.wsDir)
      if (!uiSnap.valid) {
        uiValid = false
        uiInvalidReason = uiSnap.reason
        this.options.logger?.warn(`bot ui reconcile skipped invalid ui (${state.botId}): ${uiSnap.reason}`)
      } else {
        const changedPageIds: string[] = []
        for (const [pageId, sig] of uiSnap.pageSignatures) {
          if (state.baseline.pageSignatures.get(pageId) !== sig) {
            changedPageIds.push(pageId)
          }
        }
        for (const prevPageId of state.baseline.pageSignatures.keys()) {
          if (!uiSnap.pageSignatures.has(prevPageId)) {
            changedPageIds.push(prevPageId)
          }
        }
        const manifestChanged = uiSnap.manifestHash !== state.baseline.uiManifestHash
        if (manifestChanged || changedPageIds.length > 0) {
          state.baseline.uiManifestHash = uiSnap.manifestHash
          state.baseline.pageSignatures = uiSnap.pageSignatures
          const gitHead = await readGitHead(state.wsDir)
          this.revSeq += 1
          const fallbackRev = uiSnap.manifestHash?.slice(0, 12) ?? `${this.now().getTime()}-${this.revSeq}`
          const rev = gitHead ?? fallbackRev
          changedPageIds.sort()
          const boundedIds = changedPageIds.slice(0, MAX_EVENT_PAGE_IDS)
          this.options.publishBotEvent(state.botId, {
            type: 'ui_pages_changed',
            rev,
            ...(boundedIds.length > 0 ? { changedPageIds: boundedIds } : {}),
          })
          pagesBroadcast = true
        }
      }
    }

    if (scope === 'all' || scope === 'data') {
      const { validKeys, invalidKeys } = collectDataSnapshotSync(state.wsDir)
      if (invalidKeys.size > 0) {
        this.options.logger?.warn(
          `bot ui reconcile skipped invalid data files (${state.botId}): ${[...invalidKeys].join(', ')}`,
        )
      }
      const changedKeys: string[] = []
      for (const [key, sig] of validKeys) {
        if (state.baseline.dataSignatures.get(key) !== sig) {
          changedKeys.push(key)
        }
      }
      for (const prevKey of [...state.baseline.dataSignatures.keys()]) {
        if (!validKeys.has(prevKey) && !invalidKeys.has(prevKey)) {
          changedKeys.push(prevKey)
        }
      }
      if (changedKeys.length > 0) {
        for (const [key, sig] of validKeys) {
          state.baseline.dataSignatures.set(key, sig)
        }
        for (const prevKey of [...state.baseline.dataSignatures.keys()]) {
          if (!validKeys.has(prevKey) && !invalidKeys.has(prevKey)) {
            state.baseline.dataSignatures.delete(prevKey)
          }
        }
        changedKeys.sort()
        this.options.publishBotEvent(state.botId, {
          type: 'ui_data_changed',
          keys: changedKeys.slice(0, MAX_EVENT_DATA_KEYS),
          at: this.now().toISOString(),
        })
        dataBroadcast = true
      }
    }

    return {
      pagesBroadcast,
      dataBroadcast,
      uiValid,
      ...(uiInvalidReason !== undefined ? { uiInvalidReason } : {}),
    }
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
        () => this.scheduleUiReconcile(state),
        `${state.botId}:ui`,
      )
    }
    if (state.dataWatcher === undefined && existsSync(dataDir)) {
      state.dataWatcher = this.openDirWatcher(
        dataDir,
        () => this.scheduleDataReconcile(state),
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

  private scheduleUiReconcile(state: WatchedBotState): void {
    if (state.uiTimer !== undefined) clearTimeout(state.uiTimer)
    state.uiTimer = setTimeout(() => {
      state.uiTimer = undefined
      if (this.disposed) return
      void this.reconcileBotWorkspace(state.botId, 'ui').catch(err => {
        this.options.logger?.warn(`bot ui reconcile failed (${state.botId}): ${String(err)}`)
      })
    }, this.debounceMs)
    state.uiTimer.unref?.()
  }

  private scheduleDataReconcile(state: WatchedBotState): void {
    if (state.dataTimer !== undefined) clearTimeout(state.dataTimer)
    state.dataTimer = setTimeout(() => {
      state.dataTimer = undefined
      if (this.disposed) return
      void this.reconcileBotWorkspace(state.botId, 'data').catch(err => {
        this.options.logger?.warn(`bot ui data reconcile failed (${state.botId}): ${String(err)}`)
      })
    }, this.debounceMs)
    state.dataTimer.unref?.()
  }
}
