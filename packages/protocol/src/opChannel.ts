import { z } from 'zod'

import {
  envelopeSchema,
  formatIssues,
  parseFailure,
  parseJson,
  responseEnvelopeSchema,
  type ParseResult,
} from './frames.js'

export interface ChannelOpDef {
  kind: 'req' | 'evt'
  direction: string
  body: z.ZodTypeAny
  response?: z.ZodTypeAny
}

const strictPreservedSchemas = new WeakSet<z.ZodTypeAny>()
const forwardCompatibleCache = new WeakMap<z.ZodTypeAny, z.ZodTypeAny>()

/**
 * 标记敏感响应 DTO 在前向兼容放宽转换时保持 `.strict()`（例如严禁透出明文 token 的账号摘要）。
 */
export function markStrictResponseSchema<T extends z.ZodTypeAny>(schema: T): T {
  strictPreservedSchemas.add(schema)
  return schema
}

/**
 * 将响应 / 服务端推送事件 schema 递归转为前向兼容模式（未知字段自动 strip，不再因新增字段报 Unrecognized key）：
 * - 空对象 schema（如 emptyObjectSchema）与显式标记的敏感 DTO 保持 `.strict()`；
 * - 其余字段类型、必填约束、min/max、refine/superRefine 等校验规则完整保留；
 * - 仅用于响应（res）与事件（evt）接收侧，不修改原 schema 定义（req 入参保持 strict）。
 */
export function toForwardCompatibleSchema<T extends z.ZodTypeAny>(schema: T): T
export function toForwardCompatibleSchema<
  T extends { safeParse: (value: unknown) => unknown },
>(schema: T): T
export function toForwardCompatibleSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  if (strictPreservedSchemas.has(schema)) return schema
  const cached = forwardCompatibleCache.get(schema)
  if (cached !== undefined) return cached

  let result: z.ZodTypeAny = schema
  if (schema instanceof z.ZodObject) {
    const rawShape = schema.shape as Record<string, z.ZodTypeAny>
    const keys = Object.keys(rawShape)
    if (keys.length === 0) {
      result = schema
    } else {
      const nextShape: Record<string, z.ZodTypeAny> = {}
      let changed = schema._def.unknownKeys === 'strict'
      for (const key of keys) {
        const prop = rawShape[key]!
        const nextProp = toForwardCompatibleSchema(prop)
        nextShape[key] = nextProp
        if (nextProp !== prop) changed = true
      }
      if (changed) {
        const base = z.object(nextShape)
        result = schema._def.catchall instanceof z.ZodNever ? base : base.catchall(toForwardCompatibleSchema(schema._def.catchall))
      }
    }
  } else if (schema instanceof z.ZodArray) {
    const nextElem = toForwardCompatibleSchema(schema._def.type)
    if (nextElem !== schema._def.type) {
      result = new z.ZodArray({ ...schema._def, type: nextElem })
    }
  } else if (schema instanceof z.ZodOptional) {
    const nextInner = toForwardCompatibleSchema(schema._def.innerType)
    if (nextInner !== schema._def.innerType) {
      result = new z.ZodOptional({ ...schema._def, innerType: nextInner })
    }
  } else if (schema instanceof z.ZodNullable) {
    const nextInner = toForwardCompatibleSchema(schema._def.innerType)
    if (nextInner !== schema._def.innerType) {
      result = new z.ZodNullable({ ...schema._def, innerType: nextInner })
    }
  } else if (schema instanceof z.ZodDefault) {
    const nextInner = toForwardCompatibleSchema(schema._def.innerType)
    if (nextInner !== schema._def.innerType) {
      result = new z.ZodDefault({ ...schema._def, innerType: nextInner })
    }
  } else if (schema instanceof z.ZodReadonly) {
    const nextInner = toForwardCompatibleSchema(schema._def.innerType)
    if (nextInner !== schema._def.innerType) {
      result = new z.ZodReadonly({ ...schema._def, innerType: nextInner })
    }
  } else if (schema instanceof z.ZodCatch) {
    const nextInner = toForwardCompatibleSchema(schema._def.innerType)
    if (nextInner !== schema._def.innerType) {
      result = new z.ZodCatch({ ...schema._def, innerType: nextInner })
    }
  } else if (schema instanceof z.ZodUnion) {
    const options = schema._def.options as readonly z.ZodTypeAny[]
    const nextOptions = options.map(opt => toForwardCompatibleSchema(opt))
    if (nextOptions.some((opt, idx) => opt !== options[idx])) {
      result = new z.ZodUnion({
        ...schema._def,
        options: nextOptions as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]],
      })
    }
  } else if (schema instanceof z.ZodDiscriminatedUnion) {
    const options = schema._def.options as readonly z.ZodDiscriminatedUnionOption<string>[]
    const nextOptions = options.map(
      opt => toForwardCompatibleSchema(opt) as z.ZodDiscriminatedUnionOption<string>,
    )
    if (nextOptions.some((opt, idx) => opt !== options[idx])) {
      result = z.discriminatedUnion(
        schema._def.discriminator,
        nextOptions as [
          z.ZodDiscriminatedUnionOption<string>,
          ...z.ZodDiscriminatedUnionOption<string>[],
        ],
      )
    }
  } else if (schema instanceof z.ZodRecord) {
    const nextKey = toForwardCompatibleSchema(schema._def.keyType)
    const nextVal = toForwardCompatibleSchema(schema._def.valueType)
    if (nextKey !== schema._def.keyType || nextVal !== schema._def.valueType) {
      result = new z.ZodRecord({
        ...schema._def,
        keyType: nextKey as z.KeySchema,
        valueType: nextVal,
      })
    }
  } else if (schema instanceof z.ZodTuple) {
    const items = schema._def.items as readonly z.ZodTypeAny[]
    const nextItems = items.map(item => toForwardCompatibleSchema(item))
    const nextRest = schema._def.rest !== null ? toForwardCompatibleSchema(schema._def.rest) : null
    if (nextItems.some((item, idx) => item !== items[idx]) || nextRest !== schema._def.rest) {
      result = new z.ZodTuple({
        ...schema._def,
        items: nextItems as [z.ZodTypeAny, ...z.ZodTypeAny[]],
        rest: nextRest,
      })
    }
  } else if (schema instanceof z.ZodIntersection) {
    const nextLeft = toForwardCompatibleSchema(schema._def.left)
    const nextRight = toForwardCompatibleSchema(schema._def.right)
    if (nextLeft !== schema._def.left || nextRight !== schema._def.right) {
      result = new z.ZodIntersection({ ...schema._def, left: nextLeft, right: nextRight })
    }
  } else if (schema instanceof z.ZodEffects) {
    const nextInner = toForwardCompatibleSchema(schema._def.schema)
    if (nextInner !== schema._def.schema) {
      result = new z.ZodEffects({ ...schema._def, schema: nextInner })
    }
  } else if (schema instanceof z.ZodPipeline) {
    const nextIn = toForwardCompatibleSchema(schema._def.in)
    const nextOut = toForwardCompatibleSchema(schema._def.out)
    if (nextIn !== schema._def.in || nextOut !== schema._def.out) {
      result = new z.ZodPipeline({ ...schema._def, in: nextIn, out: nextOut })
    }
  } else if (schema instanceof z.ZodLazy) {
    result = z.lazy(() => toForwardCompatibleSchema(schema._def.getter()))
  }

  forwardCompatibleCache.set(schema, result)
  return result
}

/** 通道共享的文本帧解析器（broker 与 ui 共用）。 */
export function parseChannelFrame<TFrame>(
  channelName: string,
  ops: Readonly<Record<string, ChannelOpDef>>,
  text: string,
): ParseResult<TFrame> {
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
    return { ok: true, frame: frame as TFrame }
  }
  const def = Object.prototype.hasOwnProperty.call(ops, frame.op) ? ops[frame.op] : undefined
  if (def === undefined || def.kind !== frame.t) {
    return parseFailure(
      `unknown or mismatched ${channelName} ${frame.t} op: ${frame.op}`,
      frame.t === 'req'
        ? { t: 'req', op: frame.op, id: frame.id }
        : { t: 'evt', op: frame.op },
    )
  }
  const bodySchema = frame.t === 'evt' ? toForwardCompatibleSchema(def.body) : def.body
  const body = bodySchema.safeParse(frame.body)
  if (!body.success) {
    return parseFailure(`${frame.op} body: ${formatIssues(body.error)}`)
  }
  if (frame.t === 'req') {
    return {
      ok: true,
      frame: {
        t: 'req',
        id: frame.id,
        op: frame.op,
        body: body.data,
      } as TFrame,
    }
  }
  return {
    ok: true,
    frame: { t: 'evt', op: frame.op, body: body.data } as TFrame,
  }
}

/** 通道共享的响应帧 body 校验器（broker 与 ui 共用）。 */
export function parseChannelResponse<TResFrame>(
  op: string,
  responseSchema: z.ZodTypeAny,
  text: string,
): ParseResult<TResFrame> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = responseEnvelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  if (!envelope.data.ok) {
    return { ok: true, frame: envelope.data as TResFrame }
  }
  const body = toForwardCompatibleSchema(responseSchema).safeParse(envelope.data.body)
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
    } as TResFrame,
  }
}
