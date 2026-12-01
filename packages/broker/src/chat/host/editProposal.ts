import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve as resolvePath } from 'node:path'

import {
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_PENDING_APPROVALS,
  type ChatBlobRef,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import type { AdapterApprovalEvent } from '../approvals.js'
import type {
  AdapterApprovalPlan,
  AdapterApprovalProposal,
  EngineAdapter,
} from '../contracts.js'
import type { ChatApprovalRequestEvent, ChatMeta, ReconstructedChat } from '../log.js'
import type { PendingApproval, PendingProposal } from './types.js'

export interface HostProposalHelperContext {
  logger: Logger
  getMeta: () => ChatMeta | null
  getState: () => ReconstructedChat | null
  getAdapter: () => EngineAdapter | null
  record: (event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)) => Promise<void>
  putBlobToChat: (
    bytes: Uint8Array,
    mime: string,
    source?: { seq?: number; requestId?: string },
  ) => Promise<ChatBlobRef>
  nextRequestId: () => string
  registerPending: (requestId: string, entry: PendingApproval) => void
}

function proposalPath(cwd: string | undefined, path: string): string {
  return isAbsolute(path) ? path : resolvePath(cwd ?? process.cwd(), path)
}

async function hashProposalBase(cwd: string | undefined, path: string): Promise<string | undefined> {
  try {
    const data = await readFile(proposalPath(cwd, path))
    return createHash('sha256').update(data).digest('hex')
  } catch {
    return undefined
  }
}

/**
 * 审批回传前重新比对磁盘底稿（存在性 + sha256）。
 * `absent` 的提案要求文件仍不存在；`present` 要求文件存在且哈希一致。
 */
export async function proposalBaseChanged(
  cwd: string | undefined,
  proposal: PendingProposal,
): Promise<boolean> {
  let exists = true
  let hash: string | undefined
  try {
    const data = await readFile(proposalPath(cwd, proposal.path))
    hash = createHash('sha256').update(data).digest('hex')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false
    else return true
  }
  if (proposal.baseState === 'absent') return exists
  if (!exists) return true
  if (proposal.baseHash === undefined) return false
  return hash !== proposal.baseHash
}

/**
 * 把 adapter 的提案描述转成协议 `approval_req{kind:'edit'}`：
 * 完整 patch 存 blob 填 `patchRef`，preview 截断到事件 8 KiB 预算内；
 * 底稿哈希留 host 内部（客户端只回 proposalId）。
 */
export async function buildProposalApproval(
  ctx: HostProposalHelperContext,
  requestId: string,
  approval: AdapterApprovalEvent,
  source: AdapterApprovalProposal,
): Promise<{ request: ChatApprovalRequestEvent; proposal: PendingProposal } | null> {
  const proposalId = `${requestId}-p`
  const path = source.path.slice(0, 2000)
  const tool = source.tool.slice(0, 128)
  let patchRef: ChatBlobRef | undefined
  if (source.patch !== undefined && source.patch.length > 0) {
    try {
      patchRef = await ctx.putBlobToChat(
        Buffer.from(source.patch, 'utf8'),
        'text/x-diff; charset=utf-8',
        { requestId },
      )
    } catch (error) {
      ctx.logger.warn(`failed to store proposal patch as blob: ${(error as Error).message}`)
    }
  }
  const baseHash =
    source.baseState === 'present'
      ? (source.baseHash ?? (await hashProposalBase(ctx.getMeta()?.cwd, path)))
      : undefined
  let preview = (source.preview ?? source.patch ?? '').slice(0, 4000)
  const build = (): ChatApprovalRequestEvent => ({
    type: 'approval_req',
    requestId,
    kind: 'edit',
    tool,
    summary: approval.summary.slice(0, 500) || '修改文件',
    target: path,
    choices: [...approval.choices],
    proposal: {
      proposalId,
      path,
      added: source.added,
      removed: source.removed,
      preview,
      ...(patchRef !== undefined ? { patchRef } : {}),
      baseState: source.baseState,
      editable: source.editable,
    },
  })
  let request = build()
  while (
    Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES &&
    preview.length > 0
  ) {
    preview = preview.slice(0, Math.floor(preview.length / 2))
    request = build()
  }
  if (Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES) {
    return null
  }
  return {
    request,
    proposal: {
      proposalId,
      path,
      tool,
      baseState: source.baseState,
      ...(baseHash !== undefined ? { baseHash } : {}),
      editable: source.editable,
    },
  }
}

/**
 * 把 adapter 的计划描述转成协议 `approval_req{kind:'plan'}`（V4/V12）：
 * 完整正文冻结为 blob 填 `plan.ref`，内联 `plan.text` 裁剪到 8 KiB 事件预算内。
 */
export async function buildPlanApproval(
  ctx: HostProposalHelperContext,
  requestId: string,
  approval: AdapterApprovalEvent,
  source: AdapterApprovalPlan,
): Promise<ChatApprovalRequestEvent | null> {
  const tool = approval.tool.slice(0, 128)
  const path =
    source.path !== undefined && source.path.length > 0 ? source.path.slice(0, 2000) : undefined
  let ref: ChatBlobRef | undefined
  if (source.text.length > 0) {
    try {
      ref = await ctx.putBlobToChat(
        Buffer.from(source.text, 'utf8'),
        'text/markdown; charset=utf-8',
        { requestId },
      )
    } catch (error) {
      ctx.logger.warn(`failed to store plan as blob: ${(error as Error).message}`)
    }
  }
  let preview = source.text.slice(0, 4000)
  const build = (): ChatApprovalRequestEvent => ({
    type: 'approval_req',
    requestId,
    kind: 'plan',
    tool,
    summary: approval.summary.slice(0, 500) || '审阅实现计划',
    ...(path !== undefined ? { target: path } : {}),
    choices: [...approval.choices],
    plan: {
      text: preview,
      ...(ref !== undefined ? { ref } : {}),
      ...(path !== undefined ? { path } : {}),
      editable: source.editable,
    },
  })
  let request = build()
  while (
    Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES &&
    preview.length > 0
  ) {
    preview = preview.slice(0, Math.floor(preview.length / 2))
    request = build()
  }
  if (Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES) {
    return null
  }
  return request
}

/**
 * 底稿变化后尝试重新提案（V4）：适配器实现 `repropose` 且返回新提案时，用新
 * requestId / proposalId 重新发起；否则写 notice，明确不自动重发。
 */
export async function reproposeAfterBaseChange(
  ctx: HostProposalHelperContext,
  previousRequestId: string,
  entry: PendingApproval,
): Promise<void> {
  const adapter = ctx.getAdapter()
  const state = ctx.getState()
  const repropose = adapter?.repropose
  let proposal: AdapterApprovalProposal | null = null
  if (repropose !== undefined) {
    try {
      proposal = await repropose.call(adapter, entry.nativeRef)
    } catch (error) {
      ctx.logger.warn(`adapter repropose failed: ${(error as Error).message}`)
    }
  }
  if (state === null || proposal === null) {
    await ctx.record({
      type: 'notice',
      level: 'warn',
      code: 'proposal_base_changed',
      message: '文件已变化，原修改提案已失效，请重新发起',
    })
    return
  }
  if (state.pending.size + state.questions.size >= MAX_PENDING_APPROVALS) {
    await ctx.record({
      type: 'notice',
      level: 'warn',
      code: 'proposal_base_changed',
      message: '文件已变化且待确认请求过多，请稍后重新发起',
    })
    return
  }
  const requestId = ctx.nextRequestId()
  const approval: AdapterApprovalEvent = {
    type: 'approval',
    nativeRef: entry.nativeRef,
    kind: 'edit',
    tool: entry.proposal?.tool ?? entry.request.tool,
    summary: entry.request.summary,
    choices: [...entry.request.choices],
    proposal,
  }
  const built = await buildProposalApproval(ctx, requestId, approval, proposal)
  if (built === null) {
    await ctx.record({
      type: 'notice',
      level: 'warn',
      code: 'proposal_base_changed',
      message: '新提案过大，已取消；请重新发起',
    })
    return
  }
  ctx.registerPending(requestId, {
    request: built.request,
    nativeRef: entry.nativeRef,
    proposal: built.proposal,
  })
  await ctx.record(built.request)
  ctx.logger.debug(`reproposed edit approval ${previousRequestId} -> ${requestId}`)
}
