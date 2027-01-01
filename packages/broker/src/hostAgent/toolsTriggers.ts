import {
  ENGINE_NAMES,
  TASK_INTENTS,
  TASK_RECYCLE_POLICIES,
  TASK_TRIGGER_EVENTS,
  TASK_TRIGGER_MISFIRE_POLICIES,
  TASK_TRIGGER_STATUSES,
  taskTriggerActionSchema,
  type TaskTriggerEvent,
  type TaskTriggerStatus,
} from '@starhive/protocol'

import { DELIVERY_OVERRIDE_SCHEMA, asNumber, asString, type HostToolsBackend } from './toolsShared.js'
import type { UpsertTaskTriggerInput } from './triggerEngine.js'
import type { HostToolDefinition } from './types.js'

const TRIGGER_TARGET_REF_SCHEMA = {
  type: 'object',
  required: ['chatId'],
  properties: {
    chatId: { type: 'string' },
    deviceId: { type: 'string' },
  },
} as const

const WHEN_SCHEMA_DESC =
  'timer: delaySeconds(>=5)|delayMinutes|at (+misfirePolicy?,graceSeconds?); ' +
  'task_event: target+on (+afterDelaySeconds?); ' +
  'task_barrier: targets+on (+mode?,afterDelaySeconds?)'

const THEN_SCHEMA_DESC =
  'send_to_task: target+text; create_task: projectPath+title+prompt; ' +
  'promote_task|stop_task|restart_task|archive_task: target; wake_bot: instruction'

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
        'Upsert trigger (user: action; event: wake_bot; multi-stage: Mission).',
      inputSchema: {
        type: 'object',
        required: ['name', 'when', 'then'],
        properties: {
          triggerId: { type: 'string' },
          name: { type: 'string' },
          when: {
            type: 'object',
            required: ['kind'],
            additionalProperties: true,
            description: WHEN_SCHEMA_DESC,
            properties: {
              kind: { type: 'string', enum: ['timer', 'task_event', 'task_barrier'] },
              delaySeconds: { type: 'number' },
              delayMinutes: { type: 'number' },
              at: { type: 'string' },
              misfirePolicy: { type: 'string', enum: [...TASK_TRIGGER_MISFIRE_POLICIES] },
              graceSeconds: { type: 'number' },
              target: TRIGGER_TARGET_REF_SCHEMA,
              targets: { type: 'array', items: TRIGGER_TARGET_REF_SCHEMA },
              on: { type: 'array', items: { type: 'string', enum: [...TASK_TRIGGER_EVENTS] } },
              mode: { type: 'string', enum: ['all', 'any'] },
              afterDelaySeconds: { type: 'number' },
            },
          },
          then: {
            type: 'object',
            required: ['kind'],
            additionalProperties: true,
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
              target: TRIGGER_TARGET_REF_SCHEMA,
              text: { type: 'string' },
              delivery: { type: 'string', enum: ['queue', 'steer'] },
              deviceId: { type: 'string' },
              projectPath: { type: 'string' },
              title: { type: 'string' },
              prompt: { type: 'string' },
              baseRef: { type: 'string' },
              branch: { type: 'string' },
              engine: { type: 'string', enum: [...ENGINE_NAMES] },
              model: { type: 'string' },
              workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'] },
              taskIntent: { type: 'string', enum: [...TASK_INTENTS] },
              notifyOn: { type: 'string', enum: ['terminal', 'every_turn', 'silent'] },
              deliveryOverride: DELIVERY_OVERRIDE_SCHEMA,
              recyclePolicy: { type: 'string', enum: [...TASK_RECYCLE_POLICIES] },
              ideaId: { type: 'string' },
              targetMode: { type: 'string', enum: ['worktree', 'copy', 'inplace-write'] },
              fetchRemote: { type: 'boolean' },
              carryUncommitted: { type: 'string', enum: ['drop', 'patch', 'none'] },
              handoffNotes: { type: 'string' },
              message: { type: 'string' },
              instruction: { type: 'string' },
              severity: { type: 'string', enum: ['low', 'medium', 'high'] },
              includeSourceContext: { type: 'boolean' },
            },
          },
          expiresInHours: { type: 'number' },
          onExpire: { type: 'string', enum: ['silent', 'wake_bot'] },
          idempotencyKey: { type: 'string' },
        },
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
        return { text: JSON.stringify({ ok: true, ...res }) }
      },
    },
    {
      name: 'list_task_triggers',
      description: 'List triggers (includeRecentRuns: last 5).',
      inputSchema: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: [...TASK_TRIGGER_STATUSES, 'all'] },
          chatId: { type: 'string' },
          limit: { type: 'number' },
          includeRecentRuns: { type: 'boolean' },
        },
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
        const includeRecentRuns = input.includeRecentRuns === true
        const data = bridge.listTriggers({
          ...(status !== undefined ? { status } : {}),
          ...(chatId !== undefined ? { chatId } : {}),
          limit,
        })
        if (!includeRecentRuns) {
          return { text: JSON.stringify({ triggers: data.triggers }) }
        }
        return {
          text: JSON.stringify({
            triggers: data.triggers,
            recentRuns: (data.recentRuns ?? []).slice(0, 5),
          }),
        }
      },
    },
    {
      name: 'cancel_task_trigger',
      description: 'Cancel triggers by triggerId/chatId.',
      inputSchema: {
        type: 'object',
        properties: {
          triggerId: { type: 'string' },
          chatId: { type: 'string' },
          reason: { type: 'string' },
        },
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
        return { text: JSON.stringify({ ok: true, cancelledIds }) }
      },
    },
  ]
}
