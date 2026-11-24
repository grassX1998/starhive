import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve as resolvePath } from 'node:path'

import type {
  ChatEngine,
  ChatPlanDoc,
  ChatPlanSource,
  ChatPlanState,
  ChatTodoItem,
} from '@starhive/protocol'

const MAX_PLAN_FILE_BYTES = 256 * 1024
const MAX_PLAN_DOCS = 20
const MAX_PLAN_STEPS = 8
const MAX_PLAN_TASKS = 200
const SCAN_DEBOUNCE_MS = 250

const TASK_FILE_NAMES = new Set(['task.md', 'tasks.md'])

export interface PlanEnvVars {
  STARHIVE_CHAT_ID: string
  STARHIVE_PLAN_DIR: string
  STARHIVE_PLAN_FILE: string
  STARHIVE_TASKS_FILE: string
}

/** 构造注入给引擎子进程的会话级计划存储环境变量。 */
export function buildPlanEnv(chatId: string, planDir: string | undefined): Partial<PlanEnvVars> {
  if (planDir === undefined || planDir.length === 0) return {}
  return {
    STARHIVE_CHAT_ID: chatId,
    STARHIVE_PLAN_DIR: planDir,
    STARHIVE_PLAN_FILE: join(planDir, 'plan.md'),
    STARHIVE_TASKS_FILE: join(planDir, 'tasks.md'),
  }
}

/** 解析 Antigravity 会话原生 artifact 目录（支持测试用 STARHIVE_AGY_BRAIN_ROOT 覆写）。 */
export function resolveAgyBrainDir(resumeId: string | undefined): string | undefined {
  if (resumeId === undefined || resumeId.length === 0) return undefined
  if (resumeId.includes('/') || resumeId.includes('\\') || resumeId.includes('..')) {
    return undefined
  }
  const brainRoot =
    process.env.STARHIVE_AGY_BRAIN_ROOT !== undefined &&
    process.env.STARHIVE_AGY_BRAIN_ROOT.length > 0
      ? process.env.STARHIVE_AGY_BRAIN_ROOT
      : join(homedir(), '.gemini', 'antigravity-cli', 'brain')
  return join(brainRoot, resumeId)
}

export interface ParsedPlanMarkdown {
  title?: string
  steps: string[]
  tasks: ChatTodoItem[]
}

/**
 * 解析方案 / 任务 Markdown：
 * - 首个 `# H1` 作为文档标题；
 * - 二级标题 `## ...` 提取为阶段/步骤摘要（最多 8 条）；
 * - 标准 checklist（`- [ ]` / `- [/]` / `- [-]` / `- [~]` / `- [x]`）提取为任务项。
 */
export function parsePlanMarkdown(content: string): ParsedPlanMarkdown {
  let title: string | undefined
  const steps: string[] = []
  const tasks: ChatTodoItem[] = []
  let inFence = false

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    if (title === undefined) {
      const h1 = /^#\s+(.+?)\s*#*\s*$/.exec(trimmed)
      if (h1?.[1] !== undefined) {
        const cleaned = h1[1].trim().slice(0, 256)
        if (cleaned.length > 0) title = cleaned
        continue
      }
    }

    if (steps.length < MAX_PLAN_STEPS) {
      const h2 = /^##\s+(.+?)\s*#*\s*$/.exec(trimmed)
      if (h2?.[1] !== undefined) {
        const cleaned = h2[1].trim().slice(0, 200)
        if (cleaned.length > 0) steps.push(cleaned)
        continue
      }
    }

    if (tasks.length < MAX_PLAN_TASKS) {
      const taskMatch = /^[-*+]\s+\[([ xX/\-~])\]\s+(.+)$/.exec(trimmed)
      if (taskMatch !== null) {
        const marker = taskMatch[1]
        const text = (taskMatch[2] ?? '').trim().slice(0, 4000)
        if (text.length > 0) {
          const status: ChatTodoItem['status'] =
            marker === 'x' || marker === 'X'
              ? 'completed'
              : marker === '/' || marker === '-' || marker === '~'
                ? 'in_progress'
                : 'pending'
          tasks.push({ text, status })
        }
      }
    }
  }

  return {
    ...(title !== undefined ? { title } : {}),
    steps,
    tasks,
  }
}

interface ScannedDoc {
  doc: ChatPlanDoc
  mtimeMs: number
  isTaskFile: boolean
  tasks: ChatTodoItem[]
}

async function readPlanDoc(filePath: string, source: ChatPlanSource): Promise<ScannedDoc | null> {
  let info
  try {
    info = await stat(filePath)
  } catch {
    return null
  }
  if (!info.isFile() || info.size === 0 || info.size > MAX_PLAN_FILE_BYTES) return null

  let text: string
  try {
    text = await readFile(filePath, 'utf8')
  } catch {
    return null
  }
  if (text.trim().length === 0) return null

  const name = basename(filePath).slice(0, 256)
  const parsed = parsePlanMarkdown(text)
  const updatedAt = info.mtime.toISOString()
  const doc: ChatPlanDoc = {
    path: filePath,
    name,
    ...(parsed.title !== undefined ? { title: parsed.title } : {}),
    source,
    updatedAt,
    ...(parsed.steps.length > 0 ? { steps: parsed.steps } : {}),
  }
  return {
    doc,
    mtimeMs: info.mtimeMs,
    isTaskFile: TASK_FILE_NAMES.has(name.toLowerCase()),
    tasks: parsed.tasks,
  }
}

async function scanMarkdownDir(dir: string, source: ChatPlanSource): Promise<ScannedDoc[]> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const results: ScannedDoc[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (entry.name.startsWith('.')) continue
    if (!entry.name.toLowerCase().endsWith('.md')) continue
    const scanned = await readPlanDoc(join(dir, entry.name), source)
    if (scanned !== null) results.push(scanned)
  }
  return results
}

export interface SessionPlanWatcherOptions {
  planDir: string
  getEngine: () => ChatEngine | null
  getResumeId: () => string | undefined
  getPlanFiles: () => readonly string[]
  initialState?: ChatPlanState
  onState: (state: ChatPlanState) => Promise<void> | void
  debounceMs?: number
}

function planSignature(state: ChatPlanState): string {
  return JSON.stringify(state)
}

/**
 * 监控单个会话的计划与执行进度文档（原生目录 + 共享 `$STARHIVE_PLAN_DIR`），
 * 解析后通过 `onState` 发射归一化 `ChatPlanState`。
 */
export class SessionPlanWatcher {
  private readonly watchers = new Map<string, FSWatcher>()
  private readonly debounceMs: number
  private debounceTimer: NodeJS.Timeout | null = null
  private scanChain: Promise<void> = Promise.resolve()
  private closed = false
  private lastSignature: string | null = null
  private emittedOnce = false

  constructor(private readonly options: SessionPlanWatcherOptions) {
    this.debounceMs = options.debounceMs ?? SCAN_DEBOUNCE_MS
    if (options.initialState !== undefined) {
      this.lastSignature = planSignature(options.initialState)
      this.emittedOnce = true
    }
  }

  /** 启动监听并执行一次初始扫描。 */
  async start(): Promise<void> {
    if (this.closed) return
    await mkdir(this.options.planDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
    this.syncWatchers()
    await this.scanNow()
  }

  /** 防抖触发扫描（文件变更、工具调用完成、拿到 resumeId 或 planFileHint 时调用）。 */
  scheduleScan(): void {
    if (this.closed) return
    this.syncWatchers()
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.scanNow()
    }, this.debounceMs)
  }

  /** 立即串行执行一次扫描（主要供启动与单测使用）。 */
  scanNow(): Promise<void> {
    if (this.closed) return Promise.resolve()
    const run = this.scanChain.then(
      () => this.doScan(),
      () => this.doScan(),
    )
    this.scanChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  close(): void {
    this.closed = true
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close()
      } catch {
        // ignore close error
      }
    }
    this.watchers.clear()
  }

  private resolveNativeDir(): string | undefined {
    const engine = this.options.getEngine()
    if (engine === 'agy') {
      return resolveAgyBrainDir(this.options.getResumeId())
    }
    if (engine === 'claude') {
      const files = this.options.getPlanFiles()
      const first = files[0]
      return first !== undefined ? dirname(first) : undefined
    }
    return undefined
  }

  private desiredWatchDirs(): Set<string> {
    const dirs = new Set<string>([resolvePath(this.options.planDir)])
    const nativeDir = this.resolveNativeDir()
    if (nativeDir !== undefined) dirs.add(resolvePath(nativeDir))
    for (const file of this.options.getPlanFiles()) {
      if (file.length > 0) dirs.add(resolvePath(dirname(file)))
    }
    return dirs
  }

  private syncWatchers(): void {
    if (this.closed) return
    const desired = this.desiredWatchDirs()
    for (const [dir, watcher] of [...this.watchers.entries()]) {
      if (!desired.has(dir)) {
        try {
          watcher.close()
        } catch {
          // ignore
        }
        this.watchers.delete(dir)
      }
    }
    for (const dir of desired) {
      if (this.watchers.has(dir)) continue
      try {
        const watcher = watch(dir, { persistent: false }, () => {
          this.scheduleScan()
        })
        watcher.on('error', () => {
          watcher.close()
          if (this.watchers.get(dir) === watcher) this.watchers.delete(dir)
        })
        this.watchers.set(dir, watcher)
      } catch {
        // 目录尚未创建时静默忽略，下次 scheduleScan 会重试挂载。
      }
    }
  }

  private async doScan(): Promise<void> {
    if (this.closed) return
    this.syncWatchers()

    const engine = this.options.getEngine()
    const nativeDir = this.resolveNativeDir()
    const scannedByPath = new Map<string, ScannedDoc>()

    // 1. 原生源优先
    if (engine === 'agy' && nativeDir !== undefined) {
      for (const item of await scanMarkdownDir(nativeDir, 'native')) {
        scannedByPath.set(resolvePath(item.doc.path), item)
      }
    } else if (engine === 'claude') {
      for (const filePath of this.options.getPlanFiles()) {
        const scanned = await readPlanDoc(filePath, 'native')
        if (scanned !== null) scannedByPath.set(resolvePath(scanned.doc.path), scanned)
      }
    }

    // 2. 共享会话目录兜底
    for (const item of await scanMarkdownDir(this.options.planDir, 'shared')) {
      const normalized = resolvePath(item.doc.path)
      if (!scannedByPath.has(normalized)) {
        scannedByPath.set(normalized, item)
      }
    }

    const all = [...scannedByPath.values()]
    all.sort((a, b) => {
      if (a.doc.source !== b.doc.source) {
        return a.doc.source === 'native' ? -1 : 1
      }
      return b.mtimeMs - a.mtimeMs
    })

    // 提取任务清单：优先 task.md / tasks.md 中最新修改的一份；若无专门任务文件但某份文档包含 checklist，也兼容读取。
    let bestTaskSource: ScannedDoc | undefined
    for (const item of all) {
      if (!item.isTaskFile || item.tasks.length === 0) continue
      if (bestTaskSource === undefined || item.mtimeMs > bestTaskSource.mtimeMs) {
        bestTaskSource = item
      }
    }
    if (bestTaskSource === undefined) {
      for (const item of all) {
        if (item.tasks.length === 0) continue
        if (bestTaskSource === undefined || item.mtimeMs > bestTaskSource.mtimeMs) {
          bestTaskSource = item
        }
      }
    }

    const docs = all.slice(0, MAX_PLAN_DOCS).map(item => item.doc)
    const hasContent = docs.length > 0 || (bestTaskSource !== undefined && bestTaskSource.tasks.length > 0)
    if (!hasContent && !this.emittedOnce) {
      return
    }

    const nextState: ChatPlanState = {
      planDir: this.options.planDir,
      ...(nativeDir !== undefined ? { nativeDir } : {}),
      docs,
      ...(bestTaskSource !== undefined
        ? {
            tasks: bestTaskSource.tasks,
            tasksFilePath: bestTaskSource.doc.path,
            tasksUpdatedAt: bestTaskSource.doc.updatedAt,
          }
        : {}),
    }

    const sig = planSignature(nextState)
    if (sig === this.lastSignature) return
    this.lastSignature = sig
    this.emittedOnce = true
    await this.options.onState(nextState)
  }
}
