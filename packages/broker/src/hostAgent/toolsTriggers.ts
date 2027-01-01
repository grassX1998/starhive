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

const WHEN_SCHEMA_DESC =
  `timer:{delaySeconds(>=5)|delayMinutes|at(ISO),misfirePolicy?:${TASK_TRIGGER_MISFIRE_POLICIES.join('|')},graceSeconds?} | ` +
  `task_event:{target:{chatId,deviceId?},on:[${TASK_TRIGGER_EVENTS.join('|')}],afterDelaySeconds?} | ` +
  `task_barrier:{targets:[{chatId,deviceId?}],on:[...],mode?:"all"|"any",afterDelaySeconds?}`

const THEN_SCHEMA_DESC =
  'send_to_task:{target,text,delivery?:"queue"|"steer",includeSourceContext?} | ' +
  'create_task:{projectPath,title,prompt,deviceId?,baseRef?,branch?,engine?,model?,workspaceMode?,includeSourceContext?} | ' +
  'promote_task:{target:{chatId,deviceId?},targetMode?,baseRef?,branch?,fetchRemote?(默认true),deliveryOverride?,carryUncommitted?,handoffNotes?,message?,includeSourceContext?(默认true,支持{{source.*}})} | ' +
  'stop_task|restart_task|archive_task:{target} | ' +
  'wake_bot:{instruction,severity?:"low"|"medium"|"high",includeSourceContext?}'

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
      description: '创建或更新 Task 联动/延迟触发器（timer/task_event/task_barrier；user Turn 可挂 promote_task/send_to_task/create_task 等 0-Token 确定性动作，event Turn 仅限 wake_bot 且深度 ≤2）。',
      inputSchema: {
        type: 'object',
        required: ['name', 'when', 'then'],
        properties: {
          triggerId: { type: 'string' },
          name: { type: 'string' },
          when: {
            type: 'object',
            required: ['kind'],
            description: WHEN_SCHEMA_DESC,
            properties: {
              kind: { type: 'string', enum: ['timer', 'task_event', 'task_barrier'] },
            },
          },
          then: {
            type: 'object',
            required: ['kind'],
            description: THEN_SCHEMA_DESC,
            properties: {
              kind: {
                type: 'string',
                enum: [
                  'send_to_task',
                  'create_task',
                  'promote_task',
                  'stop_task',
                  'restart_task',
                  'archive_task',
                  'wake_bot',
                ],
              },
            },
          },
          expiresInHours: { type: 'number', description: '默认 168' },
          onExpire: { type: 'string', enum: ['silent', 'wake_bot'] },
          idempotencyKey: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const taintSources =
          ctx.taintSources?.map(s => s.trim()).filter(s => s.length > 0) ?? []
        if (ctx.origin === 'event' && taintSources.length > 0) {
          return {
            text: `安全拦截：当前后台事件轮次携带外部不可信/CI 失败污点来源（${taintSources.join(', ')}），禁止通过 upsert_task_trigger 创建或更新触发器，请将建议动作放入「待你拍板」由用户确认`,
            isError: true,
          }
        }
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
            ...(taintSources.length > 0 ? { taintSources } : {}),
            ...(ctx.autoChainDepth !== undefined ? { autoChainDepth: ctx.autoChainDepth } : {}),
          },
        )
        return { text: JSON.stringify({ ok: true, ...res }, null, 2) }
      },
    },
    {
      name: 'list_task_triggers',
      description: '列出 Task 联动/延迟触发器。',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: [...TASK_TRIGGER_STATUSES, 'all'] },
          chatId: { type: 'string' },
          limit: { type: 'number', description: '默认 30' },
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
      description: '按 triggerId 或 chatId 取消挂起触发器。',
      inputSchema: {
        type: 'object',
        properties: {
          triggerId: { type: 'string' },
          chatId: { type: 'string' },
          reason: { type: 'string' },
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
