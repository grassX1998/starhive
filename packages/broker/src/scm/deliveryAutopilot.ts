import { createHash, randomUUID } from 'node:crypto'

import type {
  BrokerEvtBody,
  ProjectDeliveryDefaults,
  TaskAutoMergeMode,
  TaskConflictStrategy,
  TaskDeliveryPolicy,
  TaskDeliveryState,
  TaskDeliveryUpdateBody,
  TaskDeliveryUpdateResponse,
  TaskMergeMethod,
  TaskRemoteStatus,
} from '@starhive/protocol'

import { loadChatState, readChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import { silentLogger, type Logger } from '../log.js'
import { readTaskDeliveryState, writeTaskDeliveryState } from './deliveryStore.js'
import { ScmError } from './errors.js'
import type { ScmManager } from './manager.js'
import { readTaskRemoteStatus, writeTaskRemoteStatus } from './remoteStatusStore.js'

export const AUTOPILOT_MESSAGE_PREFIX = '[Starhive 自动托管'

const DEFAULT_MERGE_METHOD: TaskMergeMethod = 'squash'
const DEFAULT_CONFLICT_STRATEGY: TaskConflictStrategy = 'merge'
const DEFAULT_MAX_CI_FIX_ROUNDS = 6
const DEFAULT_MAX_CONFLICT_ROUNDS = 5
const DEFAULT_MAX_TRANSIENT_MERGE_RETRIES = 3
const DEFAULT_STALE_WATCH_MS = 2 * 60 * 60 * 1000 // 2h 无进展自动熔断暂停
const MAX_FAILED_CHECKS_TO_FETCH = 3

function isTransientMergeError(message: string): boolean {
  return /base branch was modified|head branch was modified|try the merge again|mergeability/i.test(
    message,
  )
}

export interface DeliveryChatBridge {
  isChatIdleAndReady(chatId: string): Promise<boolean>
  sendAutopilotPrompt(chatId: string, prompt: string): Promise<void>
  invalidateChatSummary?(chatId: string): void
}

export interface DeliveryAutopilotDeps {
  brokerRoot: string
  scm: ScmManager
  getGit: () => GitManager | undefined
  getChatBridge: () => DeliveryChatBridge | null
  sendTaskRemoteStatus: (body: BrokerEvtBody<'task.remoteStatus'>) => boolean
  now?: () => Date
  staleWatchMs?: number
  logger?: Logger
}

export interface ConfigureDeliveryInput {
  autoMerge?: boolean
  mergeMethod?: TaskMergeMethod
  autoFixCi?: boolean
  autoResolveConflict?: boolean
  conflictStrategy?: TaskConflictStrategy
  maxCiFixRounds?: number
  maxConflictRounds?: number
  prNumber?: number
  headSha?: string
  nodeId?: string
}

export interface DeliveryAutopilot {
  getState(chatId: string): Promise<TaskDeliveryState | null>
  attachDelivery(chatId: string, status: TaskRemoteStatus): Promise<TaskRemoteStatus>
  configureAfterPr(chatId: string, input: ConfigureDeliveryInput): Promise<TaskDeliveryState>
  handleUpdate(body: TaskDeliveryUpdateBody): Promise<TaskDeliveryUpdateResponse>
  pause(chatId: string, reason: string): Promise<TaskDeliveryState>
  onRemoteStatus(chatId: string, status: TaskRemoteStatus): Promise<TaskRemoteStatus>
  onUserInterrupt(chatId: string): Promise<void>
}

export function resolveDefaultPolicy(defaults?: ProjectDeliveryDefaults): TaskDeliveryPolicy {
  return {
    autoMerge: false,
    mergeMethod: defaults?.defaultMergeMethod ?? DEFAULT_MERGE_METHOD,
    autoFixCi: false,
    autoResolveConflict: false,
    conflictStrategy: defaults?.conflictStrategy ?? DEFAULT_CONFLICT_STRATEGY,
    maxCiFixRounds: defaults?.maxCiFixRounds ?? DEFAULT_MAX_CI_FIX_ROUNDS,
    maxConflictRounds: defaults?.maxConflictRounds ?? DEFAULT_MAX_CONFLICT_ROUNDS,
  }
}

function fingerprintFailure(entries: readonly { name: string; excerpt: string }[]): string {
  const hash = createHash('sha256')
  for (const item of entries) {
    hash.update(item.name)
    hash.update('\0')
    hash.update(item.excerpt.slice(-2000))
    hash.update('\0')
  }
  return hash.digest('hex').slice(0, 32)
}

function buildCiFixPrompt(params: {
  round: number
  maxRounds: number
  branch: string
  baseBranch: string
  prNumber?: number
  prUrl?: string
  failedLogs: readonly { name: string; excerpt: string; url?: string }[]
}): string {
  const header = `${AUTOPILOT_MESSAGE_PREFIX} · CI 失败修复 第 ${params.round}/${params.maxRounds} 轮]`
  const prLine =
    params.prNumber !== undefined
      ? `关联 PR/MR：#${params.prNumber}${params.prUrl !== undefined ? ` (${params.prUrl})` : ''}`
      : `分支：${params.branch} → ${params.baseBranch}`
  const logsBlock = params.failedLogs
    .map(item => {
      const title = item.url !== undefined ? `### ${item.name} (${item.url})` : `### ${item.name}`
      return `${title}\n\`\`\`\n${item.excerpt.slice(-4000)}\n\`\`\``
    })
    .join('\n\n')
  return [
    header,
    prLine,
    '',
    '远端 CI 检查失败，请按以下步骤自动修复：',
    '1. 根据下方失败日志定位根因，做最小必要修改；',
    '2. 在本地复现并运行必要的校验（如 typecheck / test / lint）确保通过；',
    '3. 提交修改并执行 `starhive-task push` 推送到当前分支后直接结束本轮（无需重复询问是否建 PR，也不要在终端轮询等待 CI）；',
    '4. 如遇无法自行解决的环境/权限/高风险业务问题，请执行 `starhive-task pause --reason "<原因>"` 并向用户说明。',
    '',
    logsBlock,
  ].join('\n')
}

function buildConflictPrompt(params: {
  round: number
  maxRounds: number
  branch: string
  baseBranch: string
  strategy: TaskConflictStrategy
  prNumber?: number
  prUrl?: string
}): string {
  const header = `${AUTOPILOT_MESSAGE_PREFIX} · 代码冲突解决 第 ${params.round}/${params.maxRounds} 轮]`
  const prLine =
    params.prNumber !== undefined
      ? `关联 PR/MR：#${params.prNumber}${params.prUrl !== undefined ? ` (${params.prUrl})` : ''}`
      : `分支：${params.branch} → ${params.baseBranch}`
  const cmdHint =
    params.strategy === 'rebase'
      ? `执行 \`git rebase origin/${params.baseBranch}\` 解决冲突，验证通过后使用 \`starhive-task push --force-with-lease\` 推送。`
      : `执行 \`git merge origin/${params.baseBranch}\` 解决冲突，提交合并结果并验证通过后使用 \`starhive-task push\` 推送。`
  return [
    header,
    prLine,
    '',
    `检测到当前分支与目标基线 \`${params.baseBranch}\` 存在代码冲突（已预先拉取最新远端引用）。请按以下步骤处理：`,
    `1. ${cmdHint}`,
    '2. 解决冲突时保留当前 Task 的核心改动与基线最新变更，并运行本地校验确认构建与测试通过；',
    '3. 推送完成后直接结束本轮（无需重复询问建 PR，也不要在终端等待 CI）；',
    '4. 如果冲突涉及高风险业务逻辑难以自动裁决，切勿盲目覆盖——请立即执行 `starhive-task pause --reason "存在需人工裁决的业务冲突"` 并通过问题卡向用户确认。',
  ].join('\n')
}

export function createDeliveryAutopilot(deps: DeliveryAutopilotDeps): DeliveryAutopilot {
  const now = deps.now ?? (() => new Date())
  const logger = deps.logger ?? silentLogger
  const staleWatchMs = deps.staleWatchMs ?? DEFAULT_STALE_WATCH_MS
  const locks = new Map<string, Promise<void>>()
  const transientMergeRetries = new Map<string, { key: string; count: number }>()

  function serialized<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(chatId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const cleanup = run.then(
      () => undefined,
      () => undefined,
    )
    locks.set(chatId, cleanup)
    void cleanup.finally(() => {
      if (locks.get(chatId) === cleanup) locks.delete(chatId)
    })
    return run
  }

  async function saveAndPublish(
    chatId: string,
    delivery: TaskDeliveryState,
    existingRemote?: TaskRemoteStatus | null,
  ): Promise<TaskRemoteStatus | undefined> {
    await writeTaskDeliveryState(deps.brokerRoot, chatId, delivery)
    const remote =
      existingRemote !== undefined
        ? existingRemote
        : await readTaskRemoteStatus(deps.brokerRoot, chatId)
    if (remote === null) return undefined
    const nextRemote: TaskRemoteStatus = {
      ...remote,
      delivery,
    }
    await writeTaskRemoteStatus(deps.brokerRoot, chatId, nextRemote)
    deps.sendTaskRemoteStatus({ chatId, status: nextRemote })
    deps.getChatBridge()?.invalidateChatSummary?.(chatId)
    return nextRemote
  }

  async function getState(chatId: string): Promise<TaskDeliveryState | null> {
    return readTaskDeliveryState(deps.brokerRoot, chatId)
  }

  async function attachDelivery(
    chatId: string,
    status: TaskRemoteStatus,
  ): Promise<TaskRemoteStatus> {
    const delivery = await readTaskDeliveryState(deps.brokerRoot, chatId)
    if (delivery === null) return status
    return { ...status, delivery }
  }

  async function resolveAutoMergeSetup(params: {
    chatId: string
    wantAutoMerge: boolean
    mergeMethod: TaskMergeMethod
    allowFallback: boolean
    prNumber?: number
    headSha?: string
    nodeId?: string
  }): Promise<{
    enabled: boolean
    mode?: TaskAutoMergeMode
    note?: string
  }> {
    const meta = await readChatMeta(deps.brokerRoot, params.chatId)
    if (meta === null) return { enabled: false }
    const ctx = await deps.scm.resolveTaskRemote(meta).catch(() => null)
    const cachedRemote = await readTaskRemoteStatus(deps.brokerRoot, params.chatId)
    const prNumber = params.prNumber ?? cachedRemote?.pr?.number
    const headSha = params.headSha ?? cachedRemote?.headSha

    if (!params.wantAutoMerge) {
      if (ctx !== null && prNumber !== undefined) {
        await deps.scm
          .disableAutoMerge(ctx, {
            prNumber,
            ...(params.nodeId !== undefined ? { nodeId: params.nodeId } : {}),
          })
          .catch(() => undefined)
      }
      return { enabled: false }
    }

    if (ctx === null || prNumber === undefined) {
      return {
        enabled: params.allowFallback,
        ...(params.allowFallback ? { mode: 'broker_fallback' as const } : {}),
      }
    }

    const attempt = await deps.scm
      .enableAutoMerge(ctx, {
        prNumber,
        mergeMethod: params.mergeMethod,
        ...(headSha !== undefined ? { headSha } : {}),
        ...(params.nodeId !== undefined ? { nodeId: params.nodeId } : {}),
      })
      .catch((error: unknown) => ({
        ok: false,
        fallbackAllowed: true,
        reason: (error as Error).message,
      }))

    if (attempt.ok) {
      return { enabled: true, mode: 'native' }
    }
    if (attempt.fallbackAllowed !== false && params.allowFallback) {
      logger.info(
        `native auto-merge unavailable for ${params.chatId} (#${prNumber}), using broker_fallback: ${attempt.reason ?? ''}`,
      )
      return {
        enabled: true,
        mode: 'broker_fallback',
        ...(attempt.reason !== undefined ? { note: attempt.reason } : {}),
      }
    }
    return {
      enabled: false,
      ...(attempt.reason !== undefined ? { note: attempt.reason } : {}),
    }
  }

  async function configureAfterPr(
    chatId: string,
    input: ConfigureDeliveryInput,
  ): Promise<TaskDeliveryState> {
    return serialized(chatId, async () => {
      const meta = await readChatMeta(deps.brokerRoot, chatId)
      if (meta === null) {
        throw new ScmError('NOT_FOUND', `对话不存在：${chatId}`)
      }
      const projectDefaults =
        meta.projectPath !== undefined
          ? (await deps.scm.getProjectTaskDefaults(meta.projectPath).catch(() => null))
              ?.deliveryDefaults
          : undefined
      const basePolicy = resolveDefaultPolicy(projectDefaults)
      const prev = await readTaskDeliveryState(deps.brokerRoot, chatId)
      const stamp = now().toISOString()

      const mergeMethod = input.mergeMethod ?? prev?.policy.mergeMethod ?? basePolicy.mergeMethod
      const wantAutoMerge = input.autoMerge ?? prev?.policy.autoMerge ?? false
      const allowFallback = projectDefaults?.allowBrokerFallbackMerge !== false
      const autoFixCi = input.autoFixCi ?? prev?.policy.autoFixCi ?? false
      const autoResolveConflict =
        input.autoResolveConflict ?? prev?.policy.autoResolveConflict ?? false
      const conflictStrategy =
        input.conflictStrategy ?? prev?.policy.conflictStrategy ?? basePolicy.conflictStrategy
      const maxCiFixRounds =
        input.maxCiFixRounds ?? prev?.policy.maxCiFixRounds ?? basePolicy.maxCiFixRounds
      const maxConflictRounds =
        input.maxConflictRounds ?? prev?.policy.maxConflictRounds ?? basePolicy.maxConflictRounds

      const autoMergeSetup = await resolveAutoMergeSetup({
        chatId,
        wantAutoMerge,
        mergeMethod,
        allowFallback,
        ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
        ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId } : {}),
      })

      const active = autoMergeSetup.enabled || autoFixCi || autoResolveConflict
      const policy: TaskDeliveryPolicy = {
        autoMerge: autoMergeSetup.enabled,
        ...(autoMergeSetup.mode !== undefined ? { autoMergeMode: autoMergeSetup.mode } : {}),
        mergeMethod,
        autoFixCi,
        autoResolveConflict,
        conflictStrategy,
        maxCiFixRounds,
        maxConflictRounds,
      }

      const next: TaskDeliveryState = {
        phase: active ? 'watching' : 'off',
        policy,
        ciFixRounds: prev?.ciFixRounds ?? 0,
        conflictRounds: prev?.conflictRounds ?? 0,
        ...(prev?.lastHandledCiSha !== undefined ? { lastHandledCiSha: prev.lastHandledCiSha } : {}),
        ...(prev?.lastHandledConflictKey !== undefined
          ? { lastHandledConflictKey: prev.lastHandledConflictKey }
          : {}),
        ...(prev?.lastFailureFingerprint !== undefined
          ? { lastFailureFingerprint: prev.lastFailureFingerprint }
          : {}),
        ...(wantAutoMerge && !autoMergeSetup.enabled && autoMergeSetup.note !== undefined
          ? { pausedReason: `自动合并未能开启：${autoMergeSetup.note}` }
          : {}),
        startedAt: prev?.startedAt ?? stamp,
        updatedAt: stamp,
      }
      await saveAndPublish(chatId, next)
      return next
    })
  }

  async function handleUpdate(body: TaskDeliveryUpdateBody): Promise<TaskDeliveryUpdateResponse> {
    return serialized(body.chatId, async () => {
      const meta = await readChatMeta(deps.brokerRoot, body.chatId)
      if (meta === null) {
        throw new ScmError('NOT_FOUND', `对话不存在：${body.chatId}`)
      }
      if (meta.kind !== 'task') {
        throw new ScmError('BAD_REQUEST', '仅 Task 会话支持交付托管控制')
      }
      const projectDefaults =
        meta.projectPath !== undefined
          ? (await deps.scm.getProjectTaskDefaults(meta.projectPath).catch(() => null))
              ?.deliveryDefaults
          : undefined
      const basePolicy = resolveDefaultPolicy(projectDefaults)
      const prev = await readTaskDeliveryState(deps.brokerRoot, body.chatId)
      const stamp = now().toISOString()

      if (body.action === 'pause') {
        const currentPolicy = prev?.policy ?? basePolicy
        const next: TaskDeliveryState = {
          phase: 'paused',
          policy: currentPolicy,
          ciFixRounds: prev?.ciFixRounds ?? 0,
          conflictRounds: prev?.conflictRounds ?? 0,
          ...(prev?.lastHandledCiSha !== undefined ? { lastHandledCiSha: prev.lastHandledCiSha } : {}),
          ...(prev?.lastHandledConflictKey !== undefined
            ? { lastHandledConflictKey: prev.lastHandledConflictKey }
            : {}),
          ...(prev?.lastFailureFingerprint !== undefined
            ? { lastFailureFingerprint: prev.lastFailureFingerprint }
            : {}),
          pausedReason: body.reason ?? '已手动暂停自动托管',
          ...(prev?.startedAt !== undefined ? { startedAt: prev.startedAt } : {}),
          updatedAt: stamp,
        }
        const remoteStatus = await saveAndPublish(body.chatId, next)
        return { delivery: next, ...(remoteStatus !== undefined ? { remoteStatus } : {}) }
      }

      if (body.action === 'disable') {
        await resolveAutoMergeSetup({
          chatId: body.chatId,
          wantAutoMerge: false,
          mergeMethod: prev?.policy.mergeMethod ?? basePolicy.mergeMethod,
          allowFallback: false,
        })
        const next: TaskDeliveryState = {
          phase: 'off',
          policy: {
            ...(prev?.policy ?? basePolicy),
            autoMerge: false,
            autoFixCi: false,
            autoResolveConflict: false,
          },
          ciFixRounds: prev?.ciFixRounds ?? 0,
          conflictRounds: prev?.conflictRounds ?? 0,
          updatedAt: stamp,
        }
        const remoteStatus = await saveAndPublish(body.chatId, next)
        return { delivery: next, ...(remoteStatus !== undefined ? { remoteStatus } : {}) }
      }

      const mergeMethod = body.mergeMethod ?? prev?.policy.mergeMethod ?? basePolicy.mergeMethod
      const wantAutoMerge = body.autoMerge ?? prev?.policy.autoMerge ?? false
      const allowFallback = projectDefaults?.allowBrokerFallbackMerge !== false
      const autoFixCi = body.autoFixCi ?? prev?.policy.autoFixCi ?? false
      const autoResolveConflict =
        body.autoResolveConflict ?? prev?.policy.autoResolveConflict ?? false
      const conflictStrategy =
        body.conflictStrategy ?? prev?.policy.conflictStrategy ?? basePolicy.conflictStrategy
      const maxCiFixRounds =
        body.maxCiFixRounds ?? prev?.policy.maxCiFixRounds ?? basePolicy.maxCiFixRounds
      const maxConflictRounds =
        body.maxConflictRounds ?? prev?.policy.maxConflictRounds ?? basePolicy.maxConflictRounds

      let autoMergeEnabled = wantAutoMerge
      let autoMergeMode = prev?.policy.autoMergeMode
      if (body.autoMerge !== undefined || body.mergeMethod !== undefined || body.action === 'resume') {
        const setup = await resolveAutoMergeSetup({
          chatId: body.chatId,
          wantAutoMerge,
          mergeMethod,
          allowFallback,
        })
        autoMergeEnabled = setup.enabled
        autoMergeMode = setup.mode
      }

      const active = autoMergeEnabled || autoFixCi || autoResolveConflict
      const resetCounters = body.action === 'resume'
      if (resetCounters) transientMergeRetries.delete(body.chatId)
      const next: TaskDeliveryState = {
        phase: active ? 'watching' : 'off',
        policy: {
          autoMerge: autoMergeEnabled,
          ...(autoMergeMode !== undefined ? { autoMergeMode } : {}),
          mergeMethod,
          autoFixCi,
          autoResolveConflict,
          conflictStrategy,
          maxCiFixRounds,
          maxConflictRounds,
        },
        ciFixRounds: resetCounters ? 0 : (prev?.ciFixRounds ?? 0),
        conflictRounds: resetCounters ? 0 : (prev?.conflictRounds ?? 0),
        ...(!resetCounters && prev?.lastHandledCiSha !== undefined
          ? { lastHandledCiSha: prev.lastHandledCiSha }
          : {}),
        ...(!resetCounters && prev?.lastHandledConflictKey !== undefined
          ? { lastHandledConflictKey: prev.lastHandledConflictKey }
          : {}),
        startedAt: stamp,
        updatedAt: stamp,
      }
      const remoteStatus = await saveAndPublish(body.chatId, next)
      return { delivery: next, ...(remoteStatus !== undefined ? { remoteStatus } : {}) }
    })
  }

  async function pause(chatId: string, reason: string): Promise<TaskDeliveryState> {
    const res = await handleUpdate({ chatId, action: 'pause', reason })
    return res.delivery
  }

  async function resolveRemoteBaseSha(workRoot: string, baseBranch: string): Promise<string | undefined> {
    const git = deps.getGit()
    if (git === undefined) return undefined
    await git.fetch({ root: workRoot, ref: baseBranch }).catch(() => undefined)
    const check = await git
      .mergeCheck({ root: workRoot, branch: `origin/${baseBranch}`, baseRef: baseBranch })
      .catch(() => null)
    return check?.headSha ?? undefined
  }

  async function onRemoteStatus(
    chatId: string,
    incoming: TaskRemoteStatus,
  ): Promise<TaskRemoteStatus> {
    return serialized(chatId, async () => {
      let state = await readTaskDeliveryState(deps.brokerRoot, chatId)
      if (state === null || state.phase === 'off') {
        return state !== null ? { ...incoming, delivery: state } : incoming
      }

      const stamp = now().toISOString()
      const nowMs = now().getTime()
      const pr = incoming.pr

      // 1. 已合并：终态，不做自动归档，只标记 merged 供 UI 高亮回收图标
      if (incoming.mergedIntoBase || pr?.state === 'merged') {
        if (state.phase !== 'merged') {
          state = {
            ...state,
            phase: 'merged',
            updatedAt: stamp,
          }
          delete state.pausedReason
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        }
        return { ...incoming, delivery: state }
      }

      if (state.phase === 'paused' || state.phase === 'merged') {
        return { ...incoming, delivery: state }
      }

      // 2. PR 被关闭或转为 Draft：暂停托管
      if (pr === undefined || pr.state === 'closed' || pr.draft) {
        state = {
          ...state,
          phase: 'paused',
          pausedReason:
            pr === undefined
              ? '未找到关联 PR/MR，已暂停自动托管'
              : pr.state === 'closed'
                ? 'PR/MR 已关闭，已暂停自动托管'
                : 'PR/MR 处于 Draft 状态，已暂停自动托管',
          updatedAt: stamp,
        }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        return { ...incoming, delivery: state }
      }

      // 3. 若处于修复中但观测到新 headSha（Agent 已推送新提交），切回 watching
      if (
        (state.phase === 'fixing_ci' || state.phase === 'resolving_conflict') &&
        incoming.headSha !== undefined &&
        incoming.headSha !== state.lastHandledCiSha &&
        (state.lastHandledConflictKey === undefined ||
          !state.lastHandledConflictKey.startsWith(`${incoming.headSha}:`))
      ) {
        state = {
          ...state,
          phase: 'watching',
          updatedAt: stamp,
        }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
      }

      // 4. 总托管超时检查（默认 2h 无进展自动熔断）
      const anchorTime = Date.parse(state.updatedAt)
      if (Number.isFinite(anchorTime) && nowMs - anchorTime > staleWatchMs) {
        state = {
          ...state,
          phase: 'paused',
          pausedReason: '自动托管长时间无进展，已自动暂停，请检查 PR 状态',
          updatedAt: stamp,
        }
        await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        return { ...incoming, delivery: state }
      }

      if (state.phase !== 'watching') {
        return { ...incoming, delivery: state }
      }

      const meta = await readChatMeta(deps.brokerRoot, chatId)
      if (meta === null || meta.closedAt !== undefined || meta.archived === true) {
        return { ...incoming, delivery: state }
      }

      // 5. Broker 兜底自动合并（当仓库不支持平台原生 Auto-merge 时）
      const ciReadyForMerge =
        incoming.ci.state === 'passed' || (incoming.ci.state === 'none' && incoming.ci.total === 0)
      if (
        state.policy.autoMerge &&
        state.policy.autoMergeMode === 'broker_fallback' &&
        pr.state === 'open' &&
        !pr.draft &&
        pr.hasConflicts !== true &&
        pr.mergeable !== false &&
        ciReadyForMerge
      ) {
        const ctx = await deps.scm.resolveTaskRemote(meta).catch(() => null)
        if (ctx !== null) {
          try {
            state = { ...state, phase: 'merging', updatedAt: stamp }
            await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
            const mergeRes = await deps.scm.mergePr(ctx, {
              prNumber: pr.number,
              mergeMethod: state.policy.mergeMethod,
              ...(incoming.headSha !== undefined ? { headSha: incoming.headSha } : {}),
            })
            if (mergeRes.merged) {
              transientMergeRetries.delete(chatId)
              const mergedAt = now().toISOString()
              state = { ...state, phase: 'merged', updatedAt: mergedAt }
              delete state.pausedReason
              await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
              return {
                ...incoming,
                pr: { ...pr, state: 'merged', mergedAt },
                mergedIntoBase: true,
                delivery: state,
              }
            }
            state = { ...state, phase: 'watching', updatedAt: now().toISOString() }
            await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
          } catch (error) {
            const errMsg = (error as Error).message
            if (isTransientMergeError(errMsg)) {
              const retryKey = `${pr.number}:${incoming.headSha ?? ''}`
              const prevRetry = transientMergeRetries.get(chatId)
              const nextCount = prevRetry?.key === retryKey ? prevRetry.count + 1 : 1
              transientMergeRetries.set(chatId, { key: retryKey, count: nextCount })
              if (nextCount < DEFAULT_MAX_TRANSIENT_MERGE_RETRIES) {
                logger.warn(
                  `broker fallback merge transient failure for ${chatId} (${nextCount}/${DEFAULT_MAX_TRANSIENT_MERGE_RETRIES}), keeping watching: ${errMsg}`,
                )
                state = { ...state, phase: 'watching', updatedAt: now().toISOString() }
                await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
                return { ...incoming, delivery: state }
              }
            }
            transientMergeRetries.delete(chatId)
            logger.warn(`broker fallback merge failed for ${chatId}: ${errMsg}`)
            state = {
              ...state,
              phase: 'paused',
              pausedReason: `自动合并失败：${errMsg.slice(0, 300)}`,
              updatedAt: now().toISOString(),
            }
            await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
            return { ...incoming, delivery: state }
          }
        }
      }

      const bridge = deps.getChatBridge()
      if (bridge === null) {
        return { ...incoming, delivery: state }
      }

      // 6. 代码冲突自动解决
      if (state.policy.autoResolveConflict && pr.hasConflicts === true) {
        if (state.conflictRounds >= state.policy.maxConflictRounds) {
          state = {
            ...state,
            phase: 'paused',
            pausedReason: `代码冲突自动解决已达上限（${state.policy.maxConflictRounds} 轮），请人工介入`,
            updatedAt: stamp,
          }
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
          return { ...incoming, delivery: state }
        }
        const idle = await bridge.isChatIdleAndReady(chatId)
        if (!idle) {
          return { ...incoming, delivery: state }
        }
        const workRoot = meta.worktree?.path ?? meta.cwd
        const remoteBaseSha = (await resolveRemoteBaseSha(workRoot, incoming.baseBranch)) ?? 'unknown'
        const conflictKey = `${incoming.headSha ?? 'head'}:${remoteBaseSha}`
        if (state.lastHandledConflictKey === conflictKey) {
          return { ...incoming, delivery: state }
        }
        const nextRound = state.conflictRounds + 1
        const prompt = buildConflictPrompt({
          round: nextRound,
          maxRounds: state.policy.maxConflictRounds,
          branch: incoming.branch,
          baseBranch: incoming.baseBranch,
          strategy: state.policy.conflictStrategy,
          prNumber: pr.number,
          prUrl: pr.url,
        })
        try {
          await bridge.sendAutopilotPrompt(chatId, prompt)
          state = {
            ...state,
            phase: 'resolving_conflict',
            conflictRounds: nextRound,
            lastHandledConflictKey: conflictKey,
            updatedAt: now().toISOString(),
          }
          delete state.pausedReason
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        } catch (error) {
          logger.warn(`failed to trigger auto conflict resolution for ${chatId}: ${(error as Error).message}`)
        }
        return { ...incoming, delivery: state }
      }

      // 7. CI 失败自动修复
      if (state.policy.autoFixCi && incoming.ci.state === 'failed') {
        if (incoming.headSha !== undefined && state.lastHandledCiSha === incoming.headSha) {
          return { ...incoming, delivery: state }
        }
        if (state.ciFixRounds >= state.policy.maxCiFixRounds) {
          state = {
            ...state,
            phase: 'paused',
            pausedReason: `CI 自动修复已达上限（${state.policy.maxCiFixRounds} 轮），请人工介入`,
            updatedAt: stamp,
          }
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
          return { ...incoming, delivery: state }
        }
        const idle = await bridge.isChatIdleAndReady(chatId)
        if (!idle) {
          return { ...incoming, delivery: state }
        }
        const ctx = await deps.scm.resolveTaskRemote(meta).catch(() => null)
        if (ctx === null) {
          return { ...incoming, delivery: state }
        }
        const failedChecks = incoming.ci.checks
          .filter(
            check =>
              check.status === 'completed' &&
              (check.conclusion === 'failure' || check.conclusion === 'timed_out'),
          )
          .slice(0, MAX_FAILED_CHECKS_TO_FETCH)
        const failedLogs: Array<{ name: string; excerpt: string; url?: string }> = []
        for (const check of failedChecks) {
          try {
            const log = await deps.scm.fetchFailedCheckLog(ctx, check.id)
            failedLogs.push({
              name: log.name,
              excerpt: log.excerpt,
              ...(log.url !== undefined ? { url: log.url } : {}),
            })
          } catch (error) {
            failedLogs.push({
              name: check.name,
              excerpt: `拉取检查日志失败：${(error as Error).message}`,
              ...(check.url !== undefined ? { url: check.url } : {}),
            })
          }
        }
        if (failedLogs.length === 0) {
          failedLogs.push({
            name: 'CI',
            excerpt: '远端 CI 报告失败，请运行 `starhive-task ci-logs --failed` 或本地测试排查。',
          })
        }
        const fp = fingerprintFailure(failedLogs)
        if (state.lastFailureFingerprint !== undefined && state.lastFailureFingerprint === fp) {
          state = {
            ...state,
            phase: 'paused',
            pausedReason: '连续两次 CI 失败日志完全相同，疑似外部环境或非代码问题，已暂停自动修复',
            updatedAt: stamp,
          }
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
          return { ...incoming, delivery: state }
        }
        const nextRound = state.ciFixRounds + 1
        const prompt = buildCiFixPrompt({
          round: nextRound,
          maxRounds: state.policy.maxCiFixRounds,
          branch: incoming.branch,
          baseBranch: incoming.baseBranch,
          prNumber: pr.number,
          prUrl: pr.url,
          failedLogs,
        })
        try {
          await bridge.sendAutopilotPrompt(chatId, prompt)
          state = {
            ...state,
            phase: 'fixing_ci',
            ciFixRounds: nextRound,
            ...(incoming.headSha !== undefined ? { lastHandledCiSha: incoming.headSha } : {}),
            lastFailureFingerprint: fp,
            updatedAt: now().toISOString(),
          }
          delete state.pausedReason
          await writeTaskDeliveryState(deps.brokerRoot, chatId, state)
        } catch (error) {
          logger.warn(`failed to trigger auto CI fix for ${chatId}: ${(error as Error).message}`)
        }
        return { ...incoming, delivery: state }
      }

      return { ...incoming, delivery: state }
    })
  }

  async function onUserInterrupt(chatId: string): Promise<void> {
    await serialized(chatId, async () => {
      const state = await readTaskDeliveryState(deps.brokerRoot, chatId)
      if (state === null) return
      if (state.phase !== 'fixing_ci' && state.phase !== 'resolving_conflict') return
      const next: TaskDeliveryState = {
        ...state,
        phase: 'paused',
        pausedReason: '用户手动中断了自动修复轮次，已暂停托管',
        updatedAt: now().toISOString(),
      }
      await saveAndPublish(chatId, next)
    })
  }

  return {
    getState,
    attachDelivery,
    configureAfterPr,
    handleUpdate,
    pause,
    onRemoteStatus,
    onUserInterrupt,
  }
}

/** 根据磁盘状态判断某个对话是否处于空闲且无挂起审批/问题，避免打断用户。 */
export async function isChatDiskStateIdle(brokerRoot: string, chatId: string): Promise<boolean> {
  const meta = await readChatMeta(brokerRoot, chatId)
  if (meta === null || meta.closedAt !== undefined || meta.archived === true) return false
  const { state } = await loadChatState(brokerRoot, meta)
  return (
    state.turnState === 'idle' &&
    state.pending.size === 0 &&
    state.questions.size === 0
  )
}

export function createAutopilotClientMessageId(): string {
  return `autopilot-${randomUUID()}`
}
