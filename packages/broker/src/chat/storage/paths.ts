import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type {
  ChatArchiveReason,
  ChatEngine,
  ChatKind,
  ChatMode,
  ChatSnapshotEventV3,
  ChatStreamEvent,
  ChatTaskWorkspace,
  ChatWorktree,
  LinkedSubtaskRef,
  ParentTaskLink,
  TaskDeliveryOverride,
  TaskKind,
  TaskOrchestratorRef,
} from '@starhive/protocol'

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

export interface ChatHostInstanceRecord {
  instance: string
  startedAt: string
  endedAt?: string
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
  baseSeq: number
  hostInstances: ChatHostInstanceRecord[]
  pendingNativeConfirms: string[]
  /** chat.v3（V10）：OpenCode fork 家族的根 chatId；数据共享在 `<chatDir(familyRoot)>/opencode/`。 */
  familyRoot?: string
  /** chat.v3（V9）：Claude 子会话首次启动时的 fork 参数；启动成功后清除。 */
  forkFrom?: { resumeId: string; prevUuid?: string; messageId?: string }
  /** chat.v3（V9）：破坏性操作 opId 幂等记录。 */
  opRecords?: Record<string, unknown>
  /** 本会话关联的引擎原生计划文件路径（例如 Claude Plan 模式写入的文件）。 */
  planFiles?: string[]
  /** 标记该会话由 Cron Scout 调度创建（不挂载 starhive-tasks MCP）。 */
  cronScout?: boolean
  /** Cron 任务产出模式（仅 proposal / report_only 巡检任务可参与 0-Token 自动安全回收）。 */
  cronActionMode?: 'proposal' | 'report_only' | 'task'
  /** 单任务级 PR 交付策略覆写（优先于项目级 ProjectDeliveryDefaults）。 */
  deliveryOverride?: TaskDeliveryOverride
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

export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  // 临时名必须逐次唯一：同一毫秒内并发写同一路径时，固定名会让后一个 rename 撞 ENOENT。
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
  await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  await rename(temp, path)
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
