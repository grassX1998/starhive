import {
  defaultChatModeFor,
  isChatModeFor,
  type BrokerEvtBody,
  type ChatEngine,
  type ChatMode,
  type ChatTaskWorkspace,
  type TaskCreateBody,
  type TaskCreateResponse,
} from '@starhive/protocol'

import { ChatOpError } from '../errors.js'
import {
  createInitialMissionLedger,
  ensureChatDir,
  writeMissionLedger,
  type ChatMeta,
} from '../log.js'
import { writeChatMetaAndInvalidate } from './runtimeLifecycle.js'
import { makeInitialStages, updateStageList } from './taskSetupRunner.js'
import type { ChatManagerOpsContext } from './types.js'

export interface CreateOrchestratorTaskDeps {
  ctx: ChatManagerOpsContext
  emitProgress: (payload: BrokerEvtBody<'task.setupProgress'>) => void
  rememberCompleted: (opId: string, result: TaskCreateResponse) => void
}

/**
 * 创建免 Worktree 的 L2 长程编排任务（`taskKind: 'orchestrator'`）：
 * - 不创建 Git Worktree、不申请 Inplace 写租约、不复制工作区副本；
 * - 不拉起外部 Coding AgentHost 进程（由内置控制面运行时按需驱动）；
 * - 持久化 `meta.json`（`workspace.mode = 'none'`）与初始 `mission.json` 进度账本。
 */
export async function createOrchestratorTask(
  deps: CreateOrchestratorTaskDeps,
  input: TaskCreateBody,
): Promise<TaskCreateResponse> {
  const { ctx, emitProgress, rememberCompleted } = deps
  const { root, now, notifyChatsChanged } = ctx

  const mode: ChatMode = input.mode ?? defaultChatModeFor(input.engine as ChatEngine)
  if (!isChatModeFor(input.engine, mode)) {
    throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${input.engine}`)
  }

  const chatId = await ctx.allocateChatId()
  const paths = await ensureChatDir(root, chatId)
  const stamp = now().toISOString()

  const workspace: ChatTaskWorkspace = {
    mode: 'none',
    rootPath: paths.dir,
    vcsKind: 'non-git',
    readonly: true,
  }

  const goal =
    input.missionGoal?.trim() ||
    input.title?.trim() ||
    input.initialInput?.text.trim() ||
    '长程编排任务'
  const title = input.title?.trim() || goal.slice(0, 80)

  const meta: ChatMeta = {
    chatId,
    engine: input.engine as ChatEngine,
    cwd: paths.dir,
    mode,
    title,
    kind: 'task',
    taskKind: 'orchestrator',
    projectPath: input.projectPath,
    workspace,
    ...(input.orchestrator !== undefined ? { orchestrator: input.orchestrator } : {}),
    createdAt: stamp,
    updatedAt: stamp,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }

  const ledger = createInitialMissionLedger({
    goal,
    ...(input.missionScopeProjects !== undefined
      ? { scopeProjects: input.missionScopeProjects }
      : {}),
    ...(input.missionBudget !== undefined ? { budget: input.missionBudget } : {}),
    nowIso: stamp,
  })

  await writeChatMetaAndInvalidate(ctx, meta)
  await writeMissionLedger(root, chatId, ledger)

  let stages = makeInitialStages(false)
  stages = updateStageList(stages, 'fetch', 'skipped')
  stages = updateStageList(stages, 'checkout', 'skipped')
  stages = updateStageList(stages, 'files', 'skipped')
  stages = updateStageList(stages, 'agent', 'done')
  emitProgress({ opId: input.opId, chatId, phase: 'done', stages })

  notifyChatsChanged()

  const result: TaskCreateResponse = { chatId, workspace }
  rememberCompleted(input.opId, result)
  return result
}
