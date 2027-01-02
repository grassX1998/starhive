import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import {
  flowStagingDraftSchema,
  sourceTrustSchema,
  taskBlueprintRefSchema,
  taskFindingMetaSchema,
  type ChatArchiveReason,
  type ChatEngine,
  type ChatKind,
  type ChatMode,
  type ChatSnapshotEventV3,
  type ChatStreamEvent,
  type ChatTaskWorkspace,
  type ChatWorktree,
  type FlowStagingDraft,
  type LinkedSubtaskRef,
  type ParentTaskLink,
  type RetiredEngineName,
  type SourceTrust,
  type TaskBlueprintRef,
  type TaskDeliveryOverride,
  type TaskFindingMeta,
  type TaskIntent,
  type TaskKind,
  type TaskOrchestratorRef,
  type TaskRecyclePolicy,
  type TaskTriggerOrigin,
} from '@starhive/protocol'

import { KeyedLock } from '../shared/keyed-lock.js'
import { chatStateDir } from '../socket-path.js'

/** chat.v3 快照（写入 snapshot.json 并回放）。v2 快照是它的子集。 */
export type ChatSnapshotEvent = ChatSnapshotEventV3

/** 日志超过该大小后，在已完成轮次边界压缩（生成 snapshot，清空已覆盖事件）。 */
export const CHAT_LOG_COMPACT_BYTES = 32 * 1024 * 1024

/** snapshot.messages 的编码后字节预算；超出时从最旧消息开始丢弃。 */
export const CHAT_SNAPSHOT_MESSAGE_BUDGET_BYTES = 256 * 1024

export const CHAT_SNAPSHOT_MAX_MESSAGES = 200

export type ChatApprovalRequestEvent = Extract<ChatStreamEvent, { type: 'approval_req' }>
export type ChatApprovalResponseEvent = Extract<ChatStreamEvent, { type: 'approval_res' }>
export type ChatQuestionRequestEvent = Extract<ChatStreamEvent, { type: 'question_req' }>
export type ChatWorkspacePromotionRequestLogEvent = Extract<ChatStreamEvent, { type: 'workspace_promotion_req' }>

/** 子任务完成/合入时的控制面 Bot 唤醒策略。 */
export type TaskNotifyPolicy = 'terminal' | 'every_turn' | 'silent'

export type ChatHostPlannedExitReason =
  | 'version_recycle'
  | 'proxy_recycle'
  | 'graceful_close'
  | 'workspace_promote'
  | 'manual_restart'

export interface ChatHostInstanceRecord {
  instance: string
  startedAt: string
  endedAt?: string
  /** 退出原因（如 version_recycle / proxy_recycle / graceful_close / hot_update / broker_updating），用于区分计划内重启与异常重启。 */
  exitReason?: string
}

/** 用户在 Bot user Turn 明确拍板后签发给目标 Plan Task 的一次性 Mission 启动授权令牌。 */
export interface PendingMissionStartAuth {
  issuedAt: string
  expiresAt: string
  issuedByBotId?: string
}

/**
 * `<root>/state/chats/<chatId>/meta.json`。
 *
 * - `baseSeq`：压缩点；≤ baseSeq 的事件已被 snapshot.json 覆盖并从 jsonl 删除。
 * - `hostInstances`：历次 host 实例（requestId 前缀来源与审计）。
 * - `pendingNativeConfirms`：已写 approval_res 决定、但原生 answer 尚未返回的 requestId；
 *   恢复时据此写 expired + note「结果未知」。
 */
export interface ChatMeta {
  chatId: string
  engine: ChatEngine
  /** 3 天滚动升级窗口：磁盘历史对话为已下线引擎（opencode/omo）时记录原始引擎名，仅允许只读查看。 */
  retiredEngine?: RetiredEngineName
  cwd: string
  mode: ChatMode
  title?: string
  createdAt: string
  updatedAt: string
  closedAt?: string
  /** chat.v3：归档标记（必须已关闭才能归档）。 */
  archived?: boolean
  /** tasks.v1：区分普通主目录会话与隔离 Worktree Task；缺省视为 session。 */
  kind?: ChatKind
  /** 长程编排任务类型（execution | orchestrator）；缺省视为 execution。 */
  taskKind?: TaskKind
  /** tasks.v1：所属主项目根目录绝对路径。 */
  projectPath?: string
  /** tasks.v1：隔离 worktree 元数据。 */
  worktree?: ChatWorktree
  /** tasks.v2：统一 Task 工作区载体（worktree / inplace / copy）。 */
  workspace?: ChatTaskWorkspace
  /** tasks.v1：Task 归档原因。 */
  archiveReason?: ChatArchiveReason
  /** subtasks.v1：若为跨项目只读托管 Subtask，记录来源父任务与防环祖先链。 */
  parentTask?: ParentTaskLink
  /** subtasks.v1：当前父 Task 派发的跨项目 Subtask 出边列表（去中心化存储）。 */
  subtasks?: LinkedSubtaskRef[]
  /** hostAgent.remote.v1：跨设备总控归属元信息（Owner Binding，基于 mTLS peerDeviceId 写入）。 */
  orchestrator?: TaskOrchestratorRef
  /** hostAgent.remote.v1：远端创建幂等键（防重入创建重复 Worktree）。 */
  remoteIdempotencyKey?: string
  resumeId?: string
  configRev: number
  engineVersion?: string
  authMode?: 'provider' | 'subscription'
  providerId?: string
  /** 订阅模式绑定的账号 ID（用于会话粘性与 agy 租约重建后保持同账号）。 */
  accountId?: string
  /** 是否手动锁定账号（为 true 时禁止自动故障转移切号）。 */
  accountPinned?: boolean
  baseSeq: number
  hostInstances: ChatHostInstanceRecord[]
  pendingNativeConfirms: string[]
  /** chat.v3（V10）：OpenCode fork 家族的根 chatId；数据共享在 `<chatDir(familyRoot)>/opencode/`。 */
  familyRoot?: string
  /** chat.v3（V9）：子会话首次启动时的 fork 参数；启动成功后清除。 */
  forkFrom?: { resumeId: string; prevUuid?: string; messageId?: string }
  /** chat.v3（V9）：破坏性操作 opId 幂等记录。 */
  opRecords?: Record<string, unknown>
  /** 本会话关联的引擎原生计划文件路径。 */
  planFiles?: string[]
  /** 标记该会话由 Cron Scout 调度创建（不挂载 starhive-tasks MCP）。 */
  cronScout?: boolean
  /** Cron 任务产出模式（仅 proposal / report_only 巡检任务可参与 0-Token 自动安全回收）。 */
  cronActionMode?: 'plan' | 'report_only' | 'task'
  /** 单任务级 PR 交付策略覆写（优先于项目级 ProjectDeliveryDefaults）。 */
  deliveryOverride?: TaskDeliveryOverride
  /** 控制面 Bot 唤醒汇报策略：terminal（默认）| every_turn（每轮完成唤醒）| silent（静默）。 */
  notifyOn?: TaskNotifyPolicy
  /** 任务触发来源（缺省 local；仅 external 来源在 PR 创建时触发高危路径审批/Draft 降级）。 */
  triggerOrigin?: TaskTriggerOrigin
  /** 任务意图阶段（execute | plan | explore | ops，缺省 execute；与交付策略正交解耦）。 */
  taskIntent?: TaskIntent
  /** 任务自回收策略（on_merged | on_idle_grace | on_stage_done | manual；缺省按 taskIntent 推导）。 */
  recyclePolicy?: TaskRecyclePolicy
  /** 若当前 Plan Task 托管了长程 Mission，记录绑定的 Mission chatId。 */
  managedMissionId?: string
  /** 一次性 10 分钟 TTL 授权令牌：允许 Plan Task 调 propose_mission 时原子创建并直接启动 Mission。 */
  pendingMissionStartAuth?: PendingMissionStartAuth
  /** 若当前 Task 为 Mission Runner 派发的阶段子任务，记录所属 Mission chatId（物理禁止嵌套造 Mission）。 */
  missionId?: string
  /** 巡检/遥测 Finding 治理元数据（指纹去重、频次、证据与采纳时间）。 */
  findingMeta?: TaskFindingMeta
  /** 二次派发补修/后续任务关联的蓝图防忘引用（复用已有 Plan / Mission 存储）。 */
  blueprintRef?: TaskBlueprintRef
  /** 来源信任级别（trusted / untrusted）。 */
  sourceTrust?: SourceTrust
  /** 外部污点来源列表（非空时强制只读 Plan 隔离）。 */
  taintSources?: string[]
  /** 外部公开写回草稿列表（需人工经 task.executeStagingDrafts 确认外发）。 */
  stagingDrafts?: FlowStagingDraft[]
  /** 后台 event Turn L0 自动派发/追加事件链深度（上限 1 层，防无限乒乓）。 */
  autoEventChainDepth?: number
}

export interface LoggedChatEvent {
  seq: number
  event: ChatStreamEvent
}

/**
 * 未来格式事件在回放/转发时投影成同 seq 的 gap：Web 端会按 seq 连续应用，
 * 既不会断流重订阅，也不会把未知事件误当成已知内容。
 */
export function unsupportedEventGap(seq: number): ChatStreamEvent {
  return { type: 'gap', fromSeq: seq, toSeq: seq, reason: 'unsupported_event' }
}

export interface ChatPathSet {
  dir: string
  metaPath: string
  eventsPath: string
  snapshotPath: string
  anchorsPath: string
  blobsDir: string
  blobsIndexPath: string
  planDir: string
  remoteStatusPath: string
  reviewsPath: string
  missionPath: string
}

export function chatPaths(root: string, chatId: string): ChatPathSet {
  const dir = chatStateDir(root, chatId)
  const blobsDir = join(dir, 'blobs')
  return {
    dir,
    metaPath: join(dir, 'meta.json'),
    eventsPath: join(dir, 'events.jsonl'),
    snapshotPath: join(dir, 'snapshot.json'),
    anchorsPath: join(dir, 'anchors.jsonl'),
    blobsDir,
    blobsIndexPath: join(blobsDir, 'index.jsonl'),
    planDir: join(dir, 'plan'),
    remoteStatusPath: join(dir, 'remote-status.json'),
    reviewsPath: join(dir, 'reviews.json'),
    missionPath: join(dir, 'mission.json'),
  }
}

export async function ensureChatDir(root: string, chatId: string): Promise<ChatPathSet> {
  const paths = chatPaths(root, chatId)
  await mkdir(paths.dir, { recursive: true, mode: 0o700 })
  return paths
}

/** 进程内按目标路径串行化原子写，避免同路径并发 rename 在 Windows 上触发 EPERM/EBUSY/EACCES。 */
const atomicWriteLock = new KeyedLock()

const WIN_TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const WIN_RENAME_RETRY_DELAYS_MS = [15, 30, 60, 120, 200, 300] as const

export interface WriteJsonAtomicOptions {
  /** 仅用于测试覆盖平台判定（默认 `process.platform`）。 */
  readonly platform?: NodeJS.Platform
  /** 仅用于测试注入自定义 rename 实现。 */
  readonly renameImpl?: typeof rename
  /** 仅用于测试覆盖退避等待序列（毫秒）。 */
  readonly retryDelaysMs?: readonly number[]
}

export function isWinTransientFsError(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return typeof code === 'string' && WIN_TRANSIENT_FS_CODES.has(code)
}

/**
 * Windows 上目标文件被并发读取或安全软件短暂占用时，`rename` 可能瞬时抛出 EPERM/EBUSY/EACCES。
 * 仅在 win32 且命中瞬态错误码时按短退避重试；POSIX 平台保持零额外开销，直接抛出原始异常。
 */
export async function renameWithWinRetry(
  from: string,
  to: string,
  options: WriteJsonAtomicOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const renameImpl = options.renameImpl ?? rename
  const delays = options.retryDelaysMs ?? WIN_RENAME_RETRY_DELAYS_MS
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(from, to)
      return
    } catch (error) {
      const delayMs = delays[attempt]
      if (!isWinTransientFsError(error, platform) || delayMs === undefined) {
        throw error
      }
      await new Promise(resolveTimer => setTimeout(resolveTimer, delayMs))
    }
  }
}

/**
 * Windows 上目标文件被并发读取或安全软件短暂占用时，`unlink` 可能瞬时抛出 EPERM/EBUSY/EACCES。
 * 忽略 ENOENT；仅在 win32 且命中瞬态错误码时短退避重试。
 */
export async function unlinkWithWinRetry(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await unlink(filePath)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      const delayMs = WIN_RENAME_RETRY_DELAYS_MS[attempt]
      if (!isWinTransientFsError(error, platform) || delayMs === undefined) throw error
      await new Promise(resolveTimer => setTimeout(resolveTimer, delayMs))
    }
  }
}

function atomicWriteLockKey(filePath: string, platform: NodeJS.Platform): string {
  const normalized = resolve(filePath)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

export async function writeJsonAtomic(
  path: string,
  value: unknown,
  options: WriteJsonAtomicOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const key = atomicWriteLockKey(path, platform)
  await atomicWriteLock.run(key, async () => {
    // 临时名必须逐次唯一：跨进程并发写同一路径时，固定名会让后一个 rename 撞 ENOENT。
    const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
    try {
      await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 })
      await renameWithWinRetry(temp, path, options)
    } catch (error) {
      await unlink(temp).catch(() => undefined)
      throw error
    }
  })
}

export async function readRawObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    return raw as Record<string, unknown>
  } catch {
    return null
  }
}

/** 解析并挂载持久化在 meta.json 中的 Task 治理/信任/StagingDraft 字段。 */
export function parseTaskGovernanceMetaFields(
  record: Record<string, unknown>,
): Pick<
  ChatMeta,
  | 'findingMeta'
  | 'blueprintRef'
  | 'sourceTrust'
  | 'taintSources'
  | 'stagingDrafts'
  | 'pendingMissionStartAuth'
> {
  const out: Pick<
    ChatMeta,
    | 'findingMeta'
    | 'blueprintRef'
    | 'sourceTrust'
    | 'taintSources'
    | 'stagingDrafts'
    | 'pendingMissionStartAuth'
  > = {}
  if (record.findingMeta !== undefined) {
    const parsed = taskFindingMetaSchema.safeParse(record.findingMeta)
    if (parsed.success) out.findingMeta = parsed.data
  }
  if (record.blueprintRef !== undefined) {
    const parsed = taskBlueprintRefSchema.safeParse(record.blueprintRef)
    if (parsed.success) out.blueprintRef = parsed.data
  }
  if (record.sourceTrust !== undefined) {
    const parsed = sourceTrustSchema.safeParse(record.sourceTrust)
    if (parsed.success) out.sourceTrust = parsed.data
  }
  if (Array.isArray(record.taintSources)) {
    const cleaned = record.taintSources
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .slice(0, 50)
    if (cleaned.length > 0) out.taintSources = cleaned
  }
  if (Array.isArray(record.stagingDrafts)) {
    const drafts: FlowStagingDraft[] = []
    for (const item of record.stagingDrafts) {
      const parsed = flowStagingDraftSchema.safeParse(item)
      if (parsed.success) drafts.push(parsed.data)
      if (drafts.length >= 20) break
    }
    if (drafts.length > 0) out.stagingDrafts = drafts
  }
  if (
    typeof record.pendingMissionStartAuth === 'object' &&
    record.pendingMissionStartAuth !== null &&
    !Array.isArray(record.pendingMissionStartAuth)
  ) {
    const auth = record.pendingMissionStartAuth as Record<string, unknown>
    if (
      typeof auth.issuedAt === 'string' &&
      auth.issuedAt.length > 0 &&
      Number.isFinite(Date.parse(auth.issuedAt)) &&
      typeof auth.expiresAt === 'string' &&
      auth.expiresAt.length > 0 &&
      Number.isFinite(Date.parse(auth.expiresAt))
    ) {
      out.pendingMissionStartAuth = {
        issuedAt: auth.issuedAt,
        expiresAt: auth.expiresAt,
        ...(typeof auth.issuedByBotId === 'string' && auth.issuedByBotId.trim().length > 0
          ? { issuedByBotId: auth.issuedByBotId.trim() }
          : {}),
      }
    }
  }
  return out
}
