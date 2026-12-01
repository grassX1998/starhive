import type { z } from 'zod'

import { emptyObjectSchema } from './common.js'
import type { ProtocolError } from './errors.js'
import type { FrameId, ParseResult } from './frames.js'
import { parseChannelFrame, parseChannelResponse } from './opChannel.js'
import {
  devicesSubscribeBodySchema,
  devicesSubscribeResponseSchema,
  resumeBodySchema,
  resumeResponseSchema,
  uiAgentConfigChangedBodySchema,
  uiAgentConfigDeviceStatusBodySchema,
  uiChatAnswerBodySchema,
  uiChatApproveBodySchema,
  uiChatArchiveBodySchema,
  uiChatBlobGetBodySchema,
  uiChatBlobGetResponseSchema,
  uiChatCatalogBodySchema,
  uiChatCatalogResponseSchema,
  uiChatChildHistoryBodySchema,
  uiChatChildHistoryResponseSchema,
  uiChatCloseBodySchema,
  uiChatCompactBodySchema,
  uiChatCreateBodySchema,
  uiChatCreateResponseSchema,
  uiChatDiffBodySchema,
  uiChatDiffResponseSchema,
  uiChatEventBodySchema,
  uiChatExportBodySchema,
  uiChatExportResponseSchema,
  uiChatForkBodySchema,
  uiChatForkResponseSchema,
  uiChatHistoryBodySchema,
  uiChatHistoryResponseSchema,
  uiChatInterruptBodySchema,
  uiChatListBodySchema,
  uiChatListResponseSchema,
  uiChatMcpBodySchema,
  uiChatMcpResponseSchema,
  uiChatQueueEditBodySchema,
  uiChatRenameBodySchema,
  uiChatRevertBodySchema,
  uiChatRevertResponseSchema,
  uiChatRewindFilesBodySchema,
  uiChatRewindFilesResponseSchema,
  uiChatSendBodySchema,
  uiChatSetModeBodySchema,
  uiChatSetModelBodySchema,
  uiChatStopTaskBodySchema,
  uiChatStopTaskResponseSchema,
  uiChatSubscribeBodySchema,
  uiChatSubscribeResponseSchema,
  uiChatUnsubscribeBodySchema,
  uiChatsChangedBodySchema,
  uiDeviceRemovedBodySchema,
  uiDeviceStatusBodySchema,
  uiEnginesStatusBodySchema,
  uiExecExitBodySchema,
  uiExecOutputBodySchema,
  uiFsChangedBodySchema,
  uiFsDeleteBodySchema,
  uiFsListBodySchema,
  uiFsListResponseSchema,
  uiFsMkdirBodySchema,
  uiFsReadBodySchema,
  uiFsReadResponseSchema,
  uiFsRenameBodySchema,
  uiFsStatBodySchema,
  uiFsStatResponseSchema,
  uiFsUnwatchBodySchema,
  uiFsWatchBodySchema,
  uiFsWatchResponseSchema,
  uiFsWriteAbortBodySchema,
  uiFsWriteBeginBodySchema,
  uiFsWriteBeginResponseSchema,
  uiFsWriteChunkBodySchema,
  uiFsWriteCommitBodySchema,
  uiFsWriteCommitResponseSchema,
  uiGitBranchesBodySchema,
  uiGitBranchesResponseSchema,
  uiGitBranchDeleteBodySchema,
  uiGitBranchRenameBodySchema,
  uiGitBranchRenameResponseSchema,
  uiGitCheckoutBodySchema,
  uiGitCommitBodySchema,
  uiGitFetchBodySchema,
  uiGitPushBodySchema,
  uiGitPushResponseSchema,
  uiGitRemoteInfoBodySchema,
  uiGitRemoteInfoResponseSchema,
  uiGitDiffBaseBodySchema,
  uiGitDiffBaseResponseSchema,
  uiGitDiffBranchBodySchema,
  uiGitDiffBranchResponseSchema,
  uiGitDiscardBodySchema,
  uiGitMergeCheckBodySchema,
  uiGitMergeCheckResponseSchema,
  uiGitStageBodySchema,
  uiGitStatusBodySchema,
  uiGitStatusResponseSchema,
  uiGitUnstageBodySchema,
  uiGitWorktreeCreateBodySchema,
  uiGitWorktreeCreateResponseSchema,
  uiGitWorktreeListBodySchema,
  uiGitWorktreeListResponseSchema,
  uiGitWorktreeRemoveBodySchema,
  uiProjectsBodySchema,
  uiScmAccountDeleteBodySchema,
  uiScmAccountListBodySchema,
  uiScmAccountListResponseSchema,
  uiScmAccountPutBodySchema,
  uiScmAccountPutResponseSchema,
  uiScmAccountTestBodySchema,
  uiScmAccountTestResponseSchema,
  uiScmPrCreateBodySchema,
  uiScmPrCreateResponseSchema,
  uiScmProjectGetBodySchema,
  uiScmProjectGetResponseSchema,
  uiScmProjectPutBodySchema,
  uiScmProjectPutResponseSchema,
  uiTaskArchiveBodySchema,
  uiTaskArchiveResponseSchema,
  uiTaskCancelSetupBodySchema,
  uiTaskCancelSetupResponseSchema,
  uiTaskCreateBodySchema,
  uiTaskCreateResponseSchema,
  uiTaskDeliveryUpdateBodySchema,
  uiTaskDeliveryUpdateResponseSchema,
  uiTaskFailedCheckLogBodySchema,
  uiTaskFailedCheckLogResponseSchema,
  uiTaskRefreshRemoteBodySchema,
  uiTaskRefreshRemoteResponseSchema,
  uiTaskRemoteStatusBodySchema,
  uiTaskSetupProgressBodySchema,
  uiTermCloseBodySchema,
  uiTermClosedBodySchema,
  uiTermOpenBodySchema,
  uiTermOpenResponseSchema,
  uiTermResizeBodySchema,
  uiUpdateStatusBodySchema,
} from './uiBodies.js'

export * from './uiBodies.js'

export const uiDirections = ['browser->gateway', 'gateway->browser'] as const

export type UiDirection = (typeof uiDirections)[number]

export type UiOpKind = 'req' | 'evt'

export interface UiOpDef {
  kind: UiOpKind
  direction: UiDirection
  body: z.ZodTypeAny
  response?: z.ZodTypeAny
}

/** /ws/ui op 全集。req 由浏览器发起；evt 由 gateway 推送。 */
export const uiOps = {
  'devices.subscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: devicesSubscribeBodySchema,
    response: devicesSubscribeResponseSchema,
  },
  resume: {
    kind: 'req',
    direction: 'browser->gateway',
    body: resumeBodySchema,
    response: resumeResponseSchema,
  },
  'term.open': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermOpenBodySchema,
    response: uiTermOpenResponseSchema,
  },
  'term.resize': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermResizeBodySchema,
    response: emptyObjectSchema,
  },
  'term.close': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTermCloseBodySchema,
    response: emptyObjectSchema,
  },
  'device.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiDeviceStatusBodySchema,
  },
  'device.removed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiDeviceRemovedBodySchema,
  },
  'exec.output': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiExecOutputBodySchema,
  },
  'exec.exit': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiExecExitBodySchema,
  },
  'term.closed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiTermClosedBodySchema,
  },
  'update.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiUpdateStatusBodySchema,
  },
  projects: {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiProjectsBodySchema,
  },
  'fs.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsListBodySchema,
    response: uiFsListResponseSchema,
  },
  'fs.stat': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsStatBodySchema,
    response: uiFsStatResponseSchema,
  },
  'fs.read': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsReadBodySchema,
    response: uiFsReadResponseSchema,
  },
  'fs.writeBegin': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWriteBeginBodySchema,
    response: uiFsWriteBeginResponseSchema,
  },
  'fs.writeChunk': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWriteChunkBodySchema,
    response: emptyObjectSchema,
  },
  'fs.writeCommit': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWriteCommitBodySchema,
    response: uiFsWriteCommitResponseSchema,
  },
  'fs.writeAbort': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWriteAbortBodySchema,
    response: emptyObjectSchema,
  },
  'fs.mkdir': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsMkdirBodySchema,
    response: emptyObjectSchema,
  },
  'fs.rename': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsRenameBodySchema,
    response: emptyObjectSchema,
  },
  'fs.delete': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsDeleteBodySchema,
    response: emptyObjectSchema,
  },
  'fs.watch': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWatchBodySchema,
    response: uiFsWatchResponseSchema,
  },
  'fs.unwatch': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsUnwatchBodySchema,
    response: emptyObjectSchema,
  },
  'fs.changed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiFsChangedBodySchema,
  },
  'git.status': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitStatusBodySchema,
    response: uiGitStatusResponseSchema,
  },
  'git.diffBase': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitDiffBaseBodySchema,
    response: uiGitDiffBaseResponseSchema,
  },
  'git.stage': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitStageBodySchema,
    response: emptyObjectSchema,
  },
  'git.unstage': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitUnstageBodySchema,
    response: emptyObjectSchema,
  },
  'git.discard': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitDiscardBodySchema,
    response: emptyObjectSchema,
  },
  'git.commit': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitCommitBodySchema,
    response: emptyObjectSchema,
  },
  'git.branches': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitBranchesBodySchema,
    response: uiGitBranchesResponseSchema,
  },
  'git.checkout': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitCheckoutBodySchema,
    response: emptyObjectSchema,
  },
  'git.worktreeList': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitWorktreeListBodySchema,
    response: uiGitWorktreeListResponseSchema,
  },
  'git.worktreeCreate': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitWorktreeCreateBodySchema,
    response: uiGitWorktreeCreateResponseSchema,
  },
  'git.worktreeRemove': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitWorktreeRemoveBodySchema,
    response: emptyObjectSchema,
  },
  'git.branchRename': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitBranchRenameBodySchema,
    response: uiGitBranchRenameResponseSchema,
  },
  'git.branchDelete': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitBranchDeleteBodySchema,
    response: emptyObjectSchema,
  },
  'git.diffBranch': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitDiffBranchBodySchema,
    response: uiGitDiffBranchResponseSchema,
  },
  'git.mergeCheck': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitMergeCheckBodySchema,
    response: uiGitMergeCheckResponseSchema,
  },
  'git.remoteInfo': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitRemoteInfoBodySchema,
    response: uiGitRemoteInfoResponseSchema,
  },
  'git.fetch': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitFetchBodySchema,
    response: emptyObjectSchema,
  },
  'git.push': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitPushBodySchema,
    response: uiGitPushResponseSchema,
  },
  'scm.accountList': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmAccountListBodySchema,
    response: uiScmAccountListResponseSchema,
  },
  'scm.accountPut': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmAccountPutBodySchema,
    response: uiScmAccountPutResponseSchema,
  },
  'scm.accountDelete': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmAccountDeleteBodySchema,
    response: emptyObjectSchema,
  },
  'scm.accountTest': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmAccountTestBodySchema,
    response: uiScmAccountTestResponseSchema,
  },
  'scm.projectGet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmProjectGetBodySchema,
    response: uiScmProjectGetResponseSchema,
  },
  'scm.projectPut': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmProjectPutBodySchema,
    response: uiScmProjectPutResponseSchema,
  },
  'scm.prCreate': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmPrCreateBodySchema,
    response: uiScmPrCreateResponseSchema,
  },
  'task.create': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskCreateBodySchema,
    response: uiTaskCreateResponseSchema,
  },
  'task.cancelSetup': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskCancelSetupBodySchema,
    response: uiTaskCancelSetupResponseSchema,
  },
  'task.archive': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskArchiveBodySchema,
    response: uiTaskArchiveResponseSchema,
  },
  'task.setupProgress': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiTaskSetupProgressBodySchema,
  },
  'task.refreshRemote': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskRefreshRemoteBodySchema,
    response: uiTaskRefreshRemoteResponseSchema,
  },
  'task.failedCheckLog': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskFailedCheckLogBodySchema,
    response: uiTaskFailedCheckLogResponseSchema,
  },
  'task.deliveryUpdate': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskDeliveryUpdateBodySchema,
    response: uiTaskDeliveryUpdateResponseSchema,
  },
  'task.remoteStatus': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiTaskRemoteStatusBodySchema,
  },
  'chat.create': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatCreateBodySchema,
    response: uiChatCreateResponseSchema,
  },
  'chat.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatListBodySchema,
    response: uiChatListResponseSchema,
  },
  'chat.send': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatSendBodySchema,
    response: emptyObjectSchema,
  },
  'chat.interrupt': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatInterruptBodySchema,
    response: emptyObjectSchema,
  },
  'chat.approve': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatApproveBodySchema,
    response: emptyObjectSchema,
  },
  'chat.answer': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatAnswerBodySchema,
    response: emptyObjectSchema,
  },
  'chat.setModel': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatSetModelBodySchema,
    response: emptyObjectSchema,
  },
  'chat.queueEdit': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatQueueEditBodySchema,
    response: emptyObjectSchema,
  },
  'chat.setMode': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatSetModeBodySchema,
    response: emptyObjectSchema,
  },
  'chat.subscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatSubscribeBodySchema,
    response: uiChatSubscribeResponseSchema,
  },
  'chat.unsubscribe': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatUnsubscribeBodySchema,
    response: emptyObjectSchema,
  },
  'chat.close': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatCloseBodySchema,
    response: emptyObjectSchema,
  },
  'chat.catalog': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatCatalogBodySchema,
    response: uiChatCatalogResponseSchema,
  },
  'chat.blobGet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatBlobGetBodySchema,
    response: uiChatBlobGetResponseSchema,
  },
  'chat.fork': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatForkBodySchema,
    response: uiChatForkResponseSchema,
  },
  'chat.rewindFiles': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatRewindFilesBodySchema,
    response: uiChatRewindFilesResponseSchema,
  },
  'chat.revert': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatRevertBodySchema,
    response: uiChatRevertResponseSchema,
  },
  'chat.compact': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatCompactBodySchema,
    response: emptyObjectSchema,
  },
  'chat.rename': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatRenameBodySchema,
    response: emptyObjectSchema,
  },
  'chat.archive': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatArchiveBodySchema,
    response: emptyObjectSchema,
  },
  'chat.mcp': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatMcpBodySchema,
    response: uiChatMcpResponseSchema,
  },
  'chat.export': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatExportBodySchema,
    response: uiChatExportResponseSchema,
  },
  'chat.diff': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatDiffBodySchema,
    response: uiChatDiffResponseSchema,
  },
  'chat.childHistory': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatChildHistoryBodySchema,
    response: uiChatChildHistoryResponseSchema,
  },
  'chat.history': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatHistoryBodySchema,
    response: uiChatHistoryResponseSchema,
  },
  'chat.stopTask': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatStopTaskBodySchema,
    response: uiChatStopTaskResponseSchema,
  },
  'chat.event': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiChatEventBodySchema,
  },
  'chats.changed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiChatsChangedBodySchema,
  },
  'engines.status': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiEnginesStatusBodySchema,
  },
  'agentConfig.changed': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiAgentConfigChangedBodySchema,
  },
  'agentConfig.deviceStatus': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiAgentConfigDeviceStatusBodySchema,
  },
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
  return parseChannelFrame<UiFrame>('ui', uiOps, text)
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

export {
  projectDeviceSummaryWithoutSystemEngines,
  projectLegacyChatSubscribeResponse,
  projectLegacyDeviceStatusBody,
  projectLegacyDeviceSummary,
  projectLegacyResumeResponse,
  projectLegacyUiEventBody,
  projectResumeResponseWithoutSystemEngines,
  projectUiEnginesStatusBodyWithoutSystemEngines,
  type LegacyDeviceStatusBody,
  type LegacyDeviceSummary,
  type LegacyResumeResponse,
  type LegacyResumedChat,
} from './uiProject.js'
