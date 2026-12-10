import {
  TASK_TRIGGER_EVENTS,
  TASK_TRIGGER_MISFIRE_POLICIES,
  TASK_TRIGGER_STATUSES,
  taskTriggerActionSchema,
  type TaskTriggerEvent,
  type TaskTriggerStatus,
} from '@starhive/protocol'

import { asNumber, asString, type HostToolsBackend } from './toolsShared.js'
import type { UpsertTaskTriggerInput } from './triggerEngine.js'
import type { HostToolDefinition } from './types.js'

const TARGET_REF_SCHEMA = {
  type: 'object',
  required: ['chatId'],
  properties: {
    deviceId: { type: 'string', description: '可选：远端设备 ID，省略表示本机' },
    chatId: { type: 'string', description: '任务 chatId' },
  },
  additionalProperties: false,
}

function parseTargetRef(raw: unknown): { deviceId?: string; chatId: string } | null {
  if (raw === null || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const chatId = asString(obj.chatId)
  if (chatId === undefined) return null
  const deviceId = asString(obj.deviceId)
  return { chatId, ...(deviceId !== undefined ? { deviceId } : {}) }
}

function parseWhenInput(raw: unknown): UpsertTaskTriggerInput['when'] | string {
  if (raw === null || typeof raw !== 'object') return 'when 必须为对象'
  const obj = raw as Record<string, unknown>
  const kind = asString(obj.kind)
  if (kind === 'timer') {
    const delaySeconds = asNumber(obj.delaySeconds)
    const delayMinutes = asNumber(obj.delayMinutes)
    const at = asString(obj.at)
    const misfirePolicy = asString(obj.misfirePolicy) as
      | 'fire_if_within_grace'
      | 'fire_immediately'
      | 'skip_and_notify'
      | undefined
    const graceSeconds = asNumber(obj.graceSeconds)
    return {
      kind: 'timer',
      ...(delaySeconds !== undefined ? { delaySeconds } : {}),
      ...(delayMinutes !== undefined ? { delayMinutes } : {}),
      ...(at !== undefined ? { at } : {}),
      ...(misfirePolicy !== undefined ? { misfirePolicy } : {}),
      ...(graceSeconds !== undefined ? { graceSeconds } : {}),
    }
  }
  if (kind === 'task_event') {
    const target = parseTargetRef(obj.target)
    if (target === null) return 'task_event 需要合法的 target.chatId'
    const on = Array.isArray(obj.on)
      ? obj.on.filter((x): x is TaskTriggerEvent =>
          typeof x === 'string' && (TASK_TRIGGER_EVENTS as readonly string[]).includes(x),
        )
      : []
    if (on.length === 0) return `task_event.on 至少包含一个合法事件：${TASK_TRIGGER_EVENTS.join(', ')}`
    const afterDelaySeconds = asNumber(obj.afterDelaySeconds)
    return {
      kind: 'task_event',
      target,
      on,
      ...(afterDelaySeconds !== undefined ? { afterDelaySeconds } : {}),
    }
  }
  if (kind === 'task_barrier') {
    const targets = Array.isArray(obj.targets)
      ? obj.targets.map(parseTargetRef).filter((x): x is { deviceId?: string; chatId: string } => x !== null)
      : []
    if (targets.length === 0) return 'task_barrier.targets 至少需要一个目标任务'
    const on = Array.isArray(obj.on)
      ? obj.on.filter((x): x is TaskTriggerEvent =>
          typeof x === 'string' && (TASK_TRIGGER_EVENTS as readonly string[]).includes(x),
        )
      : []
    if (on.length === 0) return `task_barrier.on 至少包含一个合法事件：${TASK_TRIGGER_EVENTS.join(', ')}`
    const modeRaw = asString(obj.mode)
    const mode = modeRaw === 'any' ? 'any' : 'all'
    const afterDelaySeconds = asNumber(obj.afterDelaySeconds)
    return {
      kind: 'task_barrier',
      targets,
      on,
      mode,
      ...(afterDelaySeconds !== undefined ? { afterDelaySeconds } : {}),
    }
  }
  return 'when.kind 必须为 timer | task_event | task_barrier'
}

export function buildTriggerControlTools(backend: HostToolsBackend): HostToolDefinition[] {
  const bridge = backend.triggers
  if (bridge === undefined) return []

  return [
    {
      name: 'upsert_task_trigger',
      description:
        '创建或更新一条 Task 实例级联动/一次性延迟触发器（支持 timer 延迟定时、task_event 单任务事件依赖、task_barrier 多任务汇聚；动作支持 send_to_task / create_task / stop_task / restart_task / archive_task 与 wake_bot）。后台事件轮次仅允许创建 wake_bot 且链深度 <= 2。',
      inputSchema: {
        type: 'object',
        required: ['name', 'when', 'then'],
        properties: {
          triggerId: { type: 'string', description: '可选：传入则更新尚未触发的既有触发器' },
          name: { type: 'string', description: '简短可读标题，例如「task1 合入后通知 task2」' },
          when: {
            type: 'object',
            required: ['kind'],
            properties: {
              kind: { type: 'string', enum: ['timer', 'task_event', 'task_barrier'] },
              delaySeconds: { type: 'number', description: 'timer 延迟秒数（>= 5）' },
              delayMinutes: { type: 'number', description: 'timer 延迟分钟数' },
              at: { type: 'string', description: 'timer 指定绝对时间（ISO-8601）' },
              misfirePolicy: { type: 'string', enum: [...TASK_TRIGGER_MISFIRE_POLICIES] },
              graceSeconds: { type: 'number', description: 'misfire 宽限秒数（默认 1800）' },
              target: TARGET_REF_SCHEMA,
              targets: { type: 'array', items: TARGET_REF_SCHEMA },
              on: { type: 'array', items: { type: 'string', enum: [...TASK_TRIGGER_EVENTS] } },
              mode: { type: 'string', enum: ['all', 'any'], description: 'task_barrier 汇聚模式，默认 all' },
              afterDelaySeconds: { type: 'number', description: '事件命中后再延迟执行的秒数' },
            },
            additionalProperties: false,
          },
          then: {
            type: 'object',
            required: ['kind'],
            properties: {
              kind: {
                type: 'string',
                enum: ['send_to_task', 'create_task', 'stop_task', 'restart_task', 'archive_task', 'wake_bot'],
              },
              target: TARGET_REF_SCHEMA,
              deviceId: { type: 'string' },
              projectPath: { type: 'string' },
              title: { type: 'string' },
              text: { type: 'string' },
              prompt: { type: 'string' },
              instruction: { type: 'string' },
              baseRef: { type: 'string' },
              branch: { type: 'string' },
              engine: { type: 'string' },
              model: { type: 'string' },
              workspaceMode: { type: 'string', enum: ['worktree', 'inplace', 'copy'] },
              delivery: { type: 'string', enum: ['queue', 'steer'] },
              includeSourceContext: { type: 'boolean' },
              severity: { type: 'string', enum: ['low', 'medium', 'high'] },
            },
            additionalProperties: false,
          },
          expiresInHours: { type: 'number', description: '事件依赖超时小时数，默认 168（7天）' },
          onExpire: { type: 'string', enum: ['silent', 'wake_bot'] },
          idempotencyKey: { type: 'string', description: '可选幂等键' },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const name = asString(input.name)
        if (name === undefined) return { text: '缺少必填参数 name', isError: true }
        const when = parseWhenInput(input.when)
        if (typeof when === 'string') return { text: when, isError: true }
        const thenParsed = taskTriggerActionSchema.safeParse(input.then)
        if (!thenParsed.success) {
          return { text: `then 参数不合法：${thenParsed.error.message}`, isError: true }
        }
        const triggerId = asString(input.triggerId)
        const expiresInHours = asNumber(input.expiresInHours)
        const onExpireRaw = asString(input.onExpire)
        const onExpire = onExpireRaw === 'silent' || onExpireRaw === 'wake_bot' ? onExpireRaw : undefined
        const idempotencyKey = asString(input.idempotencyKey)
        const res = await bridge.upsertTrigger(
          {
            ...(triggerId !== undefined ? { triggerId } : {}),
            name,
            when,
            then: thenParsed.data,
            ...(expiresInHours !== undefined ? { expiresInHours } : {}),
            ...(onExpire !== undefined ? { onExpire } : {}),
            ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          },
          {
            origin: ctx.origin,
            ...(ctx.triggerChainId !== undefined ? { triggerChainId: ctx.triggerChainId } : {}),
            ...(ctx.triggerDepth !== undefined ? { triggerDepth: ctx.triggerDepth } : {}),
          },
        )
        return { text: JSON.stringify({ ok: true, ...res }, null, 2) }
      },
    },
    {
      name: 'list_task_triggers',
      description: '列出当前挂起或历史的 Task 联动/延迟触发器及最近执行记录。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: [...TASK_TRIGGER_STATUSES, 'all'] },
          chatId: { type: 'string', description: '可选：按关联任务 chatId 过滤' },
          limit: { type: 'number', description: '最多返回条数，默认 30' },
        },
        additionalProperties: false,
      },
      resultKind: 'snapshot',
      allowInEventTurn: true,
      execute: async input => {
        const statusRaw = asString(input.status)
        const status =
          statusRaw === 'all' ||
          (statusRaw !== undefined && (TASK_TRIGGER_STATUSES as readonly string[]).includes(statusRaw))
            ? (statusRaw as TaskTriggerStatus | 'all')
            : undefined
        const chatId = asString(input.chatId)
        const limit = asNumber(input.limit) ?? 30
        const data = bridge.listTriggers({
          ...(status !== undefined ? { status } : {}),
          ...(chatId !== undefined ? { chatId } : {}),
          limit,
        })
        return { text: JSON.stringify(data, null, 2) }
      },
    },
    {
      name: 'cancel_task_trigger',
      description: '取消尚未触发的 Task 联动/延迟触发器（按 triggerId 精准取消，或按 chatId 批量取消关联规则）。',
      inputSchema: {
        type: 'object',
        properties: {
          triggerId: { type: 'string', description: '要取消的触发器 ID' },
          chatId: { type: 'string', description: '按关联任务 chatId 批量取消挂起触发器' },
          reason: { type: 'string', description: '可选取消原因' },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: false,
      execute: async input => {
        const triggerId = asString(input.triggerId)
        const chatId = asString(input.chatId)
        if (triggerId === undefined && chatId === undefined) {
          return { text: '至少需要提供 triggerId 或 chatId 之一', isError: true }
        }
        const reason = asString(input.reason)
        const cancelledIds = bridge.cancelTriggers({
          ...(triggerId !== undefined ? { triggerId } : {}),
          ...(chatId !== undefined ? { chatId } : {}),
          ...(reason !== undefined ? { reason } : {}),
        })
        return { text: JSON.stringify({ ok: true, cancelledIds }, null, 2) }
      },
    },
  ]
}
