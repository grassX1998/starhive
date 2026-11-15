import { z } from 'zod'

import {
  deviceSummarySchema,
  emptyObjectSchema,
  execExitReasonSchema,
  execStreamSchema,
  nonEmptyStringSchema,
  termClosedReasonSchema,
  updateRecordSchema,
  u32Schema,
} from './common.js'
import { protocolErrorSchema, type ProtocolError } from './errors.js'
import {
  envelopeSchema,
  formatIssues,
  parseFailure,
  parseJson,
  responseEnvelopeSchema,
  type FrameId,
  type ParseResult,
} from './frames.js'

/** 订阅设备状态：deviceIds 省略或为空表示订阅全部设备（整体替换订阅集）。 */
export const devicesSubscribeBodySchema = z
  .object({
    deviceIds: z.array(nonEmptyStringSchema).optional(),
  })
  .strict()

export const devicesSubscribeResponseSchema = z.object({ devices: z.array(deviceSummarySchema) }).strict()

/** 一个待恢复的终端标签。 */
export const resumeTerminalSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    session: nonEmptyStringSchema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

/** /ws/ui 重连后的 resume：重新订阅设备/升级，并请求 gateway 重开终端。 */
export const resumeBodySchema = z
  .object({
    deviceIds: z.array(nonEmptyStringSchema).optional(),
    updateIds: z.array(nonEmptyStringSchema).optional(),
    terminals: z.array(resumeTerminalSchema).optional(),
  })
  .strict()

export const resumedTerminalSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    session: nonEmptyStringSchema,
    channel: u32Schema,
  })
  .strict()

/** resume 时未能重开的终端及原因（如会话已不存在、设备离线）。 */
export const failedTerminalSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    session: nonEmptyStringSchema,
    error: protocolErrorSchema,
  })
  .strict()

export const resumeResponseSchema = z
  .object({
    devices: z.array(deviceSummarySchema),
    updates: z.array(updateRecordSchema),
    terminals: z.array(resumedTerminalSchema),
    failedTerminals: z.array(failedTerminalSchema).optional(),
  })
  .strict()

export const uiTermOpenBodySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    session: nonEmptyStringSchema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

export const uiTermOpenResponseSchema = z.object({ channel: u32Schema }).strict()

export const uiTermResizeBodySchema = z
  .object({
    channel: u32Schema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

export const uiTermCloseBodySchema = z.object({ channel: u32Schema }).strict()

export const uiDeviceStatusBodySchema = z.object({ device: deviceSummarySchema }).strict()

/** 设备已被移除（凭据吊销、列表删除）。 */
export const uiDeviceRemovedBodySchema = z.object({ deviceId: nonEmptyStringSchema }).strict()

export const uiExecOutputBodySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    execId: nonEmptyStringSchema,
    stream: execStreamSchema,
    data: z.string(),
    truncated: z.boolean().optional(),
  })
  .strict()

export const uiExecExitBodySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    execId: nonEmptyStringSchema,
    code: z.number().int().nullable(),
    signal: z.string().nullable(),
    reason: execExitReasonSchema,
  })
  .strict()

export const uiTermClosedBodySchema = z
  .object({
    channel: u32Schema,
    reason: termClosedReasonSchema,
  })
  .strict()

export const uiUpdateStatusBodySchema = z.object({ update: updateRecordSchema }).strict()

export const uiDirections = ['browser->gateway', 'gateway->browser'] as const

export type UiDirection = (typeof uiDirections)[number]

export type UiOpKind = 'req' | 'evt'

export interface UiOpDef {
  kind: UiOpKind
  direction: UiDirection
  body: z.ZodTypeAny
  response?: z.ZodTypeAny
}

/** /ws/ui op 全集。req 由浏览器发起；evt 由 gateway 推送。 */
export const uiOps = {
  'devices.subscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: devicesSubscribeBodySchema,
    response: devicesSubscribeResponseSchema,
  },
  resume: {
    kind: 'req',
    direction: 'browser->gateway',
    body: resumeBodySchema,
    response: resumeResponseSchema,
  },
  'term.open': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermOpenBodySchema,
    response: uiTermOpenResponseSchema,
  },
  'term.resize': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermResizeBodySchema,
    response: emptyObjectSchema,
  },
  'term.close': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermCloseBodySchema,
    response: emptyObjectSchema,
  },
  'device.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiDeviceStatusBodySchema,
  },
  'device.removed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiDeviceRemovedBodySchema,
  },
  'exec.output': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiExecOutputBodySchema,
  },
  'exec.exit': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiExecExitBodySchema,
  },
  'term.closed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiTermClosedBodySchema,
  },
  'update.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiUpdateStatusBodySchema,
  },
} as const satisfies Record<string, UiOpDef>

export type UiOp = keyof typeof uiOps

type UiEntry<T extends UiOp> = (typeof uiOps)[T]

export type UiReqOp = {
  [K in UiOp]: UiEntry<K> extends { kind: 'req' } ? K : never
}[UiOp]

export type UiEvtOp = {
  [K in UiOp]: UiEntry<K> extends { kind: 'evt' } ? K : never
}[UiOp]

export type UiReqBodyMap = { [K in UiReqOp]: z.infer<UiEntry<K>['body']> }

export type UiResBodyMap = { [K in UiReqOp]: z.infer<UiEntry<K>['response']> }

export type UiEvtBodyMap = { [K in UiEvtOp]: z.infer<UiEntry<K>['body']> }

export type UiReqBody<T extends UiReqOp> = UiReqBodyMap[T]

export type UiResBody<T extends UiReqOp> = UiResBodyMap[T]

export type UiEvtBody<T extends UiEvtOp> = UiEvtBodyMap[T]

export type UiRequestFrame<T extends UiReqOp = UiReqOp> = {
  [K in T]: { t: 'req'; id: FrameId; op: K; body: UiReqBodyMap[K] }
}[T]

export type UiResponseFrame<T extends UiReqOp = UiReqOp> = {
  [K in T]:
    | { t: 'res'; id: FrameId; ok: true; body: UiResBodyMap[K] }
    | { t: 'res'; id: FrameId; ok: false; error: ProtocolError }
}[T]

export type UiEventFrame<T extends UiEvtOp = UiEvtOp> = {
  [K in T]: { t: 'evt'; op: K; body: UiEvtBodyMap[K] }
}[T]

export type UiFrame = UiRequestFrame | UiResponseFrame | UiEventFrame

function lookupUiOp(op: string): UiOpDef | undefined {
  return (uiOps as Record<string, UiOpDef>)[op]
}

/**
 * 解析 /ws/ui 文本帧；语义同 parseBrokerFrame：
 * req/evt 严格按 op 校验 body，res 只能校验信封（body 用 parseUiResponse 校验）。
 */
export function parseUiFrame(text: string): ParseResult<UiFrame> {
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
    return { ok: true, frame: frame as UiResponseFrame }
  }
  const def = lookupUiOp(frame.op)
  if (def === undefined || def.kind !== frame.t) {
    return parseFailure(`unknown or mismatched ui ${frame.t} op: ${frame.op}`)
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
        op: frame.op as UiReqOp,
        body: body.data,
      } as UiRequestFrame,
    }
  }
  return {
    ok: true,
    frame: { t: 'evt', op: frame.op as UiEvtOp, body: body.data } as UiEventFrame,
  }
}

/** 调用方按 id 关联出请求 op 后，用它校验 res body。 */
export function parseUiResponse<T extends UiReqOp>(
  op: T,
  text: string,
): ParseResult<UiResponseFrame<T>> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = responseEnvelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  if (!envelope.data.ok) {
    return { ok: true, frame: envelope.data as UiResponseFrame<T> }
  }
  const body = uiOps[op].response.safeParse(envelope.data.body)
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
    } as UiResponseFrame<T>,
  }
}

/** 便于运行期断言：op 是否属于 /ws/ui 协议。 */
export function isUiOp(op: string): op is UiOp {
  return Object.prototype.hasOwnProperty.call(uiOps, op)
}

/** 便于运行期断言：请求是否由 origin 一侧发起 / 事件是否由 origin 一侧推送。 */
export function isUiOpFrom(op: UiOp, origin: 'browser' | 'gateway'): boolean {
  return uiOps[op].direction.startsWith(origin)
}
