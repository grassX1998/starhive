import { z } from 'zod'

import {
  deviceToolsSchema,
  emptyObjectSchema,
  execExitReasonSchema,
  execStreamSchema,
  metricsSchema,
  nonEmptyStringSchema,
  sessionInfoSchema,
  sessionKindSchema,
  tailnetInfoSchema,
  termClosedReasonSchema,
  updatePhaseSchema,
  updateReceiptSchema,
  u32Schema,
} from './common.js'
import type { ProtocolError } from './errors.js'
import {
  envelopeSchema,
  formatIssues,
  parseFailure,
  parseJson,
  responseEnvelopeSchema,
  type FrameId,
  type ParseResult,
} from './frames.js'

/** 空 ack：broker 对无返回值的 req 回 `{}`。 */
export const ackBodySchema = emptyObjectSchema

export const heartbeatBodySchema = z
  .object({
    metrics: metricsSchema,
  })
  .strict()

export const helloBodySchema = z
  .object({
    protocol: z.number().int().positive(),
    version: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    /** 设备用户 home 目录（Web 新建会话的默认工作目录）。 */
    home: nonEmptyStringSchema.optional(),
    tools: deviceToolsSchema.optional(),
    /** 设备 tailnet 身份；未安装/未入网时为 null，旧 broker 省略。 */
    tailnet: tailnetInfoSchema.nullable().optional(),
    update: updateReceiptSchema.optional(),
  })
  .strict()

/** broker 可调参数（推送到设备并经 config.applied 确认）。 */
export const brokerConfigParamsSchema = z
  .object({
    heartbeatIntervalMs: z.number().int().positive().optional(),
    onlineTimeoutMs: z.number().int().positive().optional(),
    maxWsBufferedBytes: z.number().int().positive().optional(),
  })
  .strict()

export const brokerConfigSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    params: brokerConfigParamsSchema,
  })
  .strict()

export const helloResponseSchema = z
  .object({
    connGen: u32Schema,
    config: brokerConfigSchema,
  })
  .strict()

export const execStartBodySchema = z
  .object({
    execId: nonEmptyStringSchema,
    cmd: nonEmptyStringSchema,
    cwd: nonEmptyStringSchema.optional(),
    timeoutMs: z.number().int().positive().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict()

export const execStartResponseSchema = z.object({ execId: nonEmptyStringSchema }).strict()

export const execKillBodySchema = z.object({ execId: nonEmptyStringSchema }).strict()

export const execOutputBodySchema = z
  .object({
    execId: nonEmptyStringSchema,
    stream: execStreamSchema,
    data: z.string(),
    truncated: z.boolean().optional(),
  })
  .strict()

export const execExitBodySchema = z
  .object({
    execId: nonEmptyStringSchema,
    code: z.number().int().nullable(),
    signal: z.string().nullable(),
    reason: execExitReasonSchema,
  })
  .strict()

export const sessionListBodySchema = z.object({}).strict()

export const sessionListResponseSchema = z.object({ sessions: z.array(sessionInfoSchema) }).strict()

export const sessionCreateBodySchema = z
  .object({
    kind: sessionKindSchema,
    cwd: nonEmptyStringSchema,
    name: nonEmptyStringSchema.optional(),
  })
  .strict()

export const sessionCreateResponseSchema = z.object({ session: sessionInfoSchema }).strict()

export const sessionKillBodySchema = z.object({ name: nonEmptyStringSchema }).strict()

export const termOpenBodySchema = z
  .object({
    channel: u32Schema,
    session: nonEmptyStringSchema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

export const termResizeBodySchema = z
  .object({
    channel: u32Schema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

export const termCloseBodySchema = z.object({ channel: u32Schema }).strict()

export const termClosedBodySchema = z
  .object({
    channel: u32Schema,
    reason: termClosedReasonSchema,
  })
  .strict()

export const brokerUpdateBodySchema = z
  .object({
    updateId: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
  })
  .strict()

export const updateProgressBodySchema = z
  .object({
    updateId: nonEmptyStringSchema,
    phase: updatePhaseSchema,
    detail: z.string().optional(),
  })
  .strict()

export const updateFailedBodySchema = z
  .object({
    updateId: nonEmptyStringSchema,
    phase: updatePhaseSchema,
    detail: z.string().optional(),
  })
  .strict()

export const configUpdateBodySchema = z
  .object({
    rev: z.number().int().nonnegative(),
    params: brokerConfigParamsSchema,
  })
  .strict()

export const configAppliedBodySchema = z.object({ rev: z.number().int().nonnegative() }).strict()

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
export const brokerOps = {
  hello: {
    kind: 'req',
    direction: 'broker->gateway',
    body: helloBodySchema,
    response: helloResponseSchema,
  },
  heartbeat: {
    kind: 'req',
    direction: 'broker->gateway',
    body: heartbeatBodySchema,
    response: ackBodySchema,
  },
  'exec.start': {
    kind: 'req',
    direction: 'gateway->broker',
    body: execStartBodySchema,
    response: execStartResponseSchema,
  },
  'exec.kill': {
    kind: 'req',
    direction: 'gateway->broker',
    body: execKillBodySchema,
    response: ackBodySchema,
  },
  'session.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sessionListBodySchema,
    response: sessionListResponseSchema,
  },
  'session.create': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sessionCreateBodySchema,
    response: sessionCreateResponseSchema,
  },
  'session.kill': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sessionKillBodySchema,
    response: ackBodySchema,
  },
  'term.open': {
    kind: 'req',
    direction: 'gateway->broker',
    body: termOpenBodySchema,
    response: ackBodySchema,
  },
  'term.resize': {
    kind: 'req',
    direction: 'gateway->broker',
    body: termResizeBodySchema,
    response: ackBodySchema,
  },
  'term.close': {
    kind: 'req',
    direction: 'gateway->broker',
    body: termCloseBodySchema,
    response: ackBodySchema,
  },
  'broker.update': {
    kind: 'req',
    direction: 'gateway->broker',
    body: brokerUpdateBodySchema,
    response: ackBodySchema,
  },
  'config.update': {
    kind: 'req',
    direction: 'gateway->broker',
    body: configUpdateBodySchema,
    response: ackBodySchema,
  },
  'exec.output': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: execOutputBodySchema,
  },
  'exec.exit': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: execExitBodySchema,
  },
  'term.closed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: termClosedBodySchema,
  },
  'update.progress': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: updateProgressBodySchema,
  },
  'update.failed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: updateFailedBodySchema,
  },
  'config.applied': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: configAppliedBodySchema,
  },
} as const satisfies Record<string, BrokerOpDef>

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

function lookupBrokerOp(op: string): BrokerOpDef | undefined {
  return (brokerOps as Record<string, BrokerOpDef>)[op]
}

/**
 * 解析 broker⇄gateway 文本帧。
 *
 * - req/evt：op 必须在 brokerOps 中且 kind 与帧类型一致，body 按 op schema 严格校验。
 * - res：信封里没有 op，只能校验信封；body 需在调用方按 pending id 对应 op 后用
 *   parseBrokerResponse(op, text) 校验。
 * - 未知 op、信封/body 多余字段、类型错误一律拒绝（error.code = BAD_REQUEST）。
 */
export function parseBrokerFrame(text: string): ParseResult<BrokerFrame> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = envelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  const frame = envelope.data
  if (frame.t === 'res') {
    return { ok: true, frame: frame as BrokerResponseFrame }
  }
  const def = lookupBrokerOp(frame.op)
  if (def === undefined || def.kind !== frame.t) {
    return parseFailure(`unknown or mismatched broker ${frame.t} op: ${frame.op}`)
  }
  const body = def.body.safeParse(frame.body)
  if (!body.success) {
    return parseFailure(`${frame.op} body: ${formatIssues(body.error)}`)
  }
  if (frame.t === 'req') {
    return {
      ok: true,
      frame: {
        t: 'req',
        id: frame.id,
        op: frame.op as BrokerReqOp,
        body: body.data,
      } as BrokerRequestFrame,
    }
  }
  return {
    ok: true,
    frame: { t: 'evt', op: frame.op as BrokerEvtOp, body: body.data } as BrokerEventFrame,
  }
}

/**
 * 校验 res 帧的 body：调用方按 id 关联出请求 op 后使用。
 * ok:false 时直接放行（error 已在信封层校验）。
 */
export function parseBrokerResponse<T extends BrokerReqOp>(
  op: T,
  text: string,
): ParseResult<BrokerResponseFrame<T>> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = responseEnvelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  if (!envelope.data.ok) {
    return { ok: true, frame: envelope.data as BrokerResponseFrame<T> }
  }
  const body = brokerOps[op].response.safeParse(envelope.data.body)
  if (!body.success) {
    return parseFailure(`${op} response body: ${formatIssues(body.error)}`)
  }
  return {
    ok: true,
    frame: {
      t: 'res',
      id: envelope.data.id,
      ok: true,
      body: body.data,
    } as BrokerResponseFrame<T>,
  }
}

/** 便于运行期断言：op 是否属于 broker 协议。 */
export function isBrokerOp(op: string): op is BrokerOp {
  return Object.prototype.hasOwnProperty.call(brokerOps, op)
}

/** 便于运行期断言：请求是否由 origin 一侧发起（req 发起方 / evt 发出方）。 */
export function isBrokerOpFrom(op: BrokerOp, origin: 'broker' | 'gateway'): boolean {
  return brokerOps[op].direction.startsWith(origin)
}
