import type {
  BrokerEvtBody,
  MissionLedger,
  MissionProgress,
  MissionStageKind,
  MissionStageWorkspaceTarget,
  TaskApplyCopyResponse,
  TaskDeliveryOverride,
  TaskRecyclePolicy,
  TaskRemoteStatus,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import type { MissionProjectInspection } from './nonGitHandoff.js'

export type MissionTaskEventKind =
  | 'pr_open'
  | 'pr_merged'
  | 'pr_closed'
  | 'completed'
  | 'copy_applied'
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
  /** 任务回合已终止（如 interrupted / host_restart）且不会再产生后续输出时置 true，触发立即失败/暂停。 */
  terminal?: boolean
  /** 对账/看门狗/防抖复检触发的 completed 信号，跳过 20s 首次防抖窗口直接进入终判。 */
  skipDebounce?: boolean
  remoteStatus?: TaskRemoteStatus
  at?: string
}

export interface CreateMissionStageTaskInput {
  missionChatId: string
  stageId: string
  stageKind?: MissionStageKind
  workspaceTarget?: MissionStageWorkspaceTarget
  projectPath: string
  title: string
  prompt: string
  /** Git 项目确定性同步远端最新基线；非 Git 项目或跨工作区阶段为 false。 */
  fetchRemote: boolean
  /** 仅 verify 只读 detached worktree 置 true：git fetch 失败直接抛错，严禁静默降级为陈旧本地 ref。 */
  strictFetch?: boolean
  deliveryOverride?: TaskDeliveryOverride
  autoApplyCopy?: boolean
  baseRef?: string
  branch?: string
  engine?: string
  model?: string
  workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy'
  allowSharedInplace?: boolean
  deviceId?: string
  ownerBotId?: string
}

export interface MissionBotUiReconcileResult {
  uiValid: boolean
  uiInvalidReason?: string
  pagesBroadcast: boolean
  dataBroadcast: boolean
}

export interface CreateMissionStageTaskResult {
  chatId: string
  branch?: string
  deviceId?: string
}

export interface MissionRunnerNotification {
  kind: 'mission_paused' | 'mission_completed' | 'mission_cancelled' | 'stage_dispatched' | 'stage_stalled'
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

export interface MissionWakeupScheduleInput {
  missionChatId: string
  stageId: string
  kind: 'timer' | 'task_event'
  fireAt?: string
  targetChatId?: string
  reason?: string
  idempotencyKey?: string
}

export interface MissionRunnerDeps {
  brokerRoot: string
  /** 当前 Broker 所属设备 ID（用于跨设备阶段边界校验，防止误查本机路径）。 */
  selfDeviceId?: string
  createStageTask: (input: CreateMissionStageTaskInput) => Promise<CreateMissionStageTaskResult>
  getTaskDetail: (chatId: string, deviceId?: string) => Promise<Record<string, unknown> | null>
  /** 主动刷新远端 PR/CI 状态（用于 resume / 重启对账，即使子任务已归档也可探测远端最新合并态）。 */
  refreshTaskRemoteStatus?: (chatId: string, deviceId?: string) => Promise<TaskRemoteStatus | null>
  stopTask?: (chatId: string, deviceId?: string) => Promise<void>
  /** 可选：向运行中的阶段子任务追加轻量纠偏指令（用于 __verify__ 1 轮 JSON 格式纠偏）。 */
  sendToStageTask?: (input: {
    chatId: string
    deviceId?: string
    text: string
    clientMessageId: string
  }) => Promise<void>
  /** 可选：0-Token 持久化唤醒调度（复用 TaskTriggerEngine timer / task_event）；返回 false 或抛错时自动降级内存兜底定时器。 */
  scheduleMissionWakeup?: (input: MissionWakeupScheduleInput) => boolean | void | Promise<boolean | void>
  /** 可选：清理指定 Mission 或阶段的挂起唤醒触发器。 */
  cancelMissionWakeups?: (missionChatId: string, stageId?: string) => void | Promise<void>
  notifyMissionEvent?: (event: MissionRunnerNotification) => void
  onMissionUpdated?: (missionChatId: string, ledger: MissionLedger) => void
  /** 可选：Mission 终态释放 Owner Plan Task 的 manual 回收锁后通知外部刷新。 */
  onOwnerPlanRecycleReleased?: (planChatId: string, policy: TaskRecyclePolicy) => void
  /** 可选：已完成 Mission 0-Token 自动安全回收器（随 Runner 启动反熵扫描、更新挂起与停机清理）。 */
  autoRecycler?: {
    scanPendingOnStart: () => Promise<number>
    onMissionUpdated: (chatId: string, ledger: MissionLedger) => void
    onTaskArchived: (chatId: string) => Promise<void>
    onChatEvent?: (body: BrokerEvtBody<'chat.event'>) => void
    onUserMessage?: (chatId: string) => boolean
    stop: () => void
  }
  /** 可选：探测项目 VCS 类型、默认任务模式、autoApplyCopy 与副本资格（用于非 Git 自适应派发与校验）。 */
  inspectProject?: (projectPath: string) => Promise<MissionProjectInspection | null>
  /** 可选：受控回写 `copy` 阶段副本至主目录（决策 5A 串行交接）。 */
  applyCopyStage?: (
    chatId: string,
    options?: { autoApply?: boolean; deviceId?: string },
  ) => Promise<TaskApplyCopyResponse>
  /** 可选：bot_ui 阶段完成时触发 ui/pages.json 校验与 ui_pages_changed 广播（Fail-Closed）。 */
  reconcileBotUiWorkspace?: (input: {
    botId: string
    stageId: string
    chatId: string
  }) => Promise<MissionBotUiReconcileResult>
  /** 可选：派发 __verify__ 前校验远端 `origin/<baseRef>` 已同步全部上游合并提交。 */
  verifyRemoteBaseAlignment?: (input: {
    projectPath: string
    baseRef: string
    requiredShas: readonly string[]
  }) => Promise<{
    aligned: boolean
    missingShas?: string[]
    errorShas?: string[]
    transientError?: string
    resolvedHeadSha?: string
    resolvedRef?: string
  }>
  /** 可选：自定义 idle 无 PR 防抖时长（默认 20s，单测可注入更短值）。 */
  idleNoPrDebounceMs?: number
  /** 可选：自定义 idle 无 PR 限流/瞬态错复检延迟（默认 30s）。 */
  idleNoPrRetryDelayMs?: number
  /** 可选：自定义 0-Token idle-no-PR 看门狗轮询间隔（默认 60s）。 */
  idleNoPrWatchdogIntervalMs?: number
  /** 可选：自定义 0-Token idle-no-PR 看门狗宽限期（默认 60s）。 */
  idleNoPrWatchdogGraceMs?: number
  /** 可选：无 PR 阶段产出提取落盘后，将阶段子任务调度为 `on_stage_done` 自动安全回收（严禁 force=true）。 */
  scheduleStageTaskRecycle?: (input: {
    chatId: string
    deviceId?: string
    ownerBotId?: string
  }) => void | Promise<void>
  now?: () => Date
  logger?: Logger
}
