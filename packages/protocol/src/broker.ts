import type { z } from 'zod'

import { brokerMeshOps } from './brokerMeshOps.js'
import type { ProtocolError } from './errors.js'
import type { FrameId, ParseResult } from './frames.js'
import { parseChannelFrame, parseChannelResponse } from './opChannel.js'
import { brokerBotOps, type BrokerBotOps } from './ops/broker/bot.js'
import { brokerChatOps } from './ops/broker/chat.js'
import { brokerCoreOps } from './ops/broker/core.js'
import { brokerFsGitOps } from './ops/broker/fsGit.js'
import { brokerHostAgentOps } from './ops/broker/hostAgent.js'
import { brokerTasksScmOps } from './ops/broker/tasksScm.js'

export * from './brokerBodies.js'

export const brokerDirections = ['broker->gateway', 'gateway->broker'] as const

export type BrokerDirection = (typeof brokerDirections)[number]

export type BrokerOpKind = 'req' | 'evt'

export interface BrokerOpDef {
  kind: BrokerOpKind
  direction: BrokerDirection
  body: z.ZodTypeAny
  response?: z.ZodTypeAny
}

/**
 * broker⇄gateway op 全集。direction 表示发起方向：
 * req 的发起方即 direction 左侧；evt 只由 direction 左侧发出。
 */
export type BrokerOpsMap = typeof brokerCoreOps &
  typeof brokerFsGitOps &
  typeof brokerTasksScmOps &
  typeof brokerChatOps &
  typeof brokerHostAgentOps &
  BrokerBotOps &
  typeof brokerMeshOps

export const brokerOps: BrokerOpsMap = {
  ...brokerCoreOps,
  ...brokerFsGitOps,
  ...brokerTasksScmOps,
  ...brokerChatOps,
  ...brokerHostAgentOps,
  ...brokerBotOps,
  ...brokerMeshOps,
}

export type BrokerOp = keyof typeof brokerOps

type BrokerEntry<T extends BrokerOp> = (typeof brokerOps)[T]

export type BrokerReqOp = {
  [K in BrokerOp]: BrokerEntry<K> extends { kind: 'req' } ? K : never
}[BrokerOp]

export type BrokerEvtOp = {
  [K in BrokerOp]: BrokerEntry<K> extends { kind: 'evt' } ? K : never
}[BrokerOp]

export type BrokerReqBodyMap = { [K in BrokerReqOp]: z.infer<BrokerEntry<K>['body']> }

export type BrokerResBodyMap = { [K in BrokerReqOp]: z.infer<BrokerEntry<K>['response']> }

export type BrokerEvtBodyMap = { [K in BrokerEvtOp]: z.infer<BrokerEntry<K>['body']> }

export type BrokerReqBody<T extends BrokerReqOp> = BrokerReqBodyMap[T]

export type BrokerResBody<T extends BrokerReqOp> = BrokerResBodyMap[T]

export type BrokerEvtBody<T extends BrokerEvtOp> = BrokerEvtBodyMap[T]

/** 按 op 分发的请求帧联合；`BrokerRequestFrame<'exec.start'>` 可直接取到 body 类型。 */
export type BrokerRequestFrame<T extends BrokerReqOp = BrokerReqOp> = {
  [K in T]: { t: 'req'; id: FrameId; op: K; body: BrokerReqBodyMap[K] }
}[T]

export type BrokerResponseFrame<T extends BrokerReqOp = BrokerReqOp> = {
  [K in T]:
    | { t: 'res'; id: FrameId; ok: true; body: BrokerResBodyMap[K] }
    | { t: 'res'; id: FrameId; ok: false; error: ProtocolError }
}[T]

export type BrokerEventFrame<T extends BrokerEvtOp = BrokerEvtOp> = {
  [K in T]: { t: 'evt'; op: K; body: BrokerEvtBodyMap[K] }
}[T]

export type BrokerFrame = BrokerRequestFrame | BrokerResponseFrame | BrokerEventFrame

/**
 * 解析 broker⇄gateway 文本帧。
 *
 * - req/evt：op 必须在 brokerOps 中且 kind 与帧类型一致，body 按 op schema 严格校验。
 * - res：信封里没有 op，只能校验信封；body 需在调用方按 pending id 对应 op 后用
 *   parseBrokerResponse(op, text) 校验。
 * - 未知 op、信封/body 多余字段、类型错误一律拒绝（error.code = BAD_REQUEST）。
 */
export function parseBrokerFrame(text: string): ParseResult<BrokerFrame> {
  return parseChannelFrame<BrokerFrame>(
    'broker',
    brokerOps as unknown as Record<string, BrokerOpDef>,
    text,
  )
}

/**
 * 校验 res 帧的 body：调用方按 id 关联出请求 op 后使用。
 * ok:false 时直接放行（error 已在信封层校验）。
 */
export function parseBrokerResponse<T extends BrokerReqOp>(
  op: T,
  text: string,
): ParseResult<BrokerResponseFrame<T>> {
  return parseChannelResponse<BrokerResponseFrame<T>>(op, brokerOps[op].response, text)
}

/** 便于运行期断言：op 是否属于 broker 协议。 */
export function isBrokerOp(op: string): op is BrokerOp {
  return Object.prototype.hasOwnProperty.call(brokerOps, op)
}

/** 便于运行期断言：请求是否由 origin 一侧发起（req 发起方 / evt 发出方）。 */
export function isBrokerOpFrom(op: BrokerOp, origin: 'broker' | 'gateway'): boolean {
  return brokerOps[op].direction.startsWith(origin)
}
