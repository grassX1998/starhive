import { randomUUID } from 'node:crypto'

import {
  taskRespondPromotionBodySchema,
  type ChatWorkspacePromotionResponseEvent,
  type TaskRespondPromotionResponse,
} from '@starhive/protocol'

import { ChatOpError } from '../errors.js'
import { loadChatState, readChatMeta } from '../log.js'
import { isChatInactive } from './taskLifecycleGuard.js'
import type { ChatManagerOpsContext } from './types.js'

/**
 * 响应工作区晋升确认卡（`workspace_promotion_req`）：
 * - `action: 'dismiss'`：仅记录 `workspace_promotion_res` 关闭确认卡，不发消息唤醒子任务；
 * - `action: 'reject'`：记录 `workspace_promotion_res`，若携带修改意见 `note` 则转发子任务继续完善方案。
 */
export async function handleTaskRespondPromotionOp(
  ctx: ChatManagerOpsContext,
  body: unknown,
): Promise<TaskRespondPromotionResponse> {
  const parsed = taskRespondPromotionBodySchema.safeParse(body)
  if (!parsed.success) {
    throw new ChatOpError('BAD_REQUEST', 'invalid task.respondPromotion body')
  }
  const input = parsed.data
  const meta = await readChatMeta(ctx.root, input.chatId)
  if (meta === null) throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
  if (meta.kind !== 'task') throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持响应工作区晋升请求')
  if (isChatInactive(meta)) throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 不可响应晋升请求')

  const loaded = await loadChatState(ctx.root, meta, { logger: ctx.logger })
  const pendingPromo = loaded.state.promotions.get(input.requestId)
  if (pendingPromo === undefined) {
    const everRequested = loaded.log.events.some(
      entry => entry.event.type === 'workspace_promotion_req' && entry.event.requestId === input.requestId,
    )
    if (!everRequested) {
      throw new ChatOpError('NOT_FOUND', `未找到晋升请求：${input.requestId}`)
    }
    // 幂等放行：已被晋升或先前已响应过，直接返回成功避免前端重复点击报错
    return {
      responded: true,
      chatId: input.chatId,
      requestId: input.requestId,
      action: input.action,
      forwarded: false,
    }
  }

  const trimmedNote = input.note?.trim()
  const resEvent: ChatWorkspacePromotionResponseEvent = {
    type: 'workspace_promotion_res',
    requestId: input.requestId,
    action: input.action,
    ...(trimmedNote !== undefined && trimmedNote.length > 0 ? { note: trimmedNote } : {}),
    by: 'user',
    respondedAt: ctx.now().toISOString(),
  }

  if (ctx.appendAndEmitEvent === undefined) {
    throw new ChatOpError('INTERNAL', 'chat manager does not support appendAndEmitEvent')
  }
  await ctx.appendAndEmitEvent(input.chatId, resEvent)

  let forwarded = false
  if (input.action === 'reject' && trimmedNote !== undefined && trimmedNote.length > 0) {
    const ensured = await ctx.ensureHost(input.chatId)
    const runtime = ctx.runtimeFor(ensured.chatId)
    await ctx.requestHost(runtime, 'send', {
      chatId: ensured.chatId,
      clientMessageId: `promo-reject-${randomUUID().slice(0, 12)}`,
      input: {
        kind: 'prompt',
        text: `[用户暂缓工作区晋升（${input.requestId}）并附带修改意见]\n\n${trimmedNote}\n\n请先留在当前只读工作区，根据上述意见继续完善方案后再申请晋升。`,
      },
      clientProto: 3,
    })
    forwarded = true
    ctx.notifyChatsChanged()
  }

  return {
    responded: true,
    chatId: input.chatId,
    requestId: input.requestId,
    action: input.action,
    forwarded,
  }
}
