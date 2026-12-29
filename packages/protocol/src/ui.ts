import type { z } from 'zod'

import type { ProtocolError } from './errors.js'
import type { FrameId, ParseResult } from './frames.js'
import { parseChannelFrame, parseChannelResponse } from './opChannel.js'
import { uiBotOps } from './ops/ui/bot.js'
import { uiChatOps } from './ops/ui/chat.js'
import { uiCoreOps } from './ops/ui/core.js'
import { uiFsGitOps } from './ops/ui/fsGit.js'
import { uiHostAgentOps } from './ops/ui/hostAgent.js'
import { uiTasksScmOps } from './ops/ui/tasksScm.js'

export * from './uiBodies.js'
export {
  uiFsChangedBodySchema,
  uiFsDeleteBodySchema,
  uiFsListBodySchema,
  uiFsMkdirBodySchema,
  uiFsReadBodySchema,
  uiFsRenameBodySchema,
  uiFsStatBodySchema,
  uiFsUnwatchBodySchema,
  uiFsWatchBodySchema,
  uiFsWriteAbortBodySchema,
  uiFsWriteBeginBodySchema,
  uiFsWriteChunkBodySchema,
  uiFsWriteCommitBodySchema,
  uiGitBranchDeleteBodySchema,
  uiGitBranchRenameBodySchema,
  uiGitBranchesBodySchema,
  uiGitCheckoutBodySchema,
  uiGitCommitBodySchema,
  uiGitDiffBaseBodySchema,
  uiGitDiffBranchBodySchema,
  uiGitDiscardBodySchema,
  uiGitFetchBodySchema,
  uiGitMergeCheckBodySchema,
  uiGitPushBodySchema,
  uiGitRemoteInfoBodySchema,
  uiGitStageBodySchema,
  uiGitStatusBodySchema,
  uiGitUnstageBodySchema,
  uiGitWorktreeCreateBodySchema,
  uiGitWorktreeListBodySchema,
  uiGitWorktreeRemoveBodySchema,
} from './ops/ui/fsGit.js'
export {
  uiScmAccountDeleteBodySchema,
  uiScmAccountListBodySchema,
  uiScmAccountPutBodySchema,
  uiScmAccountTestBodySchema,
  uiScmPrCreateBodySchema,
  uiScmProjectGetBodySchema,
  uiScmProjectPutBodySchema,
  uiTaskArchiveBodySchema,
  uiTaskCancelSetupBodySchema,
  uiTaskCreateBodySchema,
  uiTaskDeliveryUpdateBodySchema,
  uiTaskFailedCheckLogBodySchema,
  uiTaskMergeLocalBodySchema,
  uiTaskNonGitDiffBodySchema,
  uiTaskRefreshRemoteBodySchema,
  uiTaskRemoteStatusBodySchema,
  uiTaskRollbackBodySchema,
  uiTaskSetupProgressBodySchema,
  uiProjectGitInitBodySchema,
  uiProjectInspectBodySchema,
  uiTaskApplyCopyBodySchema,
} from './ops/ui/tasksScm.js'
export {
  uiChatAnswerBodySchema,
  uiChatApproveBodySchema,
  uiChatArchiveBodySchema,
  uiChatBlobGetBodySchema,
  uiChatCatalogBodySchema,
  uiChatChildHistoryBodySchema,
  uiChatCloseBodySchema,
  uiChatCompactBodySchema,
  uiChatCreateBodySchema,
  uiChatDiffBodySchema,
  uiChatEventBodySchema,
  uiChatExportBodySchema,
  uiChatForkBodySchema,
  uiChatHistoryBodySchema,
  uiChatInterruptBodySchema,
  uiChatListBodySchema,
  uiChatMcpBodySchema,
  uiChatQueueEditBodySchema,
  uiChatRenameBodySchema,
  uiChatRevertBodySchema,
  uiChatRewindFilesBodySchema,
  uiChatSendBodySchema,
  uiChatSetModeBodySchema,
  uiChatSetModelBodySchema,
  uiChatStopTaskBodySchema,
  uiChatSubscribeBodySchema,
  uiChatUnsubscribeBodySchema,
  uiChatsChangedBodySchema,
} from './ops/ui/chat.js'

export const uiDirections = ['browser->gateway', 'gateway->browser'] as const

export type UiDirection = (typeof uiDirections)[number]

export type UiOpKind = 'req' | 'evt'

export interface UiOpDef {
  kind: UiOpKind
  direction: UiDirection
  body: z.ZodTypeAny
  response?: z.ZodTypeAny
}

export type UiOpsMap = typeof uiCoreOps &
  typeof uiFsGitOps &
  typeof uiTasksScmOps &
  typeof uiChatOps &
  typeof uiHostAgentOps &
  typeof uiBotOps

/** /ws/ui op 全集。req 由浏览器发起；evt 由 gateway 推送。 */
export const uiOps: UiOpsMap = {
  ...uiCoreOps,
  ...uiFsGitOps,
  ...uiTasksScmOps,
  ...uiChatOps,
  ...uiHostAgentOps,
  ...uiBotOps,
} as const satisfies Record<string, UiOpDef>

export type UiOp = keyof typeof uiOps

type UiEntry<T extends UiOp> = (typeof uiOps)[T]

export type UiReqOp = {
  [K in UiOp]: UiEntry<K> extends { kind: 'req' } ? K : never
}[UiOp]

export type UiEvtOp = {
  [K in UiOp]: UiEntry<K> extends { kind: 'evt' } ? K : never
}[UiOp]

export type UiReqBodyMap = { [K in UiReqOp]: z.infer<UiEntry<K>['body']> }

export type UiResBodyMap = { [K in UiReqOp]: z.infer<UiEntry<K>['response']> }

export type UiEvtBodyMap = { [K in UiEvtOp]: z.infer<UiEntry<K>['body']> }

export type UiReqBody<T extends UiReqOp> = UiReqBodyMap[T]

export type UiResBody<T extends UiReqOp> = UiResBodyMap[T]

export type UiEvtBody<T extends UiEvtOp> = UiEvtBodyMap[T]

export type UiRequestFrame<T extends UiReqOp = UiReqOp> = {
  [K in T]: { t: 'req'; id: FrameId; op: K; body: UiReqBodyMap[K] }
}[T]

export type UiResponseFrame<T extends UiReqOp = UiReqOp> = {
  [K in T]:
    | { t: 'res'; id: FrameId; ok: true; body: UiResBodyMap[K] }
    | { t: 'res'; id: FrameId; ok: false; error: ProtocolError }
}[T]

export type UiEventFrame<T extends UiEvtOp = UiEvtOp> = {
  [K in T]: { t: 'evt'; op: K; body: UiEvtBodyMap[K] }
}[T]

export type UiFrame = UiRequestFrame | UiResponseFrame | UiEventFrame

/**
 * 解析 /ws/ui 文本帧；语义同 parseBrokerFrame：
 * req/evt 严格按 op 校验 body，res 只能校验信封（body 用 parseUiResponse 校验）。
 */
export function parseUiFrame(text: string): ParseResult<UiFrame> {
  return parseChannelFrame<UiFrame>('ui', uiOps as unknown as Record<string, UiOpDef>, text)
}

/** 调用方按 id 关联出请求 op 后，用它校验 res body。 */
export function parseUiResponse<T extends UiReqOp>(
  op: T,
  text: string,
): ParseResult<UiResponseFrame<T>> {
  return parseChannelResponse<UiResponseFrame<T>>(op, uiOps[op].response, text)
}

/** 便于运行期断言：op 是否属于 /ws/ui 协议。 */
export function isUiOp(op: string): op is UiOp {
  return Object.prototype.hasOwnProperty.call(uiOps, op)
}

/** 便于运行期断言：请求是否由 origin 一侧发起 / 事件是否由 origin 一侧推送。 */
export function isUiOpFrom(op: UiOp, origin: 'browser' | 'gateway'): boolean {
  return uiOps[op].direction.startsWith(origin)
}
