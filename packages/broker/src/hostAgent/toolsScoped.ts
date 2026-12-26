import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  PROJECT_DELIVERY_MODES,
  TASK_CONFIRMATION_CATEGORIES,
  TASK_INTENTS,
  TASK_RECYCLE_POLICIES,
  hostAgentConfirmationRecommendedActionSchema,
  taskDeliveryOverrideSchema,
  type HostAgentConfirmationRecommendedAction,
  type HostAgentScope,
  type TaskConfirmationCategory,
  type TaskDeliveryOverride,
  type TaskIntent,
  type TaskRecyclePolicy,
} from '@starhive/protocol'

import { authorizeEventCreateTask, authorizeEventSendToTask } from './eventAutonomy.js'
import { BLUEPRINT_REF_TOOL_SCHEMA, parseBlueprintRef } from './blueprintRefPrompt.js'
import { formatEngineParamDescription } from './engineGuard.js'
import { asEngine, asNonEmptyStringRecord, asString, asTaskNotifyPolicy, type HostToolsBackend } from './toolsShared.js'
import { buildWorkspaceControlTools } from './toolsWorkspace.js'
import type { HostToolDefinition } from './types.js'

const DELIVERY_OVERRIDE_SCHEMA = {
  type: 'object',
  description: '单任务 PR 交付策略覆写（优先级高于项目/节点/全局默认）',
  properties: {
    mode: { type: 'string', enum: [...PROJECT_DELIVERY_MODES] },
    autoMerge: { type: 'boolean' },
    autoFixCi: { type: 'boolean' },
    autoFixConflict: { type: 'boolean' },
    draft: { type: 'boolean' },
  },
  additionalProperties: false,
} as const

function parseDeliveryOverride(
  raw: unknown,
): { ok: true; value: TaskDeliveryOverride | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined }
  const parsed = taskDeliveryOverrideSchema.safeParse(raw)
  if (!parsed.success) {
    return { ok: false, error: `deliveryOverride 参数不合法：${parsed.error.message}` }
  }
  return { ok: true, value: parsed.data }
}

function asTaskIntent(raw: unknown): TaskIntent | undefined {
  return typeof raw === 'string' && (TASK_INTENTS as readonly string[]).includes(raw)
    ? (raw as TaskIntent)
    : undefined
}

function asTaskRecyclePolicy(raw: unknown): TaskRecyclePolicy | undefined {
  return typeof raw === 'string' && (TASK_RECYCLE_POLICIES as readonly string[]).includes(raw)
    ? (raw as TaskRecyclePolicy)
    : undefined
}

function isPipelineTriggerOrigin(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null) return false
  const kind = (raw as { kind?: unknown }).kind
  return kind === 'flow' || kind === 'cron'
}

function isInteractiveExploreOrPlanDetail(detail: Record<string, unknown> | null): boolean {
  if (detail === null || (detail.taskIntent !== 'explore' && detail.taskIntent !== 'plan')) return false
  return detail.cronScout !== true && !(typeof detail.missionId === 'string' && detail.missionId.trim().length > 0) &&
    detail.recyclePolicy !== 'on_stage_done' && !isPipelineTriggerOrigin(detail.triggerOrigin)
}

const VALID_CONF_CATEGORIES = new Set<string>(TASK_CONFIRMATION_CATEGORIES)

/**
 * 构建单机 Host Agent 统一任务/决策/提案操控工具集：
 * - 单机 Host 直接统筹本机全部托管项目（无需二层 delegate_to_project_host）；
 * - `create_task` 强约束显式 `projectPath`（经托管项目白名单校验）；
 * - 新增 `set_task_confirmation_state` 供事件汇报或人工处理后精准维护待确认状态机。
 */
export function buildScopedControlTools(
  scope: HostAgentScope,
  backend: HostToolsBackend,
  options: { isRemoteDelegatedTurn?: boolean } = {},
): HostToolDefinition[] {
  let turnL0Actions = 0
  const engineParamDescription = formatEngineParamDescription(backend.getDefaultEngine?.() ?? DEFAULT_ENGINE)
  const denyRemoteWrite = (deviceId: string | undefined): { text: string; isError: true } | null => {
    if (options.isRemoteDelegatedTurn === true && deviceId !== undefined) {
      return {
        text: '权限拒绝：当前正处于跨设备被委托执行上下文中，禁止再次发起跨设备写操作（防环保护）',
        isError: true,
      }
    }
    return null
  }

  return [
    {
      name: 'create_task',
      description: '在托管项目中创建并派发 Task（Git 自动 Worktree，非 Git 自动适配）。',
      inputSchema: {
        type: 'object',
        required: ['projectPath', 'title', 'prompt'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          projectPath: { type: 'string', description: '托管项目绝对路径' },
          title: { type: 'string' },
          prompt: { type: 'string', description: '自包含目标、约束与验证标准' },
          engine: { type: 'string', enum: [...ENGINE_NAMES], description: engineParamDescription },
          model: { type: 'string' },
          branch: { type: 'string' },
          baseRef: { type: 'string' },
          workspaceMode: { type: 'string', enum: ['auto', 'worktree', 'inplace', 'copy'], description: '默认 auto' },
          allowSharedInplace: { type: 'boolean', description: '非 Git 原地跳过独占锁' },
          autoMergeLocal: { type: 'boolean', description: '仅纯本地 Git：允许完成后自动本地合并' },
          autoMergeLocalStrategy: { type: 'string', enum: ['ff-only', 'merge', 'squash'], description: '默认 ff-only' },
          deliveryOverride: DELIVERY_OVERRIDE_SCHEMA,
          taskIntent: {
            type: 'string',
            enum: [...TASK_INTENTS],
            description:
              '任务意图阶段：execute（默认，按四层策略交付）| plan（方案设计，Git 默认原地只读且 deliveryMode=none）| explore（只读调研，默认原地只读且禁 push/PR）| ops（设备运维，无 PR/本地合并流程）',
          },
          recyclePolicy: {
            type: 'string',
            enum: [...TASK_RECYCLE_POLICIES],
            description: '可选：任务自回收策略（缺省按 taskIntent 自动推导）',
          },
          notifyOn: {
            type: 'string',
            enum: ['terminal', 'every_turn', 'silent'],
            description: '任务汇报唤醒策略：terminal（默认，CI/AutoMerge 静默，PR 合并自动归档后唤醒汇报）| every_turn（每轮完成均唤醒）| silent（全程静默）',
          },
          idempotencyKey: { type: 'string' },
          ideaId: { type: 'string', description: '可选：关联的 Idea List 条目 ID，创建成功后由 Broker 确定性自动回填' },
          blueprintRef: BLUEPRINT_REF_TOOL_SCHEMA,
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: 'l0_guarded',
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const projectPath =
          asString(input.projectPath) ?? (scope.kind === 'project' ? scope.projectPath : undefined)
        const title = asString(input.title)
        const prompt = asString(input.prompt)
        if (!projectPath || !title || !prompt) {
          const managed = backend.listManagedProjects()
          return {
            text: `缺少必填参数 projectPath/title/prompt（本机已托管项目：${managed.join(', ') || '无'}）`,
            isError: true,
          }
        }
        const wsMode =
          input.workspaceMode === 'auto' ||
          input.workspaceMode === 'worktree' ||
          input.workspaceMode === 'inplace' ||
          input.workspaceMode === 'copy'
            ? input.workspaceMode
            : undefined
        const autoMergeLocalStrategy =
          input.autoMergeLocalStrategy === 'ff-only' ||
          input.autoMergeLocalStrategy === 'merge' ||
          input.autoMergeLocalStrategy === 'squash'
            ? input.autoMergeLocalStrategy
            : undefined
        const notifyOn = asTaskNotifyPolicy(input.notifyOn)
        const taskIntent = asTaskIntent(input.taskIntent)
        const recyclePolicy = asTaskRecyclePolicy(input.recyclePolicy)
        const deliveryParsed = parseDeliveryOverride(input.deliveryOverride)
        if (!deliveryParsed.ok) return { text: deliveryParsed.error, isError: true }
        const blueprintParsed = parseBlueprintRef(input.blueprintRef)
        if (!blueprintParsed.ok) return { text: blueprintParsed.error, isError: true }
        const l0Auth = await authorizeEventCreateTask({
          ctx, turnUsed: turnL0Actions, projectPath,
          ...(backend.eventAutonomy !== undefined ? { eventAutonomy: backend.eventAutonomy } : {}),
          ...(deviceId !== undefined ? { deviceId } : {}),
          ...(taskIntent !== undefined ? { taskIntent } : {}),
          ...(wsMode !== undefined ? { workspaceMode: wsMode } : {}),
          ...(input.autoMergeLocal === true ? { autoMergeLocal: true } : {}),
          ...(deliveryParsed.value !== undefined ? { hasDeliveryOverride: true } : {}),
        })
        if (!l0Auth.allowed) return { text: l0Auth.reason, isError: true }
        const isL0Auto = l0Auth.autoHandled
        const res = await backend.createTask({
          ...(deviceId !== undefined ? { deviceId } : {}), projectPath, title, prompt,
          ...(asEngine(input.engine) !== undefined ? { engine: asEngine(input.engine) } : {}),
          ...(asString(input.model) !== undefined ? { model: asString(input.model) } : {}),
          ...(asString(input.branch) !== undefined ? { branch: asString(input.branch) } : {}),
          ...(asString(input.baseRef) !== undefined ? { baseRef: asString(input.baseRef) } : {}),
          ...(isL0Auto ? { workspaceMode: 'inplace' as const, readonly: true } : wsMode !== undefined ? { workspaceMode: wsMode } : {}),
          ...(input.allowSharedInplace === true ? { allowSharedInplace: true } : {}),
          ...(!isL0Auto && input.autoMergeLocal === true ? { autoMergeLocal: true } : {}),
          ...(!isL0Auto && input.autoMergeLocal === true && autoMergeLocalStrategy !== undefined ? { autoMergeLocalStrategy } : {}),
          ...(!isL0Auto && deliveryParsed.value !== undefined ? { deliveryOverride: deliveryParsed.value } : {}),
          ...(taskIntent !== undefined ? { taskIntent } : {}),
          ...(recyclePolicy !== undefined ? { recyclePolicy } : {}),
          ...(notifyOn !== undefined ? { notifyOn } : {}),
          ...(asString(input.idempotencyKey) !== undefined ? { idempotencyKey: asString(input.idempotencyKey) } : {}),
          ...(blueprintParsed.value !== undefined ? { blueprintRef: blueprintParsed.value } : {}),
          ...(isL0Auto ? { autoEventChainDepth: (ctx.autoChainDepth ?? 0) + 1 } : {}),
        })
        if (isL0Auto) { turnL0Actions += 1; backend.eventAutonomy?.recordAutoAction() }
        const ideaId = asString(input.ideaId)
        if (ideaId !== undefined) {
          const link = { chatId: res.chatId, ...(res.deviceId !== undefined ? { deviceId: res.deviceId } : {}) }
          await (backend.ideas?.markPromoted(ideaId, link) ?? backend.markIdeaPromoted?.(ideaId, link))?.catch(() => undefined)
        }
        return { text: JSON.stringify(res, null, 2), ...(isL0Auto ? { autoHandled: true } : {}) }
      },
    },
    {
      name: 'create_device_task',
      description: '在隐藏系统工作区派发设备级运维/诊断 Task（默认 taskIntent=ops、原地共享执行，不建 Worktree 与分支）。',
      inputSchema: {
        type: 'object',
        required: ['title', 'prompt'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          title: { type: 'string' },
          prompt: { type: 'string', description: '自包含目标、约束与验证标准' },
          engine: { type: 'string', enum: [...ENGINE_NAMES], description: engineParamDescription },
          model: { type: 'string' },
          branch: { type: 'string' },
          baseRef: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        if (backend.createDeviceTask === undefined) {
          return { text: '当前设备未启用设备级隐藏系统工作区', isError: true }
        }
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const title = asString(input.title)
        const prompt = asString(input.prompt)
        if (!title || !prompt) return { text: '缺少必填参数 title/prompt', isError: true }
        const res = await backend.createDeviceTask({
          ...(deviceId !== undefined ? { deviceId } : {}),
          title, prompt,
          ...(asEngine(input.engine) !== undefined ? { engine: asEngine(input.engine) } : {}),
          ...(asString(input.model) !== undefined ? { model: asString(input.model) } : {}),
          ...(asString(input.branch) !== undefined ? { branch: asString(input.branch) } : {}),
          ...(asString(input.baseRef) !== undefined ? { baseRef: asString(input.baseRef) } : {}),
          taskIntent: 'ops', workspaceMode: 'inplace', allowSharedInplace: true,
        })
        return { text: JSON.stringify(res, null, 2) }
      },
    },
    {
      name: 'send_to_task',
      description: '向指定任务发送补充或纠偏指令。',
      inputSchema: {
        type: 'object',
        required: ['chatId', 'text'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          text: { type: 'string' },
          delivery: { type: 'string', enum: ['queue', 'steer', 'interrupt'] },
          taskIntent: {
            type: 'string',
            enum: [...TASK_INTENTS],
            description:
              '可选：免重启热切换任务意图阶段（如 explore → plan；注意 Git inplace 任务转为 execute 须调用 promote_task_workspace 晋升至隔离 Worktree，禁止直接用 send_to_task 切 execute）',
          },
          notifyOn: {
            type: 'string',
            enum: ['terminal', 'every_turn', 'silent'],
            description: '可选：更新该任务的汇报唤醒策略（terminal / every_turn / silent）',
          },
          authorizeMissionStart: {
            type: 'boolean',
            description:
              '可选：仅限 user Turn 且目标为顶层 Plan Task；签发 10 分钟一次性授权令牌，允许其调用 propose_mission 时免二次审批直接启动 Mission',
          },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: 'l0_guarded',
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        const text = asString(input.text)
        if (!chatId || !text) return { text: '缺少必填参数 chatId/text', isError: true }
        const authorizeMissionStart = input.authorizeMissionStart === true
        if (authorizeMissionStart && ctx.origin !== 'user') {
          return {
            text: '权限拒绝：authorizeMissionStart 仅允许在 user Turn 签发，禁止在后台 event Turn 使用',
            isError: true,
          }
        }
        const delivery =
          input.delivery === 'steer' || input.delivery === 'interrupt' || input.delivery === 'queue'
            ? input.delivery
            : 'queue'
        const notifyOn = asTaskNotifyPolicy(input.notifyOn)
        const taskIntent = asTaskIntent(input.taskIntent)
        const l0Auth = await authorizeEventSendToTask({
          ctx, turnUsed: turnL0Actions, scope, chatId,
          ...(backend.eventAutonomy !== undefined ? { eventAutonomy: backend.eventAutonomy } : {}),
          ...(deviceId !== undefined ? { deviceId } : {}),
          ...(taskIntent !== undefined ? { requestedTaskIntent: taskIntent } : {}),
          ...(authorizeMissionStart ? { authorizeMissionStart: true } : {}),
        })
        if (!l0Auth.allowed) return { text: l0Auth.reason, isError: true }
        const isL0Auto = l0Auth.autoHandled
        const res = await backend.sendToTask({
          ...(deviceId !== undefined ? { deviceId } : {}), chatId, scope, text, delivery, origin: ctx.origin,
          ...(taskIntent !== undefined ? { taskIntent } : {}),
          ...(notifyOn !== undefined ? { notifyOn } : {}),
          ...(authorizeMissionStart ? { authorizeMissionStart: true } : {}),
          ...(isL0Auto ? { autoEventChainDepth: (ctx.autoChainDepth ?? 0) + 1 } : {}),
        })
        if (isL0Auto && res.ok) { turnL0Actions += 1; backend.eventAutonomy?.recordAutoAction() }
        return { text: JSON.stringify(res), ...(isL0Auto && res.ok ? { autoHandled: true } : {}) }
      },
    },
    ...(backend.promoteTaskWorkspace !== undefined
      ? ([
          {
            name: 'promote_task_workspace',
            description:
              '将 inplace 只读 explore/plan 任务原地晋升至隔离 Worktree（Git）或隔离副本（非 Git）并切入 execute 交付闭环；单 PR 落地优先复用原任务卡片，严禁无故归档重开。',
            inputSchema: {
              type: 'object',
              required: ['chatId'],
              properties: {
                deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
                chatId: { type: 'string', description: '待晋升的 explore / plan 任务 ID' },
                targetMode: { type: 'string', enum: ['worktree', 'copy', 'inplace-write'], description: '目标工作区模式（缺省按项目 VCS 与副本阈值自动推导）' },
                baseRef: { type: 'string', description: '基准分支/Ref（留空取项目默认分支）' },
                branch: { type: 'string', description: '新分支名（留空自动生成 task/<id>）' },
                fetchRemote: { type: 'boolean', description: 'Git 远端仓是否先 fetch 最新提交（默认 true）' },
                deliveryOverride: DELIVERY_OVERRIDE_SCHEMA,
                notifyOn: { type: 'string', enum: ['terminal', 'every_turn', 'silent'], description: '可选：晋升后覆写任务汇报唤醒策略' },
                carryUncommitted: { type: 'string', enum: ['drop', 'patch', 'none'], description: '遇脏主目录阻断后的处理策略：patch 迁移改动 / drop(none) 基于干净 HEAD 新建' },
                handoffNotes: { type: 'string', description: '已拍板方案与关键约束（将置顶写入新工作区交接包）' },
                message: { type: 'string', description: '晋升后立即下发给新工作区 Agent 的补充指令' },
              },
              additionalProperties: false,
            },
            resultKind: 'mutation',
            allowInEventTurn: false,
            execute: async (input, ctx) => {
              const deviceId = asString(input.deviceId)
              const denied = denyRemoteWrite(deviceId)
              if (denied !== null) return denied
              const chatId = asString(input.chatId)
              if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
              const targetMode =
                input.targetMode === 'worktree' ||
                input.targetMode === 'copy' ||
                input.targetMode === 'inplace-write'
                  ? input.targetMode
                  : undefined
              const carryUncommitted =
                input.carryUncommitted === 'patch' || input.carryUncommitted === 'drop' || input.carryUncommitted === 'none'
                  ? input.carryUncommitted
                  : undefined
              const deliveryParsed = parseDeliveryOverride(input.deliveryOverride)
              if (!deliveryParsed.ok) return { text: deliveryParsed.error, isError: true }
              const notifyOn = asTaskNotifyPolicy(input.notifyOn)
              const res = await backend.promoteTaskWorkspace!({
                ...(deviceId !== undefined ? { deviceId } : {}),
                chatId,
                scope,
                ...(targetMode !== undefined ? { targetMode } : {}),
                ...(asString(input.baseRef) !== undefined ? { baseRef: asString(input.baseRef) } : {}),
                ...(asString(input.branch) !== undefined ? { branch: asString(input.branch) } : {}),
                ...(typeof input.fetchRemote === 'boolean' ? { fetchRemote: input.fetchRemote } : {}),
                ...(deliveryParsed.value !== undefined ? { deliveryOverride: deliveryParsed.value } : {}),
                ...(notifyOn !== undefined ? { notifyOn } : {}),
                ...(carryUncommitted !== undefined ? { carryUncommitted } : {}),
                ...(asString(input.handoffNotes) !== undefined ? { handoffNotes: asString(input.handoffNotes) } : {}),
                ...(asString(input.message) !== undefined ? { message: asString(input.message) } : {}),
                origin: ctx.origin,
              })
              return { text: JSON.stringify(res, null, 2) }
            },
          },
        ] satisfies HostToolDefinition[])
      : []),
    {
      name: 'stop_task',
      description: '中断运行中的任务。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const res = await backend.stopTask(chatId, scope, deviceId)
        return { text: JSON.stringify(res) }
      },
    },
    {
      name: 'archive_task',
      description: '归档并回收已完成 Task（默认校验合并门禁）。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          force: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async (input, ctx) => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const force = input.force === true
        if (force && ctx.origin === 'event') {
          return { text: '权限拒绝：后台事件 Turn 不允许强制归档（force=true）', isError: true }
        }
        if (ctx.origin === 'event') {
          const detail = await backend.getTaskDetail(chatId, scope, deviceId).catch(() => null)
          if (isInteractiveExploreOrPlanDetail(detail)) {
            return {
              text: '权限拒绝：explore / plan 为面向用户审阅的交互型任务，后台事件 Turn 严禁擅自归档。请向用户汇报结果并在需要拍板时登记 awaiting_confirmation，由用户决定继续追问、转为执行或手动归档。',
              isError: true,
            }
          }
        }
        const res = await backend.archiveTask(chatId, scope, force, ctx.origin, deviceId)
        return { text: JSON.stringify(res), ...(res.ok ? {} : { isError: true }) }
      },
    },
    {
      name: 'resume_task_delivery',
      description: '恢复已暂停（paused）任务的 PR 自动交付托管。',
      inputSchema: {
        type: 'object',
        required: ['chatId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          reason: { type: 'string', description: '恢复原因（用于审计）' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        if (!chatId) return { text: '缺少必填参数 chatId', isError: true }
        const reason = asString(input.reason)
        const res = await backend.resumeTaskDelivery({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          scope,
          ...(reason !== undefined ? { reason } : {}),
        })
        return { text: JSON.stringify(res), ...(res.ok ? {} : { isError: true }) }
      },
    },
    ...buildWorkspaceControlTools(scope, backend, options),
    {
      name: 'answer_task_decision',
      description: '代提交用户对阻塞任务的回答或审批（once/session/reject）。',
      inputSchema: {
        type: 'object',
        required: ['chatId', 'kind', 'requestId'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          kind: { type: 'string', enum: ['question', 'approval'] },
          requestId: { type: 'string' },
          decision: { type: 'string', enum: ['once', 'session', 'reject'] },
          answers: { type: 'object', description: '按问题 key 映射答案（字符串或字符串数组）' },
          note: { type: 'string' },
        },
        additionalProperties: false,
      },
      resultKind: 'mutation',
      allowInEventTurn: false,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        const requestId = asString(input.requestId)
        const kind =
          input.kind === 'approval' ? 'approval' : input.kind === 'question' ? 'question' : null
        if (!chatId || !requestId || kind === null) {
          return { text: '缺少必填参数 chatId/kind/requestId', isError: true }
        }
        if (kind === 'approval') {
          const decision =
            input.decision === 'once' || input.decision === 'session' || input.decision === 'reject'
              ? input.decision
              : undefined
          if (decision === undefined) {
            return {
              text: '参数无效：审批决策 decision 必须显式指定为 once / session / reject 之一',
              isError: true,
            }
          }
          const res = await backend.answerDecision({
            ...(deviceId !== undefined ? { deviceId } : {}),
            chatId,
            scope,
            kind,
            requestId,
            decision,
            ...(asString(input.note) !== undefined ? { note: asString(input.note) } : {}),
          })
          return { text: JSON.stringify(res) }
        }
        const answers = asNonEmptyStringRecord(input.answers)
        if (answers === undefined) {
          return {
            text: '参数无效：回答问题时 answers 必须为非空字符串键值对象',
            isError: true,
          }
        }
        const res = await backend.answerDecision({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          scope,
          kind,
          requestId,
          answers,
          ...(asString(input.note) !== undefined ? { note: asString(input.note) } : {}),
        })
        return { text: JSON.stringify(res) }
      },
    },
    {
      name: 'set_task_confirmation_state',
      description: '登记（awaiting_confirmation）或消解（resolved）任务待确认状态。',
      inputSchema: {
        type: 'object',
        required: ['chatId', 'state'],
        properties: {
          deviceId: { type: 'string', description: '目标设备 ID（默认本机）' },
          chatId: { type: 'string' },
          state: { type: 'string', enum: ['awaiting_confirmation', 'resolved'] },
          category: {
            type: 'string',
            enum: [
              'decision_needed',
              'review_result',
              'plan_approval',
              'pr_merge',
              'ci_or_error',
              'recycle_confirm',
            ],
          },
          summary: { type: 'string', description: '一句话待确认摘要' },
          recommendedAction: {
            type: 'object',
            description: '可选：明确推荐结论时附带的快捷确认按钮文案与发送指令（ci_or_error/decision_needed 或污点任务将被自动剥离）',
            required: ['label', 'prompt'],
            properties: {
              label: { type: 'string', description: '按钮文案（1..24 字，如“全部按推荐确认”）' },
              prompt: { type: 'string', description: '点击后发送给 Bot 的确认指令（1..400 字）' },
            },
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      resultKind: 'safe_mutation',
      allowInEventTurn: true,
      execute: async input => {
        const deviceId = asString(input.deviceId)
        const denied = denyRemoteWrite(deviceId)
        if (denied !== null) return denied
        const chatId = asString(input.chatId)
        const state =
          input.state === 'awaiting_confirmation' || input.state === 'resolved'
            ? input.state
            : undefined
        if (!chatId || state === undefined) {
          return { text: '缺少必填参数 chatId/state', isError: true }
        }
        const rawCat = asString(input.category)
        const category =
          rawCat !== undefined && VALID_CONF_CATEGORIES.has(rawCat)
            ? (rawCat as TaskConfirmationCategory)
            : undefined
        const summary = asString(input.summary)
        let recommendedAction: HostAgentConfirmationRecommendedAction | undefined
        if (input.recommendedAction !== undefined) {
          const rawRec =
            typeof input.recommendedAction === 'object' && input.recommendedAction !== null
              ? (input.recommendedAction as Record<string, unknown>)
              : null
          const parsedRec = hostAgentConfirmationRecommendedActionSchema.safeParse(
            rawRec !== null
              ? {
                  label: typeof rawRec.label === 'string' ? rawRec.label.trim() : rawRec.label,
                  prompt: typeof rawRec.prompt === 'string' ? rawRec.prompt.trim() : rawRec.prompt,
                }
              : input.recommendedAction,
          )
          if (!parsedRec.success) {
            return { text: 'recommendedAction 需包含非空 label(≤24) 与 prompt(≤400)', isError: true }
          }
          recommendedAction = parsedRec.data
        }
        const res = await backend.setTaskConfirmationState({
          ...(deviceId !== undefined ? { deviceId } : {}),
          chatId,
          state,
          ...(category !== undefined ? { category } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(recommendedAction !== undefined ? { recommendedAction } : {}),
        })
        return { text: JSON.stringify(res) }
      },
    },
  ]
}
