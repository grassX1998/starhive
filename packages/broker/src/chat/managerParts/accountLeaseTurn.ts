import type { ChatSummary, SubscriptionAccountEngine } from '@starhive/protocol'

import type { EngineRuntimePin } from '../contracts.js'
import { ChatOpError } from '../errors.js'
import { patchChatMeta, readChatMeta, type ChatMeta } from '../log.js'
import type { ChatManagerOpsContext, ChatRuntime } from './types.js'

/** 构造解析聊天运行时的 pin（保留 configRev、持久化绑定的 accountId 与手动锁定标记）。 */
export function buildChatRuntimePin(meta: ChatMeta): EngineRuntimePin | undefined {
  const hasRev = meta.configRev > 0
  const hasAccount = meta.accountId !== undefined && meta.accountId.length > 0
  const hasPinned = meta.accountPinned === true
  if (!hasRev && !hasAccount && !hasPinned) return undefined
  return {
    ...(hasRev ? { configRev: meta.configRev } : {}),
    ...(hasAccount ? { accountId: meta.accountId } : {}),
    ...(hasPinned ? { accountPinned: true } : {}),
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
 * `chat.send` 回合前账号预检与借用租约检查：
 * 1. 回合前预检：若当前绑定账号已禁用/取消共享/过期/冷却/耗尽/离线无缓存，
 *    - `accountPinned: true`：直接拒绝发送并明确报错引导，绝不自动切号；
 *    - 未锁定：自动切换同引擎下一个可用账号、持久化 `meta.accountId`、写入切换提示并重建 `agent-host`；
 * 2. 借用态租约续期：
 *    - `codex` 剩余 `< 6h`：续借并热覆写 `auth.json`（零进程重启）；
 *    - `agy` 剩余 `< 38m`：续借并在空闲边界复用 `chat.restartEngine` 平滑重建进程（保留 `resumeId`）。
 */
export async function prepareBorrowedAccountBeforeSend(
  ctx: ChatManagerOpsContext,
  chatId: string,
): Promise<void> {
  if (ctx.preflightTurnAccount === undefined && ctx.ensureBorrowedTurnLease === undefined) return
  const runtime = ctx.runtimes?.get(chatId)
  const meta = await readChatMeta(ctx.root, chatId).catch(() => null)
  const active =
    runtime !== undefined && runtime.runtime !== null && !('unavailable' in runtime.runtime)
      ? runtime.runtime
      : null
  const engineCandidate = active?.engine ?? meta?.engine
  const boundAccountId = active?.accountId ?? meta?.accountId

  if (
    ctx.preflightTurnAccount !== undefined &&
    boundAccountId !== undefined &&
    (engineCandidate === 'agy' || engineCandidate === 'codex') &&
    meta?.authMode !== 'provider'
  ) {
    const preflight = ctx.preflightTurnAccount({
      engine: engineCandidate,
      accountId: boundAccountId,
      ...(meta?.accountPinned === true ? { accountPinned: true } : {}),
    })
    if (preflight.action === 'blocked') {
      throw new ChatOpError(
        'BAD_REQUEST',
        preflight.reason ?? `已锁定账号 ${boundAccountId} 当前不可用，请切换账号或解除锁定`,
      )
    }
    if (preflight.action === 'switch' && preflight.nextAccountId !== undefined) {
      await patchChatMeta(ctx.root, chatId, {
        accountId: preflight.nextAccountId,
        updatedAt: ctx.now().toISOString(),
      })
      const reasonSuffix = preflight.reason !== undefined ? `（${preflight.reason}）` : ''
      await ctx.appendAndEmitEvent?.(chatId, {
        type: 'notice',
        level: 'info',
        code: 'account_switched',
        message: `原账号「${preflight.previousLabel ?? boundAccountId}」不可用${reasonSuffix}，已自动切换至「${preflight.nextLabel ?? preflight.nextAccountId}」继续`,
      })
      if (
        runtime !== undefined &&
        runtime.connected &&
        !runtime.stopping &&
        ctx.restartHostEngine !== undefined &&
        (await isRuntimeIdleForRestart(ctx, runtime))
      ) {
        ctx.logger.info(
          `restarting idle ${engineCandidate} agent-host for ${chatId} to switch account ${boundAccountId} -> ${preflight.nextAccountId}`,
        )
        await ctx.restartHostEngine(runtime)
      }
      return
    }
  }

  if (ctx.ensureBorrowedTurnLease === undefined) return
  if (runtime === undefined || !runtime.connected || runtime.stopping) return
  if (
    active === null ||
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
