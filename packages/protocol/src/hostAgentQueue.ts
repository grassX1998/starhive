import { z } from 'zod'

import { nonEmptyStringSchema } from './common.js'
import { MAX_CHAT_QUEUE_ITEMS } from './constants.js'
import { chatQueueItemSchema } from './chatSchemas/state.js'

/**
 * Host Agent 运行中插话（steer）与排队（queue）协议（hostAgent.queue.v1）。
 *
 * - 队列项形状与 Chat 队列项（`chatQueueItemSchema`）完全一致，Web 可直接复用队列条组件；
 *   Host Agent 只会使用 `delivery: 'queue' | 'steer'` 与 `state: 'queued'`。
 * - 队列仅保存在 broker 内存中（对齐普通 Task），broker 重启后清空。
 */

/** Host Agent 支持的运行中发送策略。 */
export const HOST_AGENT_DELIVERIES = ['queue', 'steer'] as const

export const hostAgentDeliverySchema = z.enum(HOST_AGENT_DELIVERIES)

export type HostAgentDelivery = z.infer<typeof hostAgentDeliverySchema>

/**
 * 带 delivery 的 `hostAgent.send` 的受理结果：
 * - `started`：Host 空闲，已立即开始新一轮；
 * - `queued`：已进入排队（含后台事件轮运行中收到的插话自动转排队）；
 * - `steered`：已挂起，等待注入当前用户轮的下一次模型调用。
 */
export const HOST_AGENT_SEND_OUTCOMES = ['started', 'queued', 'steered'] as const

export const hostAgentSendOutcomeSchema = z.enum(HOST_AGENT_SEND_OUTCOMES)

export type HostAgentSendOutcome = z.infer<typeof hostAgentSendOutcomeSchema>

export const MAX_HOST_AGENT_QUEUE_ITEMS = MAX_CHAT_QUEUE_ITEMS

export const hostAgentQueueItemSchema = chatQueueItemSchema

export type HostAgentQueueItem = z.infer<typeof hostAgentQueueItemSchema>

export const hostAgentQueueItemsSchema = z
  .array(hostAgentQueueItemSchema)
  .max(MAX_HOST_AGENT_QUEUE_ITEMS)

export const HOST_AGENT_QUEUE_EDIT_OPS = ['cancel', 'steer', 'replace'] as const

export const hostAgentQueueEditOpSchema = z.enum(HOST_AGENT_QUEUE_EDIT_OPS)

export type HostAgentQueueEditOp = z.infer<typeof hostAgentQueueEditOpSchema>

/**
 * 不做 superRefine，保持 ZodObject 以便 UI 侧 `withDeviceId` 扩展；
 * 「replace 必须带 text、其余 op 不得带 text」由 broker 在受理时校验。
 */
export function buildHostAgentQueueEditBodySchema<S extends z.ZodTypeAny>(scopeSchema: S) {
  return z
    .object({
      scope: scopeSchema,
      clientMessageId: nonEmptyStringSchema.max(128),
      version: z.number().int().nonnegative(),
      op: hostAgentQueueEditOpSchema,
      text: z.string().min(1).max(32_000).optional(),
    })
    .strict()
}

/** 未协商 hostAgent.queue.v1 的对端：剥离 subscribe 响应中的 queue 字段。 */
export function stripHostAgentSubscribeQueue<T extends { queue?: unknown }>(
  response: T,
): Omit<T, 'queue'> {
  if (!('queue' in response)) return response
  const { queue: _queue, ...rest } = response
  return rest
}

/** 是否为需要额外协商 hostAgent.queue.v1 的请求（queueEdit，或带 delivery 的 send）。 */
export function isHostAgentQueueV1Request(op: string, body: unknown): boolean {
  if (op === 'hostAgent.queueEdit') return true
  if (op !== 'hostAgent.send' || typeof body !== 'object' || body === null) return false
  const rec = body as { delivery?: unknown; clientMessageId?: unknown }
  return rec.delivery !== undefined || rec.clientMessageId !== undefined
}
