import type { AdapterEvent } from '../../contracts.js'
import { contentText } from '../shared/acp/acpProtocol.js'
import { isRecord } from '../shared/parse.js'

const TITLE_FALLBACK_DELAY_MS = 1_200
const TITLE_GENERATE_TIMEOUT_MS = 12_000
const TITLE_CLOSE_TIMEOUT_MS = 3_000
const MAX_TITLE_CHARS = 200
const MAX_PROMPT_SNIPPET = 600
const MAX_ASSISTANT_SNIPPET = 400

export interface DshTitleGeneratorHost {
  getMainSessionId(): string | undefined
  getCwd(): string
  isActive(): boolean
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  emitEvent(event: AdapterEvent): void
  fallbackDelayMs?: number
  generateTimeoutMs?: number
}

interface PendingInternalPrompt {
  deltaText: string
}

/** 清洗模型或引擎返回的会话标题（去首尾空白、外层引号、Markdown 标题符号、换行并限长）。 */
export function normalizeDshTitle(raw: unknown): string | undefined {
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
 * 管理 DSH 会话自动标题：
 * 1. 优先采纳原生 `session_info_update.title`；若任务创建时已提供初始标题则直接跳过；
 * 2. 若新建会话首轮结束后短延迟内未收到原生标题，在同一 ACP 连接内起零工具隔离 `session/new`
 *    生成短标题，发射 `{ type: 'title' }` 并在 `finally` 立即 `session/close` 释放，超时 12s 静默降级。
 */
export class DshTitleGenerator {
  private lastEmittedTitle: string | undefined
  private fallbackAttempted = false
  private fallbackTimer: NodeJS.Timeout | null = null
  private readonly internalSessionIds = new Set<string>()
  private readonly pendingPrompts = new Map<string, PendingInternalPrompt>()

  constructor(private readonly host: DshTitleGeneratorHost) {}

  reset(): void {
    this.cancel()
    this.lastEmittedTitle = undefined
    this.fallbackAttempted = false
    this.internalSessionIds.clear()
  }

  cancel(): void {
    if (this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer)
      this.fallbackTimer = null
    }
    this.pendingPrompts.clear()
  }

  /** 标记会话已有初始标题（如 Bot 派发任务），跳过额外的兜底 LLM 调用。 */
  markPreNamed(title: string | undefined): void {
    const normalized = normalizeDshTitle(title)
    if (normalized === undefined) return
    if (this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer)
      this.fallbackTimer = null
    }
    this.lastEmittedTitle = normalized
    this.fallbackAttempted = true
  }

  /** 采纳 DSH 原生标题（`session_info_update.title`），取消待触发的兜底生成。 */
  noteNativeTitle(raw: unknown): void {
    const title = normalizeDshTitle(raw)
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

  /** 消费属于内部兜底标题会话的 `session/update` 通知；返回 true 表示已拦截，调用方不得转发。 */
  handleSessionUpdate(sessionId: string | undefined, update: Record<string, unknown>): boolean {
    if (sessionId === undefined || !this.internalSessionIds.has(sessionId)) return false
    const pending = this.pendingPrompts.get(sessionId)
    if (pending !== undefined && update.sessionUpdate === 'agent_message_chunk') {
      const text = contentText(update.content)
      if (text.length > 0) pending.deltaText += text
    }
    return true
  }

  /** 首轮成功完成后调用：若尚未收到原生标题且非预命名会话，触发一次轻量隔离标题生成。 */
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
    const mainSessionId = this.host.getMainSessionId()
    if (
      !this.host.isActive() ||
      this.lastEmittedTitle !== undefined ||
      mainSessionId === undefined ||
      mainSessionId.length === 0
    ) {
      return
    }

    const timeoutMs = this.host.generateTimeoutMs ?? TITLE_GENERATE_TIMEOUT_MS
    let tempSessionId: string | undefined
    try {
      const started = await this.host.request(
        'session/new',
        { cwd: this.host.getCwd() || process.cwd(), mcpServers: [] },
        Math.min(timeoutMs, 8_000),
      )
      const record = isRecord(started) ? started : null
      if (record === null || typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
        return
      }
      tempSessionId = record.sessionId
      if (tempSessionId === mainSessionId) return
      this.internalSessionIds.add(tempSessionId)

      if (!this.host.isActive() || this.lastEmittedTitle !== undefined) return

      const pending: PendingInternalPrompt = { deltaText: '' }
      this.pendingPrompts.set(tempSessionId, pending)

      await this.host.request(
        'session/prompt',
        {
          sessionId: tempSessionId,
          prompt: [{ type: 'text', text: buildTitlePrompt(userPrompt, assistantText) }],
        },
        timeoutMs,
      )

      if (!this.host.isActive() || this.lastEmittedTitle !== undefined) return
      const title = normalizeDshTitle(pending.deltaText)
      if (title === undefined) return
      this.lastEmittedTitle = title
      this.host.emitEvent({ type: 'title', title })
    } catch {
      // 超时或 RPC 失败时静默降级为首句截断，绝不影响主会话。
    } finally {
      if (tempSessionId !== undefined) {
        this.pendingPrompts.delete(tempSessionId)
        const idToClose = tempSessionId
        if (this.host.isActive()) {
          void this.host
            .request('session/close', { sessionId: idToClose }, TITLE_CLOSE_TIMEOUT_MS)
            .catch(() => undefined)
        }
        const cleanupTimer = setTimeout(() => {
          this.internalSessionIds.delete(idToClose)
        }, 5_000)
        cleanupTimer.unref?.()
      }
    }
  }
}
