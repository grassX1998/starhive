import {
  MAX_CHAT_TEXT_CHARS,
  chatApproveBatchBodySchema,
  type ChatApprovalBatchGetResponse,
  type ChatApprovalDecision,
  type ChatApproveBatchFailedItem,
  type ChatApproveBatchResponse,
  type ErrorCode,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { buildApprovalBatchSummary, computeApprovalBatchDigest } from '../approvals.js'
import { ChatOpError } from '../errors.js'
import type { ChatMeta } from '../log.js'
import { isRecord } from '../wire.js'
import type { PendingApproval } from './types.js'

export interface BatchApprovalHostDeps {
  logger: Logger
  getMeta: () => ChatMeta | null
  pending: ReadonlyMap<string, PendingApproval>
  applySingle: (input: {
    requestId: string
    decision: ChatApprovalDecision
    proposalId?: string
    message?: string
    clientProto: 2 | 3
  }) => Promise<void>
}

export function buildHostApprovalBatchResponse(
  chatId: string,
  pending: ReadonlyMap<string, PendingApproval>,
): ChatApprovalBatchGetResponse {
  const summary = buildApprovalBatchSummary([...pending.values()].map(entry => entry.request))
  return {
    chatId,
    digest: summary.digest,
    count: summary.count,
    requestIds: summary.requestIds,
    items: summary.items,
  }
}

/**
 * 摘要绑定批量审批执行器（借鉴 `--expect <digest>`）：
 * - 提交前强校验待审批集合摘要，任意变化均安全拒绝并返回最新摘要；
 * - 提交前校验每项是否支持所选 decision（如高风险项已剥离 session），避免部分执行；
 * - 校验通过后按 requestId 确定性顺序逐项落盘并回传 adapter，记录清晰审计日志。
 */
export async function executeHostApproveBatch(
  deps: BatchApprovalHostDeps,
  body: unknown,
): Promise<ChatApproveBatchResponse> {
  const meta = deps.getMeta()
  if (meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
  if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approveBatch body')

  const clientProto: 2 | 3 = body.clientProto === 2 ? 2 : 3
  const parsed = chatApproveBatchBodySchema.safeParse({ chatId: meta.chatId, ...body })
  if (!parsed.success) {
    throw new ChatOpError('BAD_REQUEST', 'invalid chat.approveBatch body')
  }

  const { expectDigest, decision, requestIds: requestedIds, message } = parsed.data
  const note = message !== undefined ? message.slice(0, MAX_CHAT_TEXT_CHARS) : undefined
  const fullSummary = buildApprovalBatchSummary(
    [...deps.pending.values()].map(entry => entry.request),
  )

  let targetEntries: PendingApproval[]
  if (requestedIds !== undefined) {
    const uniqueIds = [...new Set(requestedIds)]
    const missing = uniqueIds.some(id => !deps.pending.has(id))
    if (missing) {
      deps.logger.info(
        `batch approval rejected (digest_mismatch/missing_id): chat=${meta.chatId} expected=${expectDigest.slice(0, 12)} current=${fullSummary.digest.slice(0, 12)}`,
      )
      return {
        applied: false,
        reason: 'digest_mismatch',
        expectedDigest: expectDigest,
        currentDigest: fullSummary.digest,
        pendingCount: fullSummary.count,
        pendingRequestIds: fullSummary.requestIds,
        decidedRequestIds: [],
        failed: [],
      }
    }
    targetEntries = uniqueIds
      .sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))
      .map(id => deps.pending.get(id)!)
  } else {
    targetEntries = fullSummary.requestIds.map(id => deps.pending.get(id)!)
  }

  const targetDigest = computeApprovalBatchDigest(targetEntries.map(entry => entry.request))
  if (targetDigest !== expectDigest) {
    deps.logger.info(
      `batch approval rejected (digest_mismatch): chat=${meta.chatId} expected=${expectDigest.slice(0, 12)} current=${fullSummary.digest.slice(0, 12)}`,
    )
    return {
      applied: false,
      reason: 'digest_mismatch',
      expectedDigest: expectDigest,
      currentDigest: fullSummary.digest,
      pendingCount: fullSummary.count,
      pendingRequestIds: fullSummary.requestIds,
      decidedRequestIds: [],
      failed: [],
    }
  }

  if (targetEntries.length === 0) {
    return {
      applied: false,
      reason: 'empty_batch',
      expectedDigest: expectDigest,
      currentDigest: fullSummary.digest,
      pendingCount: 0,
      pendingRequestIds: [],
      decidedRequestIds: [],
      failed: [],
    }
  }

  const incompatible = targetEntries.find(entry => !entry.request.choices.includes(decision))
  if (incompatible !== undefined) {
    deps.logger.info(
      `batch approval rejected (decision_not_offered): chat=${meta.chatId} decision=${decision} requestId=${incompatible.request.requestId}`,
    )
    return {
      applied: false,
      reason: 'decision_not_offered',
      expectedDigest: expectDigest,
      currentDigest: fullSummary.digest,
      pendingCount: fullSummary.count,
      pendingRequestIds: fullSummary.requestIds,
      decidedRequestIds: [],
      failed: [],
    }
  }

  const decidedRequestIds: string[] = []
  const failed: ChatApproveBatchFailedItem[] = []
  for (const entry of targetEntries) {
    const requestId = entry.request.requestId
    try {
      await deps.applySingle({
        requestId,
        decision,
        ...(entry.proposal !== undefined ? { proposalId: entry.proposal.proposalId } : {}),
        ...(note !== undefined ? { message: note } : {}),
        clientProto,
      })
      decidedRequestIds.push(requestId)
    } catch (error) {
      const code: ErrorCode = error instanceof ChatOpError ? error.code : 'INTERNAL'
      const errMsg = error instanceof Error ? error.message : String(error)
      failed.push({
        requestId,
        code,
        message: errMsg.slice(0, MAX_CHAT_TEXT_CHARS),
      })
    }
  }

  const afterSummary = buildApprovalBatchSummary(
    [...deps.pending.values()].map(entry => entry.request),
  )
  deps.logger.info(
    `batch approval applied: chat=${meta.chatId} decision=${decision} digest=${expectDigest.slice(0, 12)} decided=${decidedRequestIds.length} failed=${failed.length} remaining=${afterSummary.count}`,
  )

  return {
    applied: decidedRequestIds.length > 0 || failed.length === 0,
    expectedDigest: expectDigest,
    currentDigest: afterSummary.digest,
    pendingCount: afterSummary.count,
    pendingRequestIds: afterSummary.requestIds,
    decidedRequestIds,
    failed,
  }
}
