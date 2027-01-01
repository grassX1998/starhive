import type { HostAgentPendingDecision, TaskPromoteTargetMode } from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'

export interface PromotionDirtyBlockedInfo {
  dirtyFiles: number
  samplePaths?: string[]
  message?: string
}

export interface PromotionApproveResult {
  ok: boolean
  dirtyBlocked?: PromotionDirtyBlockedInfo
}

export interface PromotionApproveOptions {
  carryUncommitted?: 'none' | 'patch'
}

export interface InlinePromotionActions {
  disabled?: boolean
  onApprove: (
    item: {
      requestId: string
      targetMode: TaskPromoteTargetMode
      baseRef?: string
      branch?: string
      suggestedMessage?: string
    },
    options?: PromotionApproveOptions,
  ) => Promise<PromotionApproveResult>
  onRespond: (
    requestId: string,
    action: 'dismiss' | 'reject',
    note?: string,
  ) => Promise<boolean>
}

export function formatPromotionTargetModeLabel(
  mode: TaskPromoteTargetMode | undefined,
): string {
  switch (mode) {
    case 'copy':
      return '副本隔离工作区'
    case 'inplace-write':
      return '原地可写模式'
    default:
      return '隔离 Worktree'
  }
}

export async function invokePromoteWorkspaceFromDecision(
  connection: UiConnection,
  deviceId: string,
  item: Pick<
    HostAgentPendingDecision,
    | 'chatId'
    | 'requestId'
    | 'promotionTargetMode'
    | 'promotionBaseRef'
    | 'promotionBranch'
    | 'promotionSuggestedMessage'
  >,
  options?: PromotionApproveOptions,
): Promise<PromotionApproveResult> {
  const res = await connection.promoteTaskWorkspace(deviceId, {
    chatId: item.chatId,
    requestId: item.requestId,
    targetMode: item.promotionTargetMode ?? 'worktree',
    ...(item.promotionBaseRef !== undefined ? { baseRef: item.promotionBaseRef } : {}),
    ...(item.promotionBranch !== undefined ? { branch: item.promotionBranch } : {}),
    ...(item.promotionSuggestedMessage !== undefined
      ? { message: item.promotionSuggestedMessage }
      : {}),
    ...(options?.carryUncommitted !== undefined
      ? { carryUncommitted: options.carryUncommitted }
      : {}),
    humanConfirmed: true,
  })
  if (!res.promoted) {
    return {
      ok: false,
      dirtyBlocked: {
        dirtyFiles: res.blocked.dirtyFiles,
        ...(res.blocked.samplePaths !== undefined ? { samplePaths: res.blocked.samplePaths } : {}),
        ...(res.blocked.message !== undefined ? { message: res.blocked.message } : {}),
      },
    }
  }
  return { ok: true }
}
