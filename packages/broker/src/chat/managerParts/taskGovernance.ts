import {
  taskExecuteStagingDraftsBodySchema,
  type InplaceBranchHealth,
  type SourceTrust,
  type TaskCreateBody,
  type TaskCreateWorkspaceMode,
  type TaskExecuteStagingDraftsResponse,
  type TaskFindingMeta,
  type TaskIntent,
  type TaskTriggerOrigin,
  type TaskWorkspaceMode,
} from '@starhive/protocol'
import type { GitDirectoryInspection } from '../../git/localOps.js'

import { executeTaskStagingDrafts } from '../../hostAgent/stagingDraftExecutor.js'
import {
  FindingDedupeStore,
  scopeKeyForProjectPath,
} from '../../telemetry/findingDedupeStore.js'
import { ChatOpError } from '../errors.js'
import { readChatMeta, withChatMetaLock } from '../log.js'
import type { ChatMeta } from '../storage/paths.js'
import { isRecord } from '../wire.js'
import { patchChatMetaAndInvalidate } from './runtimeLifecycle.js'
import type { ChatManagerOpsContext } from './types.js'

export interface TaintCheckTarget {
  sourceTrust?: SourceTrust
  taintSources?: readonly string[]
}

/** 判定输入或任务是否携带外部不可信污点（sourceTrust === 'untrusted' 或非空 taintSources）。 */
export function isTaintedTaskSource(target: TaintCheckTarget | null | undefined): boolean {
  if (target === null || target === undefined) return false
  if (target.sourceTrust === 'untrusted') return true
  return (target.taintSources?.length ?? 0) > 0
}

/**
 * 解析 `task.create` 的外部污点锁定与治理元数据：
 * - 带 Taint（sourceTrust === 'untrusted' 或非空 taintSources）强制锁定 `taskIntent: 'plan'` + `readonly: true` + `workspaceMode: 'inplace'`，
 *   忽略任何 `worktree`/`autoMergeLocal` 请求，并强制标记 `triggerOrigin: 'external'`。
 */
export function resolveTaskCreateGovernance(input: TaskCreateBody): {
  isTainted: boolean
  effectiveIntent: TaskIntent
  effectiveReadonly: boolean
  requestedMode: TaskCreateWorkspaceMode
  triggerOrigin: TaskTriggerOrigin | undefined
  allowAutoMergeLocal: boolean
  governanceMeta: Pick<
    ChatMeta,
    'findingMeta' | 'blueprintRef' | 'sourceTrust' | 'taintSources' | 'stagingDrafts'
  >
} {
  const isTainted = isTaintedTaskSource(input)
  const effectiveIntent: TaskIntent = isTainted ? 'plan' : (input.taskIntent ?? 'execute')
  const requestedMode: TaskCreateWorkspaceMode = isTainted ? 'inplace' : (input.workspaceMode ?? 'auto')
  const effectiveReadonly =
    isTainted ||
    input.readonly === true ||
    effectiveIntent === 'explore' ||
    (effectiveIntent === 'plan' && input.readonly !== false)
  const triggerOrigin: TaskTriggerOrigin | undefined = isTainted
    ? 'external'
    : input.triggerOrigin
  const governanceMeta: Pick<
    ChatMeta,
    'findingMeta' | 'blueprintRef' | 'sourceTrust' | 'taintSources' | 'stagingDrafts'
  > = {
    ...(input.findingMeta !== undefined ? { findingMeta: input.findingMeta } : {}),
    ...(input.blueprintRef !== undefined ? { blueprintRef: input.blueprintRef } : {}),
    ...(input.sourceTrust !== undefined ? { sourceTrust: input.sourceTrust } : {}),
    ...(input.taintSources !== undefined && input.taintSources.length > 0
      ? { taintSources: input.taintSources }
      : {}),
    ...(input.stagingDrafts !== undefined && input.stagingDrafts.length > 0
      ? { stagingDrafts: input.stagingDrafts }
      : {}),
  }
  return {
    isTainted,
    effectiveIntent,
    effectiveReadonly,
    requestedMode,
    triggerOrigin,
    allowAutoMergeLocal: !isTainted && input.autoMergeLocal === true,
    governanceMeta,
  }
}

/**
 * 收敛 `task.create` 实际可执行的初始化脚本：
 * - 只读或携带外部污点（`effectiveReadonly || isTainted`）的任务严禁执行任何 `setupCommand`：
 *   显式传入非空 `explicitSetupCommand` 时直接抛出 `BAD_REQUEST` 拒绝，项目默认脚本则静默跳过；
 * - `useReadonlyDetached` 同样清空脚本；
 * - `inplace` 模式跳过项目默认 `defaultSetupCommand`，仅允许非只读、非污点且调用方显式传入的脚本；
 * - 非只读、非污点的隔离工作区（`worktree` / `copy`）按显式覆盖优先于项目默认执行。
 */
export function resolveEffectiveSetupCommand(input: {
  explicitSetupCommand?: string
  defaultSetupCommand?: string
  effectiveReadonly: boolean
  isTainted: boolean
  resolvedMode: TaskWorkspaceMode
  useReadonlyDetached: boolean
}): string {
  const explicit = input.explicitSetupCommand?.trim() ?? ''
  if (input.effectiveReadonly || input.isTainted) {
    if (explicit.length > 0) {
      throw new ChatOpError('BAD_REQUEST', '只读或外部不可信来源任务禁止执行 setupCommand')
    }
    return ''
  }
  if (input.useReadonlyDetached) return ''
  if (input.resolvedMode === 'inplace') return explicit
  return input.explicitSetupCommand !== undefined
    ? explicit
    : (input.defaultSetupCommand?.trim() ?? '')
}

/**
 * 外部 T2 / Taint 硬门禁（Fail-Closed）：
 * 对携带外部污点的任务，`task.setIntent` / `task.promoteWorkspace` / 从该 Plan Task 建 Mission
 * 仅在非后台事件轮次且显式 `humanConfirmed === true` 时放行；缺省（`undefined`）或 `false` 一律拒绝。
 */
export function assertTaintedTaskHumanConfirmed(
  meta: ChatMeta,
  actionLabel: string,
  options: { humanConfirmed?: boolean; fromEventTurn?: boolean } = {},
): void {
  if (!isTaintedTaskSource(meta)) return
  if (options.fromEventTurn === true || options.humanConfirmed !== true) {
    throw new ChatOpError(
      'UNAUTHORIZED',
      `任务 ${meta.chatId} 携带外部不可信来源污点（${meta.sourceTrust ?? 'untrusted'}），禁止在后台事件轮次或未经人工确认时执行 ${actionLabel}`,
    )
  }
}

/** 构造带 `adoptedAt` 的 FindingMeta 补丁（仅在原任务携带 `findingMeta` 且尚未记录 `adoptedAt` 时返回）。 */
export function markFindingAdopted(
  findingMeta: TaskFindingMeta | undefined,
  adoptedAt: string,
): TaskFindingMeta | undefined {
  if (findingMeta === undefined || findingMeta.adoptedAt !== undefined) return undefined
  return { ...findingMeta, adoptedAt }
}

/** 归档带 `findingMeta.fingerprint` 的任务时，若 `dismissFindingPermanently === true` 则写入永久忽略表。 */
export function recordArchivedFindingDismissal(
  brokerRoot: string,
  meta: ChatMeta,
  input: { dismissFindingPermanently?: boolean; dismissFindingReason?: string },
  nowIso: string,
): boolean {
  if (input.dismissFindingPermanently !== true) return false
  const fm = meta.findingMeta
  if (fm === undefined || fm.fingerprint.trim().length === 0) return false
  const store = new FindingDedupeStore(brokerRoot)
  store.recordDismissed({
    scopeKey: scopeKeyForProjectPath(meta.projectPath),
    fingerprint: fm.fingerprint,
    category: fm.category,
    title: meta.title?.trim() || fm.fingerprint,
    ...(input.dismissFindingReason !== undefined ? { reason: input.dismissFindingReason } : {}),
    dismissedAt: nowIso,
    sourceChatId: meta.chatId,
  })
  return true
}

/**
 * `task.executeStagingDrafts` RPC 处理器：
 * - 强校验 `humanConfirmed === true`（未确认直接拒绝并阻断外发）；
 * - 复用 `executeTaskStagingDrafts` 执行确定性 SCM 外发与丢弃，更新任务 `stagingDrafts` 状态并写审计日志。
 */
export async function handleTaskExecuteStagingDraftsOp(
  ctx: ChatManagerOpsContext,
  body: unknown,
): Promise<TaskExecuteStagingDraftsResponse> {
  if (!ctx.tasksAllowed()) {
    throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.executeStagingDrafts 需要协商 tasks.v1')
  }
  if (isRecord(body) && body.humanConfirmed !== true) {
    throw new ChatOpError(
      'UNAUTHORIZED',
      'task.executeStagingDrafts 必须由人工显式确认（humanConfirmed: true）',
    )
  }
  const parsed = taskExecuteStagingDraftsBodySchema.safeParse(body)
  if (!parsed.success) {
    throw new ChatOpError('BAD_REQUEST', 'invalid task.executeStagingDrafts body')
  }
  const input = parsed.data
  if (input.approvedDraftIds.length === 0 && (input.discardDraftIds?.length ?? 0) === 0) {
    throw new ChatOpError('BAD_REQUEST', '至少需要指定一条待外发或待丢弃的草稿')
  }

  const meta = await readChatMeta(ctx.root, input.chatId)
  if (meta === null) {
    throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
  }
  if (meta.kind !== 'task') {
    throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持执行 StagingDraft 外发')
  }
  if (meta.archived === true || meta.closedAt !== undefined) {
    throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 不可执行 StagingDraft 外发')
  }
  if (meta.stagingDrafts === undefined || meta.stagingDrafts.length === 0) {
    throw new ChatOpError('BAD_REQUEST', '当前 Task 不存在待处理的 StagingDraft')
  }

  const nowIso = ctx.now().toISOString()
  let result
  try {
    result = await executeTaskStagingDrafts({
      brokerRoot: ctx.root,
      chatId: meta.chatId,
      ...(meta.projectPath !== undefined ? { projectPath: meta.projectPath } : {}),
      stagingDrafts: meta.stagingDrafts,
      approvedDraftIds: input.approvedDraftIds,
      ...(input.editedDrafts !== undefined ? { editedDrafts: input.editedDrafts } : {}),
      ...(input.discardDraftIds !== undefined ? { discardDraftIds: input.discardDraftIds } : {}),
      humanConfirmed: input.humanConfirmed,
      ...(ctx.executeStagingDraft !== undefined ? { executor: ctx.executeStagingDraft } : {}),
      nowIso,
    })
  } catch (error) {
    if (error instanceof ChatOpError) throw error
    throw new ChatOpError(
      'INTERNAL',
      error instanceof Error ? error.message : String(error),
    )
  }

  if (result.changed) {
    await withChatMetaLock(ctx.root, meta.chatId, async () => {
      await patchChatMetaAndInvalidate(ctx, meta.chatId, {
        stagingDrafts: result.stagingDrafts,
        updatedAt: nowIso,
      })
    })
    ctx.notifyChatsChanged()
  }

  return {
    chatId: meta.chatId,
    stagingDrafts: result.stagingDrafts,
    sentCount: result.sentCount,
    ...(result.discardedCount > 0 ? { discardedCount: result.discardedCount } : {}),
  }
}

/** 从 `inspectDirectory` 结果提取 `inplace` explore/plan 任务的主目录分支健康诊断快照。 */
export function buildInplaceBranchHealth(
  inspected: GitDirectoryInspection | undefined,
  inspectedAt: string,
): InplaceBranchHealth | undefined {
  if (inspected === undefined || !inspected.isGitRepo || !inspected.hasCommits) return undefined
  if (
    inspected.currentBranch === undefined &&
    inspected.defaultBranch === undefined &&
    inspected.isDetached === undefined &&
    inspected.behindDefaultBranch === undefined &&
    inspected.dirty === undefined
  ) {
    return undefined
  }
  return {
    ...(inspected.currentBranch !== undefined ? { currentBranch: inspected.currentBranch } : {}),
    ...(inspected.defaultBranch !== undefined ? { defaultBranch: inspected.defaultBranch } : {}),
    ...(inspected.isDetached !== undefined ? { isDetached: inspected.isDetached } : {}),
    ...(inspected.behindDefaultBranch !== undefined
      ? { behindDefaultBranch: inspected.behindDefaultBranch }
      : {}),
    ...(inspected.dirty !== undefined ? { dirty: inspected.dirty } : {}),
    inspectedAt,
  }
}
