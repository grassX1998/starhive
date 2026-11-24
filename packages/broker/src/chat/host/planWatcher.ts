import { randomUUID } from 'node:crypto'
import { watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, readdir, rename, stat, writeFile } from 'node:fs/promises'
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
const MAX_PLAN_STEPS = 12
const MAX_PLAN_TASKS = 200
const SCAN_DEBOUNCE_MS = 250

const TASK_FILE_NAMES = new Set(['task.md', 'tasks.md'])
const INLINE_PLAN_TOOL_NAMES = new Set(['exit_plan_mode', 'exitplanmode', 'update_plan'])
const META_HEADING_RE =
  /^(?:re-?plan\s+if|回退|pitfalls?\s+to\s+watch|scope\s+guard|注意事项|已知坑点|风险|约束与注意事项|前提与约束)/i
const STEP_HEADING_RE =
  /^(?:step|phase|stage|task|milestone|步骤|阶段|第[一二三四五六七八九十\d]+[步阶段章]|(?:\d+|[一二三四五六七八九十])[.、:：)\s])/i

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

function cleanHeadingText(raw: string): string {
  return raw
    .trim()
    .replace(/#+\s*$/, '')
    .replace(/^\*\*([^*]+)\*\*/, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 解析方案 / 任务 Markdown：
 * - 首个 `# H1` 作为文档标题；
 * - 优先提取具体步骤标题：若 H3 包含多个 `Step / 步骤 / 阶段 / 1.` 且 H2 只是宽泛容器，则采用 H3，否则采用过滤掉尾注后的 H2；
 * - 标准 checklist（`- [ ]` / `- [/]` / `- [-]` / `- [~]` / `- [x]`）提取为任务项。
 */
export function parsePlanMarkdown(content: string): ParsedPlanMarkdown {
  let title: string | undefined
  const h2Steps: string[] = []
  const h3Steps: string[] = []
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
        const cleaned = cleanHeadingText(h1[1]).slice(0, 256)
        if (cleaned.length > 0) title = cleaned
        continue
      }
    }

    const h2 = /^##\s+(.+?)\s*#*\s*$/.exec(trimmed)
    if (h2?.[1] !== undefined) {
      const cleaned = cleanHeadingText(h2[1]).slice(0, 200)
      if (cleaned.length > 0) h2Steps.push(cleaned)
      continue
    }

    const h3 = /^###\s+(.+?)\s*#*\s*$/.exec(trimmed)
    if (h3?.[1] !== undefined) {
      const cleaned = cleanHeadingText(h3[1]).slice(0, 200)
      if (cleaned.length > 0) h3Steps.push(cleaned)
      continue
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

  const primaryH2 = h2Steps.filter(step => !META_HEADING_RE.test(step))
  const stepLikeH2 = primaryH2.filter(step => STEP_HEADING_RE.test(step))
  const stepLikeH3 = h3Steps.filter(step => !META_HEADING_RE.test(step) && STEP_HEADING_RE.test(step))
  const chosenSteps =
    stepLikeH3.length >= 2 && stepLikeH2.length < 2
      ? stepLikeH3
      : primaryH2.length > 0
        ? primaryH2
        : h2Steps.length > 0
          ? h2Steps
          : h3Steps
  const steps = chosenSteps.slice(0, MAX_PLAN_STEPS)

  return {
    ...(title !== undefined ? { title } : {}),
    steps,
    tasks,
  }
}

export interface InlinePlanToolPayload {
  plan?: string
  filePath?: string
}

/** 从 exit_plan_mode / ExitPlanMode / update_plan 工具入参提取内联计划正文或文件路径。 */
export function extractInlinePlanToolPayload(
  toolName: string,
  rawInputJson: string | undefined,
): InlinePlanToolPayload | null {
  const normalized = toolName.toLowerCase().replace(/[^a-z0-9_]/g, '')
  if (!INLINE_PLAN_TOOL_NAMES.has(normalized)) return null
  if (rawInputJson === undefined || rawInputJson.length === 0) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawInputJson)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  const record = parsed as Record<string, unknown>
  const pickString = (keys: readonly string[]): string | undefined => {
    for (const key of keys) {
      const value = record[key]
      if (typeof value === 'string' && value.trim().length > 0) return value
    }
    return undefined
  }
  const plan = pickString(['plan', 'Plan', 'content'])
  const filePath = pickString(['filePath', 'file_path', 'path', 'Path'])?.trim()
  if (plan === undefined && filePath === undefined) return null
  return {
    ...(plan !== undefined ? { plan } : {}),
    ...(filePath !== undefined && filePath.length > 0 ? { filePath } : {}),
  }
}

/**
 * 将引擎内联提交的计划正文（如 Antigravity exit_plan_mode 的 input.plan）原子落盘到会话共享计划目录
 * `<planDir>/plan.md`，确保侧栏展示可一键打开预览的计划文档。内容未变化时不重复落盘。
 */
export async function materializeInlinePlanDoc(
  planDir: string,
  planMarkdown: string,
): Promise<string | null> {
  const trimmed = planMarkdown.trim()
  if (trimmed.length === 0) return null
  const normalized = `${planMarkdown.replace(/\r\n/g, '\n').trimEnd()}\n`
  if (Buffer.byteLength(normalized, 'utf8') > MAX_PLAN_FILE_BYTES) return null
  await mkdir(planDir, { recursive: true, mode: 0o700 })
  const targetPath = join(planDir, 'plan.md')
  try {
    const existing = await readFile(targetPath, 'utf8')
    if (existing === normalized) return targetPath
  } catch {
    // 文件尚不存在，正常写入
  }
  const tempPath = join(planDir, `.plan.md.tmp-${process.pid}-${randomUUID()}`)
  await writeFile(tempPath, normalized, { encoding: 'utf8', mode: 0o600 })
  await rename(tempPath, targetPath)
  return targetPath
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
