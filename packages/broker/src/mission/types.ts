import type {
  MissionLedger,
  MissionProgress,
  TaskDeliveryOverride,
  TaskRecyclePolicy,
  TaskRemoteStatus,
} from '@starhive/protocol'

import type { Logger } from '../log.js'

export type MissionTaskEventKind =
  | 'pr_open'
  | 'pr_merged'
  | 'pr_closed'
  | 'completed'
  | 'delivery_paused'
  | 'draft_downgraded'
  | 'ci_failed'
  | 'error'
  | 'archived'

export interface MissionTaskSignal {
  chatId: string
  deviceId?: string
  event: MissionTaskEventKind
  reason?: string
  remoteStatus?: TaskRemoteStatus
  at?: string
}

export interface CreateMissionStageTaskInput {
  missionChatId: string
  stageId: string
  projectPath: string
  title: string
  prompt: string
  /** 确定性强制同步远端最新基线，避免上游刚合入而下游使用陈旧本地 ref。 */
  fetchRemote: true
  deliveryOverride?: TaskDeliveryOverride
  baseRef?: string
  branch?: string
  engine?: string
  model?: string
  workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy'
  deviceId?: string
  ownerBotId?: string
}

export interface CreateMissionStageTaskResult {
  chatId: string
  branch?: string
  deviceId?: string
}

export interface MissionRunnerNotification {
  kind: 'mission_paused' | 'mission_completed' | 'mission_cancelled' | 'stage_dispatched'
  missionChatId: string
  ownerBotId?: string
  ownerPlanChatId?: string
  stageId?: string
  stageChatId?: string
  reason?: string
  summary: string
  progress: MissionProgress
  ledger?: MissionLedger
  at: string
}

export interface MissionRunnerDeps {
  brokerRoot: string
  createStageTask: (input: CreateMissionStageTaskInput) => Promise<CreateMissionStageTaskResult>
  getTaskDetail: (chatId: string, deviceId?: string) => Promise<Record<string, unknown> | null>
  /** 主动刷新远端 PR/CI 状态（用于 resume / 重启对账，即使子任务已归档也可探测远端最新合并态）。 */
  refreshTaskRemoteStatus?: (chatId: string, deviceId?: string) => Promise<TaskRemoteStatus | null>
  stopTask?: (chatId: string, deviceId?: string) => Promise<void>
  notifyMissionEvent?: (event: MissionRunnerNotification) => void
  onMissionUpdated?: (missionChatId: string, ledger: MissionLedger) => void
  /** 可选：Mission 终态释放 Owner Plan Task 的 manual 回收锁后通知外部刷新。 */
  onOwnerPlanRecycleReleased?: (planChatId: string, policy: TaskRecyclePolicy) => void
  /** 可选：已完成 Mission 0-Token 自动安全回收器（随 Runner 启动反熵扫描、更新挂起与停机清理）。 */
  autoRecycler?: {
    scanPendingOnStart: () => Promise<number>
    onMissionUpdated: (chatId: string, ledger: MissionLedger) => void
    onTaskArchived: (chatId: string) => Promise<void>
    stop: () => void
  }
  /** 可选：无 PR 阶段产出提取落盘后，将阶段子任务调度为 `on_stage_done` 自动安全回收（严禁 force=true）。 */
  scheduleStageTaskRecycle?: (input: {
    chatId: string
    deviceId?: string
    ownerBotId?: string
  }) => void | Promise<void>
  now?: () => Date
  logger?: Logger
}
