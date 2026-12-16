import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
  deriveDefaultRecyclePolicy,
  deriveTaskDeliveryMode,
  resolveEffectiveDeliveryPolicy,
  taskPromoteWorkspaceBodySchema,
  type ChatSummary,
  type ChatTaskWorkspace,
  type ChatWorkspacePromotedEvent,
  type ProjectVcsKind,
  type TaskIntent,
  type TaskPromoteWorkspaceResponse,
} from '@starhive/protocol'

import { GitError, type GitDirtyInspection, type GitManager } from '../../git/runner.js'
import { ChatOpError } from '../errors.js'
import {
  appendChatEvent,
  chatPaths,
  loadChatState,
  patchChatMeta,
  readChatMeta,
  readMissionLedger,
  withChatMetaLock,
  type ChatMeta,
} from '../log.js'
import {
  createCopyWorkspace,
  evaluateCopyEligibility,
  saveCopyBaseManifest,
} from '../storage/copyWorkspace.js'
import { acquireInplaceLease, releaseInplaceLease } from '../storage/workspaceLease.js'
import { markHostInstancesEnded, waitForHostLockCleared } from './hostRuntimeDelivery.js'
import {
  assertTaintedTaskHumanConfirmed,
  isTaintedTaskSource,
  markFindingAdopted,
} from './taskGovernance.js'
import { runSetupScript } from './taskSetupRunner.js'
import type { ChatManagerOpsContext } from './types.js'

const MAX_HANDOFF_PLAN_CHARS = 6_000
const MAX_HANDOFF_SUMMARY_CHARS = 1_500
const inFlightPromotions = new Set<string>()

async function inspectDirtyState(git: GitManager, projectPath: string): Promise<GitDirtyInspection> {
  if (git.inspectDirtyWorkingTree !== undefined) {
    return git.inspectDirtyWorkingTree(projectPath)
  }
  const status = await git.status({ root: projectPath })
  return {
    dirty: status.changes.length > 0,
    dirtyFiles: status.changes.length,
    samplePaths: status.changes.slice(0, 20).map(c => c.path),
  }
}

async function readTextExcerpt(filePath: string, maxChars: number): Promise<string | null> {
  try {
    const raw = (await readFile(filePath, 'utf8')).trim()
    if (raw.length === 0) return null
    if (raw.length <= maxChars) return raw
    return `${raw.slice(0, maxChars)}\n...（内容已截断，完整正文请直接读取 ${filePath}）`
  } catch {
    return null
  }
}

function describeDeliveryModeForHandoff(
  deliveryMode: 'pr' | 'local-merge' | 'none',
  effectiveDeliveryMode: 'autopilot' | 'prompt' | 'manual' | 'none',
): string {
  if (deliveryMode === 'pr') {
    switch (effectiveDeliveryMode) {
      case 'autopilot':
        return 'PR 自动托管交付（autopilot：完成开发与本地验证后可直接 commit、starhive-task push 与 starhive-task pr create）'
      case 'prompt':
        return 'PR 确认交付（prompt：完成开发与本地验证后请先使用原生问题卡向用户确认交付方式，再 push 与创建 PR）'
      case 'manual':
        return 'PR 手动交付（manual：完成本地开发、提交与验证后汇报结果，不主动 push 或创建 PR）'
      case 'none':
        return '无远端 PR 交付（none）'
    }
  }
  if (deliveryMode === 'local-merge') {
    return '纯本地 Git Worktree 交付（local-merge：完成开发与本地验证后直接汇报，由用户决定是否合并回基准分支）'
  }
  return '副本隔离交付（none：完成开发与验证后汇报，由用户决定是否回写主目录）'
}

async function buildHandoffPrompt(args: {
  root: string
  meta: ChatMeta
  previousIntent: TaskIntent
  nextCwd: string
  targetMode: 'worktree' | 'copy'
  branch?: string
  baseBranch?: string
  deliveryMode: 'pr' | 'local-merge' | 'none'
  effectiveDeliveryMode: 'autopilot' | 'prompt' | 'manual' | 'none'
  carriedUncommitted: boolean
  handoffNotes?: string
  lastAssistantText?: string
  userMessage?: string
}): Promise<string> {
  const {
    root,
    meta,
    previousIntent,
    nextCwd,
    targetMode,
    branch,
    baseBranch,
    deliveryMode,
    effectiveDeliveryMode,
    carriedUncommitted,
    handoffNotes,
    lastAssistantText,
    userMessage,
  } = args

  const planPath = join(chatPaths(root, meta.chatId).planDir, 'plan.md')
  let planExcerpt = await readTextExcerpt(planPath, MAX_HANDOFF_PLAN_CHARS)
  let primaryPlanPath: string | undefined = planExcerpt !== null ? planPath : undefined

  const nativePlanFiles = meta.planFiles ?? []
  if (planExcerpt === null) {
    for (let idx = nativePlanFiles.length - 1; idx >= 0; idx -= 1) {
      const candidate = nativePlanFiles[idx]
      if (candidate === undefined) continue
      const excerpt = await readTextExcerpt(candidate, MAX_HANDOFF_PLAN_CHARS)
      if (excerpt !== null) {
        planExcerpt = excerpt
        primaryPlanPath = candidate
        break
      }
    }
  }

  const lines: string[] = [
    `[Starhive 工作区已晋升：inplace → ${targetMode}，意图 ${previousIntent} → execute]`,
    '当前会话已在新隔离工作区重启并承接此前的方案设计上下文（底层会话已刷新以加载新工作目录与交付工具链）：',
    `- 新工作目录（cwd）：${nextCwd}`,
  ]
  if (branch !== undefined) lines.push(`- 隔离分支：${branch}`)
  if (baseBranch !== undefined) lines.push(`- 基准分支：${baseBranch}`)
  lines.push(`- 交付模式：${describeDeliveryModeForHandoff(deliveryMode, effectiveDeliveryMode)}`)
  if (carriedUncommitted) {
    lines.push('- 未提交改动迁移：已通过 patch 将主目录未提交改动完整迁移至当前新 Worktree（主目录已恢复干净 HEAD）。')
  }
  if (primaryPlanPath !== undefined) {
    lines.push(`- 方案文档路径：${primaryPlanPath}`)
  }
  if (nativePlanFiles.length > 0) {
    const extraPaths = nativePlanFiles.filter(p => p !== primaryPlanPath)
    if (extraPaths.length > 0) {
      lines.push(`- 其他关联计划/Artifact 路径：${extraPaths.join(', ')}`)
    }
  }

  const trimmedHandoffNotes = handoffNotes?.trim() ?? ''
  if (trimmedHandoffNotes.length > 0) {
    lines.push('', '### 已拍板方案与约束', trimmedHandoffNotes)
  }

  if (planExcerpt !== null) {
    lines.push('', '### 承接方案摘要', planExcerpt)
  } else if (lastAssistantText !== undefined && lastAssistantText.trim().length > 0) {
    const trimmed = lastAssistantText.trim()
    const summary =
      trimmed.length <= MAX_HANDOFF_SUMMARY_CHARS
        ? trimmed
        : `${trimmed.slice(0, MAX_HANDOFF_SUMMARY_CHARS)}\n...`
    lines.push('', '### 晋升前最近一轮方案摘要', summary)
  }

  const trimmedUser = userMessage?.trim() ?? ''
  if (trimmedUser.length > 0) {
    lines.push('', '### 用户补充指令', trimmedUser)
  } else {
    lines.push('', '请基于上述已确认方案在当前隔离工作区中直接开始实施，完成后执行本地验证并按交付策略收口。')
  }

  return lines.join('\n')
}

export async function handleTaskPromoteWorkspaceOp(
  ctx: ChatManagerOpsContext,
  body: unknown,
): Promise<TaskPromoteWorkspaceResponse> {
  if (!ctx.tasksAllowed()) {
    throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.promoteWorkspace 需要协商 tasks.v1')
  }
  const parsed = taskPromoteWorkspaceBodySchema.safeParse(body)
  if (!parsed.success) {
    throw new ChatOpError('BAD_REQUEST', 'invalid task.promoteWorkspace body')
  }
  const input = parsed.data
  if (inFlightPromotions.has(input.chatId)) {
    throw new ChatOpError('CONFLICT', '该任务正在执行工作区晋升，请勿重复操作')
  }
  inFlightPromotions.add(input.chatId)

  try {
    const meta = await readChatMeta(ctx.root, input.chatId)
    if (meta === null) {
      throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
    }
    if (meta.kind !== 'task') {
      throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持工作区动态晋升')
    }
    if (meta.archived === true || meta.closedAt !== undefined) {
      throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 不可晋升工作区')
    }
    if (meta.taskKind === 'orchestrator') {
      throw new ChatOpError('BAD_REQUEST', 'Mission 编排会话不支持工作区晋升')
    }
    if (meta.parentTask !== undefined) {
      throw new ChatOpError('BAD_REQUEST', '托管 Subtask 禁止自升维工作区')
    }
    if (meta.missionId !== undefined || meta.orchestrator?.parentTaskId !== undefined) {
      throw new ChatOpError('BAD_REQUEST', 'Mission 阶段子任务禁止自升维工作区')
    }
    if (meta.cronScout === true) {
      throw new ChatOpError('BAD_REQUEST', 'Cron Scout 巡检任务禁止自升维工作区')
    }
    assertTaintedTaskHumanConfirmed(meta, 'task.promoteWorkspace', {
      ...(input.humanConfirmed !== undefined ? { humanConfirmed: input.humanConfirmed } : {}),
    })
    if (meta.managedMissionId !== undefined) {
      const ledger = await readMissionLedger(ctx.root, meta.managedMissionId)
      if (ledger === null || (ledger.phase !== 'completed' && ledger.phase !== 'cancelled')) {
        throw new ChatOpError(
          'CONFLICT',
          `当前 Plan Task 已绑定活跃 Mission（${meta.managedMissionId}），请先完成或取消关联 Mission 后再晋升工作区`,
        )
      }
    }

    const currentMode = meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
    if (currentMode === 'worktree') {
      throw new ChatOpError('BAD_REQUEST', '当前任务已在隔离 Worktree 中运行，禁止降级或重复晋升')
    }
    if (currentMode !== 'inplace') {
      throw new ChatOpError('BAD_REQUEST', `当前工作区模式（${currentMode}）不支持晋升为 ${input.targetMode}`)
    }

    const projectPath = meta.projectPath ?? meta.cwd
    const isReadonly = meta.workspace?.readonly === true
    let vcsKind: ProjectVcsKind = meta.workspace?.vcsKind ?? 'non-git'
    let inspectedDefaultBranch: string | undefined

    if (ctx.git?.inspectDirectory !== undefined) {
      const inspected = await ctx.git.inspectDirectory(projectPath)
      vcsKind = inspected.vcsKind
      inspectedDefaultBranch = inspected.defaultBranch
    }

    if (input.targetMode === 'worktree') {
      if (vcsKind !== 'git-remote' && vcsKind !== 'git-local') {
        throw new ChatOpError('BAD_REQUEST', '仅 Git 仓库支持晋升为隔离 Worktree')
      }
      if (ctx.git === undefined) {
        throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用')
      }
    } else {
      if (!isReadonly) {
        throw new ChatOpError('BAD_REQUEST', '仅只读原地任务支持晋升为副本隔离工作区')
      }
      if (vcsKind !== 'non-git') {
        throw new ChatOpError('BAD_REQUEST', 'Git 仓库请晋升为隔离 Worktree，而非副本隔离模式')
      }
      const eligibility = await evaluateCopyEligibility(projectPath)
      if (!eligibility.eligible) {
        throw new ChatOpError('BAD_REQUEST', eligibility.reason ?? '当前目录不满足副本隔离条件')
      }
    }

    // Step 1: 校验当前 agent-host 处于空闲态
    const runtime = ctx.runtimeFor(input.chatId)
    if (runtime.connected) {
      const stateRes = (await ctx.requestHost(runtime, 'state', {})) as {
        summary?: ChatSummary
        runningTools?: number
      }
      const summary = stateRes?.summary
      if (
        summary === undefined ||
        summary.turnState === 'running' ||
        summary.pendingApprovals > 0 ||
        (stateRes.runningTools ?? 0) > 0
      ) {
        throw new ChatOpError('CHAT_BUSY', '任务正在执行或存在待审批请求，请待空闲后再晋升工作区')
      }
    }

    // Step 1b: 脏工作区门禁（inplace writable → worktree 默认阻断返回结构化响应，严禁静默 git stash）
    let dirtyInfo: GitDirtyInspection = { dirty: false, dirtyFiles: 0, samplePaths: [] }
    if (input.targetMode === 'worktree' && (!isReadonly || input.carryUncommitted === 'patch')) {
      dirtyInfo = await inspectDirtyState(ctx.git!, projectPath)
      if (!isReadonly && dirtyInfo.dirty && input.carryUncommitted === undefined) {
        return {
          promoted: false,
          chatId: input.chatId,
          blocked: {
            reason: 'dirty_workspace',
            dirtyFiles: dirtyInfo.dirtyFiles,
            ...(dirtyInfo.samplePaths.length > 0 ? { samplePaths: dirtyInfo.samplePaths } : {}),
            message:
              '主目录存在未提交改动，请选择基于干净 HEAD 新建 Worktree，或以 patch 携带未提交改动迁移到新 Worktree',
          },
        }
      }
    }

    // Step 2: 创建隔离 Worktree / Copy 工作区 + 初始化脚本 + 可选 patch 迁移
    const projectDefaults =
      ctx.getProjectTaskDefaults !== undefined
        ? await ctx.getProjectTaskDefaults(projectPath).catch(() => null)
        : null
    const setupCommand = projectDefaults?.setupCommand?.trim() ?? ''
    const worktreesDir = ctx.worktreesDir ?? join(ctx.root, 'worktrees')

    let createdWorktree: { path: string; branch: string; baseBranch: string } | null = null
    let createdCopyPath: string | null = null
    let carriedUncommitted = false

    const rollbackCreatedWorkspace = async (): Promise<void> => {
      if (createdWorktree !== null && ctx.git !== undefined) {
        await ctx.git
          .worktreeRemove({ root: projectPath, path: createdWorktree.path, force: true })
          .catch(() => undefined)
        await ctx.git
          .branchDelete({ root: projectPath, branch: createdWorktree.branch, force: true })
          .catch(() => undefined)
      }
      if (createdCopyPath !== null) {
        await rm(createdCopyPath, { recursive: true, force: true }).catch(() => undefined)
      }
    }

    let nextCwd: string
    let nextWorkspace: ChatTaskWorkspace

    try {
      if (input.targetMode === 'worktree') {
        const baseRef = input.baseRef ?? inspectedDefaultBranch ?? 'HEAD'
        const fetchRemote = vcsKind === 'git-local' ? false : (input.fetchRemote ?? true)
        const copyPatterns = input.copyPatterns ?? projectDefaults?.copyPatterns
        const wt = await ctx.git!.worktreeCreate({
          root: projectPath,
          baseRef,
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          fetchRemote,
          ...(copyPatterns !== undefined ? { copyPatterns } : {}),
        })
        createdWorktree = { path: wt.path, branch: wt.branch, baseBranch: wt.baseBranch }
        nextCwd = wt.path
        nextWorkspace = {
          mode: 'worktree',
          rootPath: wt.path,
          vcsKind,
        }

        if (setupCommand.length > 0) {
          const scriptResult = await runSetupScript({
            command: setupCommand,
            cwd: nextCwd,
            env: ctx.env,
            timeoutMs: ctx.setupScriptTimeoutMs,
            signal: new AbortController().signal,
            onChild: () => undefined,
            onTail: () => undefined,
          })
          if (!scriptResult.ok) {
            ctx.logger.warn(
              `setup script warning during workspace promote (${input.chatId}): code=${String(scriptResult.code)} timedOut=${String(scriptResult.timedOut)}`,
            )
          }
        }

        if (input.carryUncommitted === 'patch' && dirtyInfo.dirty) {
          if (ctx.git!.migrateUncommittedToWorktree === undefined) {
            throw new ChatOpError('SERVICE_UNAVAILABLE', '当前 Git 服务不支持 patch 迁移未提交改动')
          }
          const migrated = await ctx.git!.migrateUncommittedToWorktree({
            sourceRoot: projectPath,
            targetWorktreePath: wt.path,
          })
          carriedUncommitted = migrated.migratedFiles > 0
        }
      } else {
        const created = await createCopyWorkspace(worktreesDir, projectPath)
        createdCopyPath = created.copyPath
        await saveCopyBaseManifest(ctx.root, input.chatId, created.manifest)
        nextCwd = created.copyPath
        nextWorkspace = {
          mode: 'copy',
          rootPath: created.copyPath,
          vcsKind: 'non-git',
        }
        if (setupCommand.length > 0) {
          const scriptResult = await runSetupScript({
            command: setupCommand,
            cwd: nextCwd,
            env: ctx.env,
            timeoutMs: ctx.setupScriptTimeoutMs,
            signal: new AbortController().signal,
            onChild: () => undefined,
            onTail: () => undefined,
          })
          if (!scriptResult.ok) {
            ctx.logger.warn(
              `setup script warning during copy promote (${input.chatId}): code=${String(scriptResult.code)}`,
            )
          }
        }
      }
    } catch (error) {
      await rollbackCreatedWorkspace()
      if (error instanceof ChatOpError) throw error
      if (error instanceof GitError) throw new ChatOpError(error.code, error.message)
      throw new ChatOpError('INTERNAL', `工作区晋升失败：${(error as Error).message}`)
    }

    // Step 3: 优雅停止旧 agent-host（复用 restartIdleHost 范式）
    const hostWasAlive =
      runtime.connected || (await ctx.launcher.isAlive(input.chatId).catch(() => false))
    if (hostWasAlive) {
      runtime.stopping = true
      await ctx.launcher.stop(input.chatId).catch(() => undefined)
      runtime.socket?.destroy()
      runtime.socket = null
      runtime.connected = false
      runtime.runtime = null
      runtime.hostVersion = undefined
      const lockCleared = await waitForHostLockCleared(ctx.root, input.chatId)
      if (!lockCleared) {
        runtime.stopping = false
        await rollbackCreatedWorkspace()
        throw new ChatOpError('CHAT_BUSY', '旧对话宿主进程尚未释放锁，请稍后重试')
      }
      await markHostInstancesEnded(ctx.root, meta, ctx.now, { exitReason: 'workspace_promote' })
      runtime.stopping = false
    } else {
      runtime.runtime = null
    }

    // Step 4: 计算四层交付策略并构建交接上下文包（Handoff Context）
    const previousIntent: TaskIntent = meta.taskIntent ?? 'execute'
    const nextRecyclePolicy =
      meta.recyclePolicy === undefined ||
      meta.recyclePolicy === deriveDefaultRecyclePolicy(previousIntent)
        ? deriveDefaultRecyclePolicy('execute')
        : meta.recyclePolicy
    const effectiveDeliveryOverride = input.deliveryOverride ?? meta.deliveryOverride
    const deliveryMode = deriveTaskDeliveryMode({
      taskIntent: 'execute',
      workspaceMode: nextWorkspace.mode,
      vcsKind: nextWorkspace.vcsKind,
    })

    let effectiveDeliveryMode: 'autopilot' | 'prompt' | 'manual' | 'none' = 'none'
    if (deliveryMode === 'pr') {
      const nodeDefaults =
        ctx.getNodeDeliveryDefaults !== undefined
          ? await ctx.getNodeDeliveryDefaults().catch(() => undefined)
          : undefined
      effectiveDeliveryMode = resolveEffectiveDeliveryPolicy(
        projectDefaults?.deliveryDefaults,
        effectiveDeliveryOverride,
        nodeDefaults,
      ).mode
    }

    const loadedBefore = await loadChatState(ctx.root, meta)
    let lastAssistantText: string | undefined
    for (let idx = loadedBefore.state.messages.length - 1; idx >= 0; idx -= 1) {
      const msg = loadedBefore.state.messages[idx]
      if (msg?.role === 'assistant' && msg.text.trim().length > 0) {
        lastAssistantText = msg.text
        break
      }
    }

    const handoffText = await buildHandoffPrompt({
      root: ctx.root,
      meta,
      previousIntent,
      nextCwd,
      targetMode: input.targetMode,
      ...(createdWorktree !== null
        ? { branch: createdWorktree.branch, baseBranch: createdWorktree.baseBranch }
        : {}),
      deliveryMode,
      effectiveDeliveryMode,
      carriedUncommitted,
      ...(input.handoffNotes !== undefined ? { handoffNotes: input.handoffNotes } : {}),
      ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
      ...(input.message !== undefined ? { userMessage: input.message } : {}),
    })

    // Step 5: 在 meta 互斥锁内原子释放 inplace 租约、更新 ChatMeta（清空 resumeId）并写入里程碑事件
    const promotedAt = ctx.now().toISOString()
    const nextSeq = loadedBefore.state.lastSeq + 1
    const promotedEvent: ChatWorkspacePromotedEvent = {
      type: 'workspace_promoted',
      fromMode: 'inplace',
      toMode: nextWorkspace.mode,
      previousIntent,
      taskIntent: 'execute',
      cwd: nextCwd,
      ...(createdWorktree !== null
        ? { branch: createdWorktree.branch, baseBranch: createdWorktree.baseBranch }
        : {}),
      deliveryMode,
      effectiveDeliveryMode,
      ...(carriedUncommitted ? { carriedUncommitted: true } : {}),
      promotedAt,
    }

    await withChatMetaLock(ctx.root, input.chatId, async () => {
      const leaseReleased = await releaseInplaceLease(ctx.root, projectPath, input.chatId).catch(
        () => false,
      )
      try {
        const updated = await patchChatMeta(
          ctx.root,
          input.chatId,
          {
            cwd: nextCwd,
            ...(createdWorktree !== null
              ? {
                  worktree: {
                    path: createdWorktree.path,
                    branch: createdWorktree.branch,
                    baseBranch: createdWorktree.baseBranch,
                    managed: true,
                  },
                }
              : {}),
            workspace: nextWorkspace,
            taskIntent: 'execute',
            recyclePolicy: nextRecyclePolicy,
            ...(input.deliveryOverride !== undefined
              ? { deliveryOverride: input.deliveryOverride }
              : {}),
            ...(isTaintedTaskSource(meta) ? { triggerOrigin: 'external' } : {}),
            ...(markFindingAdopted(meta.findingMeta, promotedAt) !== undefined
              ? { findingMeta: markFindingAdopted(meta.findingMeta, promotedAt)! }
              : {}),
            updatedAt: promotedAt,
          },
          { unset: ['resumeId'] },
        )
        if (updated === null) {
          throw new Error('chat meta missing during promote commit')
        }
      } catch (error) {
        await rollbackCreatedWorkspace()
        if (leaseReleased) {
          await acquireInplaceLease(ctx.root, projectPath, input.chatId, {
            ...(isReadonly ? { readonly: true } : {}),
            ...(meta.workspace?.sharedInplace === true ? { allowShared: true } : {}),
          }).catch(() => undefined)
        }
        throw new ChatOpError(
          'INTERNAL',
          `更新任务元数据失败并已回滚工作区：${(error as Error).message}`,
        )
      }
      await appendChatEvent(ctx.root, input.chatId, nextSeq, promotedEvent)
    })

    // Step 6: 广播 workspace_promoted 里程碑事件，并在新 cwd 重启 agent-host
    ctx.emit(input.chatId, nextSeq, promotedEvent)

    runtime.runtime = null
    await ctx.ensureHost(input.chatId)

    // Step 7: 无缝衔接 TaskBridge / DeliveryAutopilot / TaskMonitor / TaskAutoRecycler
    ctx.listSummaryCache.delete(input.chatId)
    ctx.onTaskRecyclePolicyChanged?.(input.chatId, nextRecyclePolicy)
    ctx.onTaskWorkspacePromoted?.(input.chatId)
    ctx.notifyChatsChanged()

    // Step 8: 下发交接上下文，在新隔离工作区立即开始执行
    await ctx.requestHost(ctx.runtimeFor(input.chatId), 'send', {
      chatId: input.chatId,
      clientMessageId: `promote-${randomUUID().slice(0, 12)}`,
      input: { kind: 'prompt', text: handoffText },
      clientProto: 3,
    })

    return {
      promoted: true,
      chatId: input.chatId,
      ...(createdWorktree !== null ? { worktree: createdWorktree } : {}),
      workspace: nextWorkspace,
      taskIntent: 'execute',
      deliveryMode,
      effectiveDeliveryMode,
      ...(carriedUncommitted ? { carriedUncommitted: true } : {}),
    }
  } finally {
    inFlightPromotions.delete(input.chatId)
  }
}
