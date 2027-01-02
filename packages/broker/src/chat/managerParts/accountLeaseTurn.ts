import type { ChatSummary, SubscriptionAccountEngine } from '@starhive/protocol'

import type { EngineRuntimePin } from '../contracts.js'
import type { ChatMeta } from '../log.js'
import type { ChatManagerOpsContext, ChatRuntime } from './types.js'

/** 构造解析聊天运行时的 pin（同时保留 configRev 与持久化绑定的 accountId）。 */
export function buildChatRuntimePin(meta: ChatMeta): EngineRuntimePin | undefined {
  const hasRev = meta.configRev > 0
  const hasAccount = meta.accountId !== undefined && meta.accountId.length > 0
  if (!hasRev && !hasAccount) return undefined
  return {
    ...(hasRev ? { configRev: meta.configRev } : {}),
    ...(hasAccount ? { accountId: meta.accountId } : {}),
  }
}

async function isRuntimeIdleForRestart(
  ctx: ChatManagerOpsContext,
  runtime: ChatRuntime,
): Promise<boolean> {
  if (runtime.currentTurnId !== null) return false
  try {
    const stateRes = (await ctx.requestHost(runtime, 'state', {})) as {
      summary?: ChatSummary
      runningTools?: number
    }
    const summary = stateRes?.summary
    if (summary === undefined) return false
    return (
      summary.turnState !== 'running' &&
      summary.pendingApprovals === 0 &&
      (stateRes.runningTools ?? 0) === 0 &&
      (summary.runningSubagents ?? 0) === 0 &&
      (summary.runningBgTasks ?? 0) === 0
    )
  } catch {
    return false
  }
}

/**
 * `chat.send` 回合前借用账号租约检查：
 * - 借用 `codex` 剩余 `< 6h`：续借并热覆写 `auth.json`（零进程重启）；
 * - 借用 `agy` 剩余 `< 38m`：续借并在空闲边界复用 `chat.restartEngine` 平滑重建进程（保留 `resumeId`）。
 */
export async function prepareBorrowedAccountBeforeSend(
  ctx: ChatManagerOpsContext,
  chatId: string,
): Promise<void> {
  if (ctx.ensureBorrowedTurnLease === undefined) return
  const runtime = ctx.runtimes.get(chatId)
  if (runtime === undefined || !runtime.connected || runtime.stopping) return
  const active = runtime.runtime
  if (
    active === null ||
    'unavailable' in active ||
    active.accountIsBorrowed !== true ||
    active.accountId === undefined ||
    (active.engine !== 'agy' && active.engine !== 'codex')
  ) {
    return
  }

  const engine: SubscriptionAccountEngine = active.engine
  const check = await ctx.ensureBorrowedTurnLease({
    engine,
    accountId: active.accountId,
    ...(active.accountLeaseExpiresAtMs !== undefined
      ? { currentLeaseExpiresAtMs: active.accountLeaseExpiresAtMs }
      : {}),
  })

  if (check.action === 'ok') return

  if (check.action === 'hot_reloaded') {
    active.accountLeaseExpiresAtMs = check.expiresAtMs
    return
  }

  // agy 不支持热重载磁盘 token：仅在空闲回合边界平滑重建 agent-host 以加载最新租约并保留 resumeId。
  if (ctx.restartHostEngine !== undefined && (await isRuntimeIdleForRestart(ctx, runtime))) {
    ctx.logger.info(
      `restarting idle agy agent-host for ${chatId} to load renewed lease of ${active.accountId}`,
    )
    await ctx.restartHostEngine(runtime)
  }
}
