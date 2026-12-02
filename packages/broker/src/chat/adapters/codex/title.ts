import type { AdapterEvent } from '../../contracts.js'
import { isRecord } from '../shared/parse.js'

const TITLE_FALLBACK_DELAY_MS = 1_200
const TITLE_GENERATE_TIMEOUT_MS = 12_000
const MAX_TITLE_CHARS = 200
const MAX_PROMPT_SNIPPET = 600
const MAX_ASSISTANT_SNIPPET = 400

export interface CodexTitleGeneratorHost {
  getMainThreadId(): string | undefined
  getCwd(): string
  getModel(): string | undefined
  isActive(): boolean
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  emitEvent(event: AdapterEvent): void
  fallbackDelayMs?: number
  generateTimeoutMs?: number
}

interface PendingInternalTurn {
  deltaText: string
  finalText: string
  resolve: (text: string) => void
  timer: NodeJS.Timeout
}

/** 清洗模型或引擎返回的会话标题（去首尾空白、外层引号、Markdown 标题符号、换行并限长）。 */
export function normalizeCodexTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const firstLine = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0)
  if (firstLine === undefined) return undefined
  const cleaned = firstLine
    .replace(/^#+\s*/, '')
    .replace(/^(?:标题|title)\s*[:：]\s*/i, '')
    .replace(/^[「『"“'‘《【[]+/, '')
    .replace(/[」』"”'’》】\]。.!！?？]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TITLE_CHARS)
  return cleaned.length > 0 ? cleaned : undefined
}

function buildTitlePrompt(userPrompt: string, assistantSummary: string): string {
  const userPart = userPrompt.trim().slice(0, MAX_PROMPT_SNIPPET)
  const assistantPart = assistantSummary.trim().slice(0, MAX_ASSISTANT_SNIPPET)
  const lines = [
    'Generate a concise session title (6 to 18 characters for Chinese, or 3 to 7 words for English) matching the user language.',
    'Output ONLY the title text on a single line, with no quotes, no prefix, no markdown, and no trailing punctuation.',
    '',
    `User request: ${userPart}`,
  ]
  if (assistantPart.length > 0) {
    lines.push(`Assistant summary: ${assistantPart}`)
  }
  return lines.join('\n')
}

/**
 * 管理 Codex 会话自动标题：
 * 1. 优先采纳原生 `thread/name/updated` 与 `thread.name`；
 * 2. 若新会话首轮结束后短延迟内未收到原生标题，使用同一 app-server 内完全隔离的
 *    `ephemeral: true` 轻量线程生成短标题，发射 `{ type: 'title' }` 并回写 `thread/name/set`。
 */
export class CodexTitleGenerator {
  private lastEmittedTitle: string | undefined
  private fallbackAttempted = false
  private fallbackTimer: NodeJS.Timeout | null = null
  private readonly internalThreadIds = new Set<string>()
  private readonly pendingTurns = new Map<string, PendingInternalTurn>()

  constructor(private readonly host: CodexTitleGeneratorHost) {}

  reset(): void {
    this.cancel()
    this.lastEmittedTitle = undefined
    this.fallbackAttempted = false
    this.internalThreadIds.clear()
  }

  cancel(): void {
    if (this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer)
      this.fallbackTimer = null
    }
    for (const [threadId, pending] of this.pendingTurns) {
      clearTimeout(pending.timer)
      this.pendingTurns.delete(threadId)
      pending.resolve('')
    }
  }

  isInternalThread(threadId: string | undefined): boolean {
    return threadId !== undefined && this.internalThreadIds.has(threadId)
  }

  /** 采纳 Codex 原生标题（`thread/name/updated` 或 `thread.name`），取消待触发的兜底生成。 */
  noteNativeTitle(raw: unknown): void {
    const title = normalizeCodexTitle(raw)
    if (title === undefined) return
    if (this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer)
      this.fallbackTimer = null
    }
    this.fallbackAttempted = true
    if (title === this.lastEmittedTitle) return
    this.lastEmittedTitle = title
    this.host.emitEvent({ type: 'title', title })
  }

  /** 消费属于内部兜底标题线程的通知；返回 true 表示已拦截，调用方不得继续转发。 */
  handleNotification(
    threadId: string | undefined,
    method: string,
    record: Record<string, unknown>,
  ): boolean {
    if (threadId === undefined) return false
    if (!this.internalThreadIds.has(threadId)) {
      // 在 thread/start 响应到达前可能先收到 ephemeral thread 的 thread/started：静默识别。
      if (method === 'thread/started' && isRecord(record.thread) && record.thread.ephemeral === true) {
        return true
      }
      return false
    }
    const pending = this.pendingTurns.get(threadId)
    if (pending === undefined) return true
    if (method === 'item/agentMessage/delta' && typeof record.delta === 'string') {
      pending.deltaText += record.delta
      return true
    }
    if (method === 'item/completed' && isRecord(record.item) && record.item.type === 'agentMessage') {
      if (typeof record.item.text === 'string' && record.item.text.length > 0) {
        pending.finalText = record.item.text
      }
      return true
    }
    if (method === 'turn/completed') {
      clearTimeout(pending.timer)
      this.pendingTurns.delete(threadId)
      const text = pending.finalText.length > 0 ? pending.finalText : pending.deltaText
      pending.resolve(text)
    }
    return true
  }

  /** 首轮成功完成后调用：若尚未收到原生标题，等待短窗口后触发一次轻量兜底标题生成。 */
  scheduleFallbackIfNeeded(firstUserPrompt: string | undefined, assistantText: string): void {
    if (
      this.fallbackAttempted ||
      this.lastEmittedTitle !== undefined ||
      firstUserPrompt === undefined ||
      firstUserPrompt.trim().length === 0 ||
      !this.host.isActive()
    ) {
      return
    }
    this.fallbackAttempted = true
    const delayMs = this.host.fallbackDelayMs ?? TITLE_FALLBACK_DELAY_MS
    if (delayMs <= 0) {
      void this.runFallback(firstUserPrompt, assistantText)
      return
    }
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = null
      void this.runFallback(firstUserPrompt, assistantText)
    }, delayMs)
    this.fallbackTimer.unref?.()
  }

  private async runFallback(userPrompt: string, assistantText: string): Promise<void> {
    const mainThreadId = this.host.getMainThreadId()
    if (
      !this.host.isActive() ||
      this.lastEmittedTitle !== undefined ||
      mainThreadId === undefined ||
      mainThreadId.length === 0
    ) {
      return
    }

    const timeoutMs = this.host.generateTimeoutMs ?? TITLE_GENERATE_TIMEOUT_MS
    let tempThreadId: string | undefined
    try {
      const model = this.host.getModel()
      const startParams: Record<string, unknown> = {
        cwd: this.host.getCwd() || process.cwd(),
        ephemeral: true,
        approvalPolicy: 'never',
        sandbox: 'read-only',
        ...(model !== undefined ? { model } : {}),
      }
      const started = await this.host.request('thread/start', startParams, Math.min(timeoutMs, 8_000))
      const thread = isRecord(started) && isRecord(started.thread) ? started.thread : null
      if (thread === null || typeof thread.id !== 'string' || thread.id.length === 0) return
      tempThreadId = thread.id
      if (tempThreadId === mainThreadId) return
      this.internalThreadIds.add(tempThreadId)

      if (!this.host.isActive() || this.lastEmittedTitle !== undefined) return

      const completion = new Promise<string>(resolve => {
        const timer = setTimeout(() => {
          if (tempThreadId !== undefined) this.pendingTurns.delete(tempThreadId)
          resolve('')
        }, timeoutMs)
        timer.unref?.()
        this.pendingTurns.set(tempThreadId!, {
          deltaText: '',
          finalText: '',
          resolve,
          timer,
        })
      })

      await this.host.request(
        'turn/start',
        {
          threadId: tempThreadId,
          input: [{ type: 'text', text: buildTitlePrompt(userPrompt, assistantText) }],
          approvalPolicy: 'never',
          sandboxPolicy: { type: 'readOnly', networkAccess: false },
          ...(model !== undefined ? { model } : {}),
        },
        Math.min(timeoutMs, 8_000),
      )

      const rawText = await completion
      if (!this.host.isActive() || this.lastEmittedTitle !== undefined) return
      const title = normalizeCodexTitle(rawText)
      if (title === undefined) return
      this.lastEmittedTitle = title
      this.host.emitEvent({ type: 'title', title })
      // 同步回写至 Codex 线程持久化名称，便于后续 resume 时原生保留。
      void this.host
        .request('thread/name/set', { threadId: mainThreadId, name: title }, 5_000)
        .catch(() => undefined)
    } catch {
      // 兜底标题失败时静默降级为首句截断，绝不影响主会话。
    } finally {
      if (tempThreadId !== undefined) {
        const pending = this.pendingTurns.get(tempThreadId)
        if (pending !== undefined) {
          clearTimeout(pending.timer)
          this.pendingTurns.delete(tempThreadId)
        }
        // 延迟移除 internalThreadIds，吸收可能迟到的 turn/tokenUsage 尾部通知。
        const idToClean = tempThreadId
        const cleanupTimer = setTimeout(() => {
          this.internalThreadIds.delete(idToClean)
        }, 5_000)
        cleanupTimer.unref?.()
      }
    }
  }
}
