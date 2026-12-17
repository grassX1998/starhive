import { createHash } from 'node:crypto'

import {
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_CHAT_TEXT_CHARS,
  MAX_PATH_CHARS,
  type ChatApprovalBatchItem,
  type ChatApprovalRequestEventV3,
  type ChatQuestionRequestEvent,
  type ChatStreamEvent,
  type ChatToolCallEvent,
  type ChatTurnState,
} from '@starhive/protocol'

import type { AdapterEvent } from './contracts.js'
import type {
  ChatApprovalRequestEvent,
  ChatApprovalResponseEvent,
  ChatHostInstanceRecord,
  LoggedChatEvent,
} from './log.js'

const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz'

/** 8 位 base36 随机 host 实例 ID。 */
export function randomHostInstance(random: () => number = Math.random): string {
  let value = ''
  for (let index = 0; index < 8; index += 1) {
    const digit = Math.floor(Math.min(0.999999, Math.max(0, random())) * 36)
    value += BASE36[digit] ?? '0'
  }
  return value
}

/**
 * 生成不与既有 requestId 前缀冲突的实例 ID。同一对话日志内 requestId 必须唯一，
 * 因此启动时先扫描历史前缀，冲突则重抽。
 */
export function generateHostInstance(
  used: Iterable<string>,
  random: () => number = Math.random,
): string {
  const taken = new Set(used)
  for (let attempt = 0; attempt < 256; attempt += 1) {
    const candidate = randomHostInstance(random)
    if (!taken.has(candidate)) return candidate
  }
  // 256 次仍然冲突说明随机源异常；用时间戳兜底（仍保持 base36 8 位）。
  const fallback = Math.floor(Date.now() % 36 ** 8)
    .toString(36)
    .padStart(8, '0')
    .slice(-8)
  if (taken.has(fallback)) throw new Error('unable to allocate a unique host instance id')
  return fallback
}

export function nextApprovalRequestId(hostInstance: string, counter: number): string {
  return `${hostInstance}-${counter}`
}

export type AdapterApprovalEvent = Extract<AdapterEvent, { type: 'approval' }>

export interface FitApprovalRequestExtra {
  reason?: string
  defaultToNo?: boolean
}

/**
 * 把 adapter 的审批请求压成协议允许的 `approval_req`：summary/command/target/reason 有
 * 独立长度上限，且整个事件编码后不得超过 8 KiB。必要时删除可选字段并截断 summary。
 */
export function fitApprovalRequest(
  requestId: string,
  approval: AdapterApprovalEvent,
  extra?: FitApprovalRequestExtra,
): ChatApprovalRequestEvent {
  const summaryLimit = 500
  const commandLimit = 4000
  const reasonLimit = 4000
  const targetLimit = Math.min(MAX_PATH_CHARS, 2000)
  let summary = approval.summary.slice(0, summaryLimit)
  let command = approval.command?.slice(0, commandLimit)
  let target = approval.target?.slice(0, targetLimit)
  let reason = extra?.reason !== undefined && extra.reason.length > 0 ? extra.reason.slice(0, reasonLimit) : undefined
  const defaultToNo = extra?.defaultToNo === true ? true : undefined

  const build = (): ChatApprovalRequestEvent => {
    const event: ChatApprovalRequestEvent = {
      type: 'approval_req',
      requestId,
      kind: approval.kind,
      tool: approval.tool.slice(0, 128),
      summary: summary.length > 0 ? summary : approval.tool.slice(0, summaryLimit) || '需要确认',
      choices: [...approval.choices],
    }
    if (target !== undefined && target.length > 0) event.target = target
    if (command !== undefined && command.length > 0) event.command = command
    if (reason !== undefined && reason.length > 0) event.reason = reason
    if (defaultToNo !== undefined) event.defaultToNo = defaultToNo
    return event
  }

  let event = build()
  while (Buffer.byteLength(JSON.stringify(event), 'utf8') > MAX_APPROVAL_REQUEST_BYTES) {
    if (command !== undefined) {
      command = undefined
    } else if (reason !== undefined) {
      reason = undefined
    } else if (target !== undefined) {
      target = undefined
    } else if (summary.length > 1) {
      summary = summary.slice(0, Math.floor(summary.length / 2))
    } else {
      // 理论上不可达（最小事件远小于 8 KiB）；保留一个可诊断的兜底而不是产出超限帧。
      event = {
        type: 'approval_req',
        requestId,
        kind: 'other',
        tool: 'approval',
        summary: '需要确认',
        choices: ['once', 'reject'],
      }
      break
    }
    event = build()
  }
  return event
}

export function approvalResponseExpired(
  requestId: string,
  note?: string,
): ChatApprovalResponseEvent {
  const event: ChatApprovalResponseEvent = {
    type: 'approval_res',
    requestId,
    status: 'expired',
    by: 'host',
  }
  if (note !== undefined) event.note = note.slice(0, MAX_CHAT_TEXT_CHARS)
  return event
}

export function approvalResponseDecided(
  requestId: string,
  decision: 'once' | 'session' | 'reject',
  by: 'user' | 'host',
  note?: string,
): ChatApprovalResponseEvent {
  const event: ChatApprovalResponseEvent = {
    type: 'approval_res',
    requestId,
    status: 'decided',
    decision,
    by,
  }
  if (note !== undefined) event.note = note.slice(0, MAX_CHAT_TEXT_CHARS)
  return event
}

export function buildFailedToolEvent(
  tool: ChatToolCallEvent,
  output: string,
): ChatStreamEvent {
  return {
    type: 'tool_call',
    id: tool.id,
    name: tool.name,
    status: 'failed',
    summary: tool.summary,
    output,
    ...(tool.kind !== undefined ? { kind: tool.kind } : {}),
    ...(tool.detail !== undefined ? { detail: tool.detail } : {}),
    ...(tool.parentId !== undefined ? { parentId: tool.parentId } : {}),
    ...(tool.childRef !== undefined ? { childRef: tool.childRef } : {}),
  }
}

/**
 * host 启动恢复 / 异常死亡 / 离线关闭的统一收尾计划：
 * 把遗留的待审批、「已决定但原生未确认」的请求、待回答问题卡与运行中工具卡统一生成终态事件，
 * 从 seq+1 开始编号，确保四处恢复/关闭语义完全一致。
 */
export function planRecoveryExpirations(params: {
  startSeq: number
  pending: ReadonlyMap<string, ChatApprovalRequestEvent>
  pendingNativeConfirms: readonly string[]
  note: string
  questions?: ReadonlyMap<string, ChatQuestionRequestEvent>
  runningTools?: ReadonlyMap<string, ChatToolCallEvent>
  toolOutput?: (tool: ChatToolCallEvent) => string
  turnState?: ChatTurnState
  turnStateReason?: 'host_restart' | 'user_close'
}): { entries: LoggedChatEvent[]; pendingNativeConfirms: string[] } {
  const entries: LoggedChatEvent[] = []
  let seq = params.startSeq
  const seen = new Set<string>()

  for (const requestId of params.pendingNativeConfirms) {
    if (seen.has(requestId)) continue
    seen.add(requestId)
    seq += 1
    entries.push({ seq, event: approvalResponseExpired(requestId, '结果未知') })
  }
  for (const requestId of params.pending.keys()) {
    if (seen.has(requestId)) continue
    seen.add(requestId)
    seq += 1
    entries.push({ seq, event: approvalResponseExpired(requestId, params.note) })
  }
  if (params.questions !== undefined) {
    for (const requestId of params.questions.keys()) {
      seq += 1
      entries.push({
        seq,
        event: {
          type: 'question_res',
          requestId,
          status: 'expired',
          by: 'host',
          summary: params.note.slice(0, MAX_CHAT_TEXT_CHARS),
        },
      })
    }
  }
  if (params.runningTools !== undefined) {
    for (const tool of params.runningTools.values()) {
      seq += 1
      entries.push({
        seq,
        event: buildFailedToolEvent(
          tool,
          params.toolOutput !== undefined ? params.toolOutput(tool) : params.note,
        ),
      })
    }
  }
  if (params.turnState === 'running') {
    seq += 1
    entries.push({
      seq,
      event: {
        type: 'turn_state',
        state: 'interrupted',
        reason: params.turnStateReason ?? 'host_restart',
      },
    })
  }
  return { entries, pendingNativeConfirms: [] }
}

export interface HostLockFile {
  pid: number
  instance: string
  startedAt: string
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

/**
 * 单写者锁冲突判定：
 * - 锁属于仍存活的另一个进程 → 冲突（不抢占、不删活 socket）。
 * - 同一进程内的旧锁（测试/嵌入式）：仅在新鲜窗口内视为冲突，避免误伤重启。
 */
export function isHostLockConflict(
  lock: HostLockFile | null,
  currentPid: number,
  nowMs: number,
  freshMs = 10_000,
): boolean {
  if (lock === null) return false
  if (lock.pid !== currentPid) return isProcessAlive(lock.pid)
  const startedAt = Date.parse(lock.startedAt)
  if (!Number.isFinite(startedAt)) return true
  return nowMs - startedAt < freshMs
}

/** 交接时把旧实例标结束；未找到实例时忽略。 */
export function markHostInstanceEnded(
  instances: ChatHostInstanceRecord[],
  instance: string,
  endedAt: string,
): ChatHostInstanceRecord[] {
  return instances.map(item =>
    item.instance === instance && item.endedAt === undefined ? { ...item, endedAt } : item,
  )
}

const APPROVAL_BATCH_DIGEST_DOMAIN = 'starhive.approval.batch.v1\n'

function compareRequestIds(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

/** 将待审批事件投影为批量审批单项摘要（保留安全判定相关字段）。 */
export function toApprovalBatchItem(request: ChatApprovalRequestEvent): ChatApprovalBatchItem {
  const v3 = request as ChatApprovalRequestEventV3
  return {
    requestId: request.requestId,
    kind: request.kind,
    tool: request.tool,
    summary: request.summary,
    ...(request.target !== undefined ? { target: request.target } : {}),
    ...(request.command !== undefined ? { command: request.command } : {}),
    choices: [...request.choices],
    ...(v3.defaultToNo !== undefined ? { defaultToNo: v3.defaultToNo } : {}),
    ...(v3.reason !== undefined ? { reason: v3.reason } : {}),
    ...(v3.proposal !== undefined ? { proposalId: v3.proposal.proposalId } : {}),
  }
}

/**
 * 计算待审批批次的确定性 SHA-256 摘要（按 requestId 码点排序，覆盖所有安全相关字段）。
 * 任意增删、命令/目标/选项/风险标记变动均会导致摘要变化，防止竞态误批。
 */
export function computeApprovalBatchDigest(
  requests: Iterable<ChatApprovalRequestEvent>,
): string {
  const sorted = [...requests].sort((a, b) => compareRequestIds(a.requestId, b.requestId))
  const canonical = sorted.map(req => {
    const v3 = req as ChatApprovalRequestEventV3
    return {
      requestId: req.requestId,
      kind: req.kind,
      tool: req.tool,
      summary: req.summary,
      target: req.target ?? null,
      command: req.command ?? null,
      choices: [...req.choices],
      defaultToNo: v3.defaultToNo ?? false,
      reason: v3.reason ?? null,
      proposalId: v3.proposal?.proposalId ?? null,
    }
  })
  return createHash('sha256')
    .update(APPROVAL_BATCH_DIGEST_DOMAIN)
    .update(JSON.stringify(canonical))
    .digest('hex')
}

export interface ApprovalBatchSummary {
  digest: string
  count: number
  requestIds: string[]
  items: ChatApprovalBatchItem[]
}

/** 构建待审批批次的确定性摘要与有序条目列表。 */
export function buildApprovalBatchSummary(
  requests: Iterable<ChatApprovalRequestEvent>,
): ApprovalBatchSummary {
  const sorted = [...requests].sort((a, b) => compareRequestIds(a.requestId, b.requestId))
  const items = sorted.map(toApprovalBatchItem)
  return {
    digest: computeApprovalBatchDigest(sorted),
    count: items.length,
    requestIds: items.map(item => item.requestId),
    items,
  }
}
