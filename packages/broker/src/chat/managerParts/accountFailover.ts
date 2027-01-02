import type { ChatStreamEvent, SubscriptionAccountEngine } from '@starhive/protocol'

import type { TurnAccountFailureDecision } from '../../accounts/clusterState.js'
import type { Logger } from '../../log.js'
import { patchChatMeta, readChatMeta, type ChatMeta } from '../log.js'
import { isRecord } from '../wire.js'

/** 同一回合最多允许自动切换同引擎账号的次数（防无限循环）。 */
export const MAX_TURN_ACCOUNT_FAILOVERS = 2

const RATE_LIMIT_FAILURE_RE =
  /\b429\b|too many requests|rate[ _-]?limit|quota(?: has been)? (?:exceeded|reached|exhausted)|insufficient_quota|usage limit|resource_exhausted|limit reached|at capacity|resets in \d/i

const AUTH_FAILURE_RE =
  /\b401\b(?:\s*unauthorized)?|status(?:\s*code)?[:=\s]+401\b|\bunauthorized\b|\bunauthenticated\b|HOST_AUTH_EXPIRED|invalid_grant|saved token invalid:|refresh_token_expired|token(?:\s+has\s+been)?\s+(?:expired|revoked)|authentication\s+(?:failed|expired|required)/i

export type AccountTurnFailureKind = 'rate_limit' | 'auth'

/** 从错误文案或流式事件分类是否属于可触发账号故障转移的 429/耗尽 或 401/认证失效。 */
export function classifyAccountFailureText(
  message: string,
  errorKind?: string,
): AccountTurnFailureKind | null {
  if (RATE_LIMIT_FAILURE_RE.test(message)) return 'rate_limit'
  if (errorKind === 'auth' || AUTH_FAILURE_RE.test(message)) return 'auth'
  return null
}

/** 从流式事件识别零副作用期的账号故障（`error` 或 `notice{code:'agy_quota'}`）。 */
export function classifyStreamEventAccountFailure(
  event: ChatStreamEvent,
): AccountTurnFailureKind | null {
  if (event.type === 'error') {
    return classifyAccountFailureText(event.message, event.kind)
  }
  if (event.type === 'notice' && event.code === 'agy_quota') {
    return 'rate_limit'
  }
  return null
}

export interface FailoverTurnState {
  sendBody: Record<string, unknown>
  hasSideEffects: boolean
  failoverCount: number
  triedAccountIds: Set<string>
  authRetriedAccounts: Set<string>
  inProgress: boolean
  suppressNextRecordReset: boolean
}

export interface ChatTurnFailoverDeps {
  root: string
  logger: Logger
  now: () => Date
  getActiveAccountId: (chatId: string) => string | undefined
  handleTurnAccountFailure?: (input: {
    engine: SubscriptionAccountEngine
    accountId: string
    accountPinned?: boolean
    failureKind: AccountTurnFailureKind
    excludeAccountIds: readonly string[]
    authRetriedSameAccount?: boolean
  }) => Promise<TurnAccountFailureDecision>
  appendAndEmitEvent: (chatId: string, event: ChatStreamEvent) => Promise<number>
  restartHostForAccountSwitch: (chatId: string) => Promise<boolean>
  resendTurnBody: (body: Record<string, unknown>) => Promise<void>
}

function buildRetrySendBody(
  original: Record<string, unknown>,
  attemptIndex: number,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...original }
  if (typeof next.clientMessageId === 'string' && next.clientMessageId.length > 0) {
    const base = next.clientMessageId.replace(/-fo\d+$/, '')
    next.clientMessageId = `${base}-fo${attemptIndex}`
  }
  return next
}

function isSubscriptionEngine(engine: string): engine is SubscriptionAccountEngine {
  return engine === 'agy' || engine === 'codex'
}

/**
 * 会话回合级零副作用自动故障转移控制器（AC-8）：
 * - 记录当前回合原始 `chat.send` 载荷与副作用标志（收到 `tool_call`/`file_diff`/`approval_req`/`question_req` 即锁死禁止重派）；
 * - 启动期同步失败或零副作用异步流式 429/401 失败时，委托 `AccountService` 冷却/重借/选新号，
 *   写明系统切换提示 `notice` 事件、平滑重建 `agent-host` 并重派本轮消息（每回合最多切换 2 次）。
 */
export class ChatTurnFailoverController {
  private readonly turns = new Map<string, FailoverTurnState>()

  constructor(private readonly deps: ChatTurnFailoverDeps) {}

  /** 在新一轮 `chat.send` 发起前登记可安全重派的原始请求（内部故障重派时不重置计数）。 */
  recordTurnSend(chatId: string, body: unknown, isFailoverResend = false): void {
    if (!isRecord(body)) return
    const existing = this.turns.get(chatId)
    if (existing !== undefined && (isFailoverResend || existing.suppressNextRecordReset)) {
      existing.suppressNextRecordReset = false
      existing.hasSideEffects = false
      return
    }
    this.turns.set(chatId, {
      sendBody: { ...body },
      hasSideEffects: false,
      failoverCount: 0,
      triedAccountIds: new Set(),
      authRetriedAccounts: new Set(),
      inProgress: false,
      suppressNextRecordReset: false,
    })
  }

  clearChat(chatId: string): void {
    this.turns.delete(chatId)
  }

  /**
   * 观察实时事件流：
   * - 任何工具调用 / 文件 diff / 交互审批即标记产生副作用，关闭本轮自动重派；
   * - 零副作用期捕获 429/401 故障时异步触发同引擎自动故障转移。
   */
  observeLiveEvent(chatId: string, event: ChatStreamEvent): void {
    const state = this.turns.get(chatId)
    if (state === undefined) return

    if (
      event.type === 'tool_call' ||
      event.type === 'file_diff' ||
      event.type === 'approval_req' ||
      event.type === 'question_req'
    ) {
      state.hasSideEffects = true
      return
    }
    if (event.type === 'message' && event.message.role === 'assistant') {
      const text = event.message.text.trim()
      if (text.length > 0 && classifyAccountFailureText(text) === null) {
        // 已输出实质性助手回复：视为本轮已产出，不再自动重派
        state.hasSideEffects = true
      }
      return
    }

    const failureKind = classifyStreamEventAccountFailure(event)
    if (failureKind === null) return
    if (state.hasSideEffects || state.inProgress) return
    if (this.deps.handleTurnAccountFailure === undefined) return

    void this.tryHandleFailure(chatId, failureKind).catch(error => {
      this.deps.logger.warn(
        `async account failover failed for ${chatId}: ${(error as Error).message}`,
      )
    })
  }

  /**
   * 同步发送 / 启动期失败接管（例如 `ensureHost` 或 `requestHost('send')` 直接抛 429/401/HOST_AUTH_EXPIRED）：
   * 返回 `true` 表示已成功完成切号或重借并重派本轮消息。
   */
  async tryHandleSyncSendError(chatId: string, error: unknown): Promise<boolean> {
    if (this.deps.handleTurnAccountFailure === undefined) return false
    const message = error instanceof Error ? error.message : String(error)
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : undefined
    const failureKind =
      code === 'HOST_AUTH_EXPIRED' || code === 'UNAUTHORIZED'
        ? 'auth'
        : classifyAccountFailureText(message)
    if (failureKind === null) return false
    return this.tryHandleFailure(chatId, failureKind)
  }

  private async tryHandleFailure(
    chatId: string,
    failureKind: AccountTurnFailureKind,
  ): Promise<boolean> {
    const state = this.turns.get(chatId)
    if (state === undefined || state.hasSideEffects || state.inProgress) return false
    if (this.deps.handleTurnAccountFailure === undefined) return false

    const meta: ChatMeta | null = await readChatMeta(this.deps.root, chatId).catch(() => null)
    if (meta === null || meta.closedAt !== undefined || meta.archived === true) return false
    if (!isSubscriptionEngine(meta.engine)) return false
    if (meta.authMode === 'provider') return false

    const failedAccountId = this.deps.getActiveAccountId(chatId) ?? meta.accountId
    if (failedAccountId === undefined) return false

    const alreadyRetriedAuth = state.authRetriedAccounts.has(failedAccountId)
    if (
      state.failoverCount >= MAX_TURN_ACCOUNT_FAILOVERS &&
      !(failureKind === 'auth' && !alreadyRetriedAuth)
    ) {
      return false
    }

    state.inProgress = true
    try {
      const decision = await this.deps.handleTurnAccountFailure({
        engine: meta.engine,
        accountId: failedAccountId,
        ...(meta.accountPinned === true ? { accountPinned: true } : {}),
        failureKind,
        excludeAccountIds: [...state.triedAccountIds],
        authRetriedSameAccount: alreadyRetriedAuth,
      })

      if (decision.action === 'abort') return false

      if (decision.action === 'retry_same') {
        state.authRetriedAccounts.add(failedAccountId)
        await this.deps.appendAndEmitEvent(chatId, {
          type: 'notice',
          level: 'info',
          code: 'account_failover',
          message: decision.noticeMessage,
        })
        await this.deps.restartHostForAccountSwitch(chatId)
        const retryBody = buildRetrySendBody(state.sendBody, state.failoverCount + 1)
        state.hasSideEffects = false
        state.suppressNextRecordReset = true
        state.inProgress = false
        await this.deps.resendTurnBody(retryBody)
        return true
      }

      if (state.failoverCount >= MAX_TURN_ACCOUNT_FAILOVERS) return false
      state.failoverCount += 1
      state.triedAccountIds.add(decision.previousAccountId)

      await patchChatMeta(this.deps.root, chatId, {
        accountId: decision.nextAccountId,
        updatedAt: this.deps.now().toISOString(),
      })
      await this.deps.appendAndEmitEvent(chatId, {
        type: 'notice',
        level: 'info',
        code: 'account_failover',
        message: decision.noticeMessage,
      })
      const restarted = await this.deps.restartHostForAccountSwitch(chatId)
      if (!restarted) return false

      const retryBody = buildRetrySendBody(state.sendBody, state.failoverCount)
      state.hasSideEffects = false
      state.suppressNextRecordReset = true
      state.inProgress = false
      await this.deps.resendTurnBody(retryBody)
      return true
    } finally {
      state.inProgress = false
    }
  }
}
