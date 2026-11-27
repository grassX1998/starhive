import type { z } from 'zod'

import {
  ackBodySchema,
  brokerUpdateBodySchema,
  configAppliedBodySchema,
  configUpdateBodySchema,
  execExitBodySchema,
  execKillBodySchema,
  execOutputBodySchema,
  execStartBodySchema,
  execStartResponseSchema,
  heartbeatBodySchema,
  helloBodySchema,
  helloResponseSchema,
  sessionCreateBodySchema,
  sessionCreateResponseSchema,
  sessionKillBodySchema,
  sessionListBodySchema,
  sessionListResponseSchema,
  termCloseBodySchema,
  termClosedBodySchema,
  termOpenBodySchema,
  termResizeBodySchema,
  updateFailedBodySchema,
  updateProgressBodySchema,
} from './brokerBodies.js'
import {
  fsChangedBodySchema,
  fsDeleteBodySchema,
  fsListBodySchema,
  fsListResponseSchema,
  fsMkdirBodySchema,
  fsReadBodySchema,
  fsReadResponseSchema,
  fsRenameBodySchema,
  fsStatBodySchema,
  fsStatResponseSchema,
  fsUnwatchBodySchema,
  fsWatchBodySchema,
  fsWatchResponseSchema,
  fsWriteAbortBodySchema,
  fsWriteBeginBodySchema,
  fsWriteBeginResponseSchema,
  fsWriteChunkBodySchema,
  fsWriteCommitBodySchema,
  fsWriteCommitResponseSchema,
} from './fs.js'
import {
  gitBranchDeleteBodySchema,
  gitBranchRenameBodySchema,
  gitBranchRenameResponseSchema,
  gitBranchesBodySchema,
  gitBranchesResponseSchema,
  gitCheckoutBodySchema,
  gitCommitBodySchema,
  gitDiffBaseBodySchema,
  gitDiffBaseResponseSchema,
  gitDiffBranchBodySchema,
  gitDiffBranchResponseSchema,
  gitDiscardBodySchema,
  gitMergeCheckBodySchema,
  gitMergeCheckResponseSchema,
  gitStageBodySchema,
  gitStatusBodySchema,
  gitStatusResponseSchema,
  gitUnstageBodySchema,
  gitWorktreeCreateBodySchema,
  gitWorktreeCreateResponseSchema,
  gitWorktreeListBodySchema,
  gitWorktreeListResponseSchema,
  gitWorktreeRemoveBodySchema,
} from './git.js'
import {
  taskArchiveBodySchema,
  taskArchiveResponseSchema,
  taskCancelSetupBodySchema,
  taskCancelSetupResponseSchema,
  taskCreateBodySchema,
  taskCreateResponseSchema,
  taskSetupProgressBodySchema,
} from './task.js'
import {
  clusterNodeCallBodySchema,
  clusterNodeCallResponseSchema,
  clusterProjectsResponseSchema,
  subtaskCreateBodySchema,
  subtaskCreateResponseSchema,
  subtaskDetailBodySchema,
  subtaskDetailResponseSchema,
  subtaskDispatchBodySchema,
  subtaskDispatchResponseSchema,
} from './subtask.js'
import {
  gitFetchBodySchema,
  gitPushBodySchema,
  gitPushResponseSchema,
  gitRemoteInfoBodySchema,
  gitRemoteInfoResponseSchema,
  scmAccountDeleteBodySchema,
  scmAccountListBodySchema,
  scmAccountListResponseSchema,
  scmAccountPutBodySchema,
  scmAccountPutResponseSchema,
  scmAccountTestBodySchema,
  scmAccountTestResponseSchema,
  scmPrCreateBodySchema,
  scmPrCreateResponseSchema,
  scmProjectGetBodySchema,
  scmProjectGetResponseSchema,
  scmProjectPutBodySchema,
  scmProjectPutResponseSchema,
  taskDeliveryUpdateBodySchema,
  taskDeliveryUpdateResponseSchema,
  taskFailedCheckLogBodySchema,
  taskFailedCheckLogResponseSchema,
  taskRefreshRemoteBodySchema,
  taskRefreshRemoteResponseSchema,
  taskRemoteStatusEventSchema,
} from './scm.js'
import {
  agentConfigAppliedBodySchema,
  agentConfigApplyBodySchema,
  agentConfigBlobGetBodySchema,
  agentConfigBlobGetResponseSchema,
  agentConfigModelTestBodySchema,
  agentConfigModelTestResponseSchema,
  agentConfigScanBlobGetBodySchema,
  agentConfigScanBlobGetResponseSchema,
  agentConfigScanBodySchema,
  importScanSchema,
} from './agentConfig.js'
import {
  enginesEnsureBodySchema,
  enginesLoginCancelBodySchema,
  enginesLoginPollBodySchema,
  enginesLoginPollResponseSchema,
  enginesLoginStartBodySchema,
  enginesLoginStartResponseSchema,
  enginesLoginSubmitBodySchema,
  enginesLoginSubmitResponseSchema,
  enginesStatusBodySchema,
  enginesUpdateSystemBodySchema,
} from './engines.js'
import { emptyObjectSchema } from './common.js'
import {
  directorySyncBodySchema,
  nodeWebConfigResponseSchema,
  nodeWebConfigSetBodySchema,
  peerUsageQueryBodySchema,
  peerUsageQueryResponseSchema,
  projectAddResponseSchema,
  projectPathBodySchema,
  projectsChangedBodySchema,
  projectsListResponseSchema,
} from './mesh.js'
import { usageReportBodySchema, usageReportResponseSchema } from './usage.js'
import {
  chatAnswerBodySchema,
  chatApproveAnyBodySchema,
  chatArchiveBodySchema,
  chatBlobGetBodySchema,
  chatBlobGetResponseSchema,
  chatCatalogBodySchema,
  chatCatalogResponseSchema,
  chatChildHistoryBodySchema,
  chatChildHistoryResponseSchema,
  chatCloseBodySchema,
  chatCompactBodySchema,
  chatCreateBodySchema,
  chatCreateResponseSchema,
  chatDiffBodySchema,
  chatDiffResponseSchema,
  chatEventBodySchema,
  chatExportBodySchema,
  chatExportResponseSchema,
  chatForkBodySchema,
  chatForkResponseSchema,
  chatHistoryBodySchema,
  chatHistoryResponseSchema,
  chatInterruptBodySchema,
  chatListBodySchema,
  chatListResponseSchema,
  chatMcpBodySchema,
  chatMcpResponseSchema,
  chatQueueEditBodySchema,
  chatRenameBodySchema,
  chatRevertBodySchema,
  chatRevertResponseSchema,
  chatRewindFilesBodySchema,
  chatRewindFilesResponseSchema,
  chatSendAnyBodySchema,
  chatSetModeBodySchema,
  chatSetModelBodySchema,
  chatSubscribeBodySchema,
  chatSubscribeResponseSchema,
  chatUnsubscribeBodySchema,
} from './chat.js'
import type { ProtocolError } from './errors.js'
import type { FrameId, ParseResult } from './frames.js'
import { parseChannelFrame, parseChannelResponse } from './opChannel.js'

export { brokerConfigParamsSchema, brokerConfigSchema } from './common.js'
export * from './brokerBodies.js'
export * from './fs.js'
export * from './git.js'
export * from './task.js'

export const brokerDirections = ['broker->gateway', 'gateway->broker'] as const

export type BrokerDirection = (typeof brokerDirections)[number]

export type BrokerOpKind = 'req' | 'evt'

export interface BrokerOpDef {
  kind: BrokerOpKind
  direction: BrokerDirection
  body: z.ZodTypeAny
  response?: z.ZodTypeAny
}

/**
 * broker⇄gateway op 全集。direction 表示发起方向：
 * req 的发起方即 direction 左侧；evt 只由 direction 左侧发出。
 */
export const brokerOps = {
  hello: {
    kind: 'req',
    direction: 'broker->gateway',
    body: helloBodySchema,
    response: helloResponseSchema,
  },
  heartbeat: {
    kind: 'req',
    direction: 'broker->gateway',
    body: heartbeatBodySchema,
    response: ackBodySchema,
  },
  'exec.start': {
    kind: 'req',
    direction: 'gateway->broker',
    body: execStartBodySchema,
    response: execStartResponseSchema,
  },
  'exec.kill': {
    kind: 'req',
    direction: 'gateway->broker',
    body: execKillBodySchema,
    response: ackBodySchema,
  },
  'session.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sessionListBodySchema,
    response: sessionListResponseSchema,
  },
  'session.create': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sessionCreateBodySchema,
    response: sessionCreateResponseSchema,
  },
  'session.kill': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sessionKillBodySchema,
    response: ackBodySchema,
  },
  'term.open': {
    kind: 'req',
    direction: 'gateway->broker',
    body: termOpenBodySchema,
    response: ackBodySchema,
  },
  'term.resize': {
    kind: 'req',
    direction: 'gateway->broker',
    body: termResizeBodySchema,
    response: ackBodySchema,
  },
  'term.close': {
    kind: 'req',
    direction: 'gateway->broker',
    body: termCloseBodySchema,
    response: ackBodySchema,
  },
  'broker.update': {
    kind: 'req',
    direction: 'gateway->broker',
    body: brokerUpdateBodySchema,
    response: ackBodySchema,
  },
  'config.update': {
    kind: 'req',
    direction: 'gateway->broker',
    body: configUpdateBodySchema,
    response: ackBodySchema,
  },
  'exec.output': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: execOutputBodySchema,
  },
  'exec.exit': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: execExitBodySchema,
  },
  'term.closed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: termClosedBodySchema,
  },
  'update.progress': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: updateProgressBodySchema,
  },
  'update.failed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: updateFailedBodySchema,
  },
  'config.applied': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: configAppliedBodySchema,
  },
  'fs.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsListBodySchema,
    response: fsListResponseSchema,
  },
  'fs.stat': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsStatBodySchema,
    response: fsStatResponseSchema,
  },
  'fs.read': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsReadBodySchema,
    response: fsReadResponseSchema,
  },
  'fs.writeBegin': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWriteBeginBodySchema,
    response: fsWriteBeginResponseSchema,
  },
  'fs.writeChunk': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWriteChunkBodySchema,
    response: ackBodySchema,
  },
  'fs.writeCommit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWriteCommitBodySchema,
    response: fsWriteCommitResponseSchema,
  },
  'fs.writeAbort': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWriteAbortBodySchema,
    response: ackBodySchema,
  },
  'fs.mkdir': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsMkdirBodySchema,
    response: ackBodySchema,
  },
  'fs.rename': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsRenameBodySchema,
    response: ackBodySchema,
  },
  'fs.delete': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsDeleteBodySchema,
    response: ackBodySchema,
  },
  'fs.watch': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWatchBodySchema,
    response: fsWatchResponseSchema,
  },
  'fs.unwatch': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsUnwatchBodySchema,
    response: ackBodySchema,
  },
  'fs.changed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: fsChangedBodySchema,
  },
  'git.status': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitStatusBodySchema,
    response: gitStatusResponseSchema,
  },
  'git.diffBase': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitDiffBaseBodySchema,
    response: gitDiffBaseResponseSchema,
  },
  'git.stage': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitStageBodySchema,
    response: ackBodySchema,
  },
  'git.unstage': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitUnstageBodySchema,
    response: ackBodySchema,
  },
  'git.discard': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitDiscardBodySchema,
    response: ackBodySchema,
  },
  'git.commit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitCommitBodySchema,
    response: ackBodySchema,
  },
  'git.branches': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitBranchesBodySchema,
    response: gitBranchesResponseSchema,
  },
  'git.checkout': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitCheckoutBodySchema,
    response: ackBodySchema,
  },
  'git.worktreeList': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitWorktreeListBodySchema,
    response: gitWorktreeListResponseSchema,
  },
  'git.worktreeCreate': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitWorktreeCreateBodySchema,
    response: gitWorktreeCreateResponseSchema,
  },
  'git.worktreeRemove': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitWorktreeRemoveBodySchema,
    response: ackBodySchema,
  },
  'git.branchRename': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitBranchRenameBodySchema,
    response: gitBranchRenameResponseSchema,
  },
  'git.branchDelete': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitBranchDeleteBodySchema,
    response: ackBodySchema,
  },
  'git.diffBranch': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitDiffBranchBodySchema,
    response: gitDiffBranchResponseSchema,
  },
  'git.mergeCheck': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitMergeCheckBodySchema,
    response: gitMergeCheckResponseSchema,
  },
  'git.remoteInfo': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitRemoteInfoBodySchema,
    response: gitRemoteInfoResponseSchema,
  },
  'git.fetch': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitFetchBodySchema,
    response: ackBodySchema,
  },
  'git.push': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitPushBodySchema,
    response: gitPushResponseSchema,
  },
  'scm.accountList': {
    kind: 'req',
    direction: 'gateway->broker',
    body: scmAccountListBodySchema,
    response: scmAccountListResponseSchema,
  },
  'scm.accountPut': {
    kind: 'req',
    direction: 'gateway->broker',
    body: scmAccountPutBodySchema,
    response: scmAccountPutResponseSchema,
  },
  'scm.accountDelete': {
    kind: 'req',
    direction: 'gateway->broker',
    body: scmAccountDeleteBodySchema,
    response: ackBodySchema,
  },
  'scm.accountTest': {
    kind: 'req',
    direction: 'gateway->broker',
    body: scmAccountTestBodySchema,
    response: scmAccountTestResponseSchema,
  },
  'scm.projectGet': {
    kind: 'req',
    direction: 'gateway->broker',
    body: scmProjectGetBodySchema,
    response: scmProjectGetResponseSchema,
  },
  'scm.projectPut': {
    kind: 'req',
    direction: 'gateway->broker',
    body: scmProjectPutBodySchema,
    response: scmProjectPutResponseSchema,
  },
  'scm.prCreate': {
    kind: 'req',
    direction: 'gateway->broker',
    body: scmPrCreateBodySchema,
    response: scmPrCreateResponseSchema,
  },
  'task.create': {
    kind: 'req',
    direction: 'gateway->broker',
    body: taskCreateBodySchema,
    response: taskCreateResponseSchema,
  },
  'task.cancelSetup': {
    kind: 'req',
    direction: 'gateway->broker',
    body: taskCancelSetupBodySchema,
    response: taskCancelSetupResponseSchema,
  },
  'task.archive': {
    kind: 'req',
    direction: 'gateway->broker',
    body: taskArchiveBodySchema,
    response: taskArchiveResponseSchema,
  },
  'task.setupProgress': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: taskSetupProgressBodySchema,
  },
  'subtask.create': {
    kind: 'req',
    direction: 'gateway->broker',
    body: subtaskCreateBodySchema,
    response: subtaskCreateResponseSchema,
  },
  'subtask.dispatch': {
    kind: 'req',
    direction: 'gateway->broker',
    body: subtaskDispatchBodySchema,
    response: subtaskDispatchResponseSchema,
  },
  'subtask.detail': {
    kind: 'req',
    direction: 'gateway->broker',
    body: subtaskDetailBodySchema,
    response: subtaskDetailResponseSchema,
  },
  'cluster.projects': {
    kind: 'req',
    direction: 'broker->gateway',
    body: ackBodySchema,
    response: clusterProjectsResponseSchema,
  },
  'cluster.nodeCall': {
    kind: 'req',
    direction: 'broker->gateway',
    body: clusterNodeCallBodySchema,
    response: clusterNodeCallResponseSchema,
  },
  'task.refreshRemote': {
    kind: 'req',
    direction: 'gateway->broker',
    body: taskRefreshRemoteBodySchema,
    response: taskRefreshRemoteResponseSchema,
  },
  'task.failedCheckLog': {
    kind: 'req',
    direction: 'gateway->broker',
    body: taskFailedCheckLogBodySchema,
    response: taskFailedCheckLogResponseSchema,
  },
  'task.deliveryUpdate': {
    kind: 'req',
    direction: 'gateway->broker',
    body: taskDeliveryUpdateBodySchema,
    response: taskDeliveryUpdateResponseSchema,
  },
  'task.remoteStatus': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: taskRemoteStatusEventSchema,
  },
  'chat.create': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatCreateBodySchema,
    response: chatCreateResponseSchema,
  },
  'chat.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatListBodySchema,
    response: chatListResponseSchema,
  },
  'chat.send': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatSendAnyBodySchema,
    response: ackBodySchema,
  },
  'chat.interrupt': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatInterruptBodySchema,
    response: ackBodySchema,
  },
  'chat.approve': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatApproveAnyBodySchema,
    response: ackBodySchema,
  },
  'chat.answer': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatAnswerBodySchema,
    response: ackBodySchema,
  },
  'chat.setModel': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatSetModelBodySchema,
    response: ackBodySchema,
  },
  'chat.queueEdit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatQueueEditBodySchema,
    response: ackBodySchema,
  },
  'chat.setMode': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatSetModeBodySchema,
    response: ackBodySchema,
  },
  'chat.subscribe': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatSubscribeBodySchema,
    response: chatSubscribeResponseSchema,
  },
  'chat.unsubscribe': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatUnsubscribeBodySchema,
    response: ackBodySchema,
  },
  'chat.close': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatCloseBodySchema,
    response: ackBodySchema,
  },
  'chat.catalog': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatCatalogBodySchema,
    response: chatCatalogResponseSchema,
  },
  'chat.blobGet': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatBlobGetBodySchema,
    response: chatBlobGetResponseSchema,
  },
  'chat.fork': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatForkBodySchema,
    response: chatForkResponseSchema,
  },
  'chat.rewindFiles': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatRewindFilesBodySchema,
    response: chatRewindFilesResponseSchema,
  },
  'chat.revert': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatRevertBodySchema,
    response: chatRevertResponseSchema,
  },
  'chat.compact': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatCompactBodySchema,
    response: ackBodySchema,
  },
  'chat.rename': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatRenameBodySchema,
    response: ackBodySchema,
  },
  'chat.archive': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatArchiveBodySchema,
    response: ackBodySchema,
  },
  'chat.mcp': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatMcpBodySchema,
    response: chatMcpResponseSchema,
  },
  'chat.export': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatExportBodySchema,
    response: chatExportResponseSchema,
  },
  'chat.diff': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatDiffBodySchema,
    response: chatDiffResponseSchema,
  },
  'chat.childHistory': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatChildHistoryBodySchema,
    response: chatChildHistoryResponseSchema,
  },
  'chat.history': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatHistoryBodySchema,
    response: chatHistoryResponseSchema,
  },
  'chat.event': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: chatEventBodySchema,
  },
  'engines.ensure': {
    kind: 'req',
    direction: 'gateway->broker',
    body: enginesEnsureBodySchema,
    response: ackBodySchema,
  },
  'engines.updateSystem': {
    kind: 'req',
    direction: 'gateway->broker',
    body: enginesUpdateSystemBodySchema,
    response: ackBodySchema,
  },
  'agentConfig.scan': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigScanBodySchema,
    response: importScanSchema,
  },
  'agentConfig.apply': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigApplyBodySchema,
    response: ackBodySchema,
  },
  'agentConfig.blobGet': {
    kind: 'req',
    direction: 'broker->gateway',
    body: agentConfigBlobGetBodySchema,
    response: agentConfigBlobGetResponseSchema,
  },
  'agentConfig.scanBlobGet': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigScanBlobGetBodySchema,
    response: agentConfigScanBlobGetResponseSchema,
  },
  'agentConfig.modelTest': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigModelTestBodySchema,
    response: agentConfigModelTestResponseSchema,
  },
  'engines.status': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: enginesStatusBodySchema,
  },
  'agentConfig.applied': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: agentConfigAppliedBodySchema,
  },
  'engines.probeAuth': {
    kind: 'req',
    direction: 'gateway->broker',
    body: emptyObjectSchema,
    response: enginesStatusBodySchema,
  },
  'engines.loginStart': {
    kind: 'req',
    direction: 'gateway->broker',
    body: enginesLoginStartBodySchema,
    response: enginesLoginStartResponseSchema,
  },
  'engines.loginPoll': {
    kind: 'req',
    direction: 'gateway->broker',
    body: enginesLoginPollBodySchema,
    response: enginesLoginPollResponseSchema,
  },
  'engines.loginSubmit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: enginesLoginSubmitBodySchema,
    response: enginesLoginSubmitResponseSchema,
  },
  'engines.loginCancel': {
    kind: 'req',
    direction: 'gateway->broker',
    body: enginesLoginCancelBodySchema,
    response: ackBodySchema,
  },
  'usage.report': {
    kind: 'req',
    direction: 'broker->gateway',
    body: usageReportBodySchema,
    response: usageReportResponseSchema,
  },
  'projects.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: emptyObjectSchema,
    response: projectsListResponseSchema,
  },
  'projects.add': {
    kind: 'req',
    direction: 'gateway->broker',
    body: projectPathBodySchema,
    response: projectAddResponseSchema,
  },
  'projects.remove': {
    kind: 'req',
    direction: 'gateway->broker',
    body: projectPathBodySchema,
    response: ackBodySchema,
  },
  'projects.changed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: projectsChangedBodySchema,
  },
  'node.webConfig.get': {
    kind: 'req',
    direction: 'gateway->broker',
    body: emptyObjectSchema,
    response: nodeWebConfigResponseSchema,
  },
  'node.webConfig.set': {
    kind: 'req',
    direction: 'gateway->broker',
    body: nodeWebConfigSetBodySchema,
    response: nodeWebConfigResponseSchema,
  },
  'usage.query': {
    kind: 'req',
    direction: 'gateway->broker',
    body: peerUsageQueryBodySchema,
    response: peerUsageQueryResponseSchema,
  },
  'directory.sync': {
    kind: 'evt',
    direction: 'gateway->broker',
    body: directorySyncBodySchema,
  },
} as const satisfies Record<string, BrokerOpDef>

export type BrokerOp = keyof typeof brokerOps

type BrokerEntry<T extends BrokerOp> = (typeof brokerOps)[T]

export type BrokerReqOp = {
  [K in BrokerOp]: BrokerEntry<K> extends { kind: 'req' } ? K : never
}[BrokerOp]

export type BrokerEvtOp = {
  [K in BrokerOp]: BrokerEntry<K> extends { kind: 'evt' } ? K : never
}[BrokerOp]

export type BrokerReqBodyMap = { [K in BrokerReqOp]: z.infer<BrokerEntry<K>['body']> }

export type BrokerResBodyMap = { [K in BrokerReqOp]: z.infer<BrokerEntry<K>['response']> }

export type BrokerEvtBodyMap = { [K in BrokerEvtOp]: z.infer<BrokerEntry<K>['body']> }

export type BrokerReqBody<T extends BrokerReqOp> = BrokerReqBodyMap[T]

export type BrokerResBody<T extends BrokerReqOp> = BrokerResBodyMap[T]

export type BrokerEvtBody<T extends BrokerEvtOp> = BrokerEvtBodyMap[T]

/** 按 op 分发的请求帧联合；`BrokerRequestFrame<'exec.start'>` 可直接取到 body 类型。 */
export type BrokerRequestFrame<T extends BrokerReqOp = BrokerReqOp> = {
  [K in T]: { t: 'req'; id: FrameId; op: K; body: BrokerReqBodyMap[K] }
}[T]

export type BrokerResponseFrame<T extends BrokerReqOp = BrokerReqOp> = {
  [K in T]:
    | { t: 'res'; id: FrameId; ok: true; body: BrokerResBodyMap[K] }
    | { t: 'res'; id: FrameId; ok: false; error: ProtocolError }
}[T]

export type BrokerEventFrame<T extends BrokerEvtOp = BrokerEvtOp> = {
  [K in T]: { t: 'evt'; op: K; body: BrokerEvtBodyMap[K] }
}[T]

export type BrokerFrame = BrokerRequestFrame | BrokerResponseFrame | BrokerEventFrame

/**
 * 解析 broker⇄gateway 文本帧。
 *
 * - req/evt：op 必须在 brokerOps 中且 kind 与帧类型一致，body 按 op schema 严格校验。
 * - res：信封里没有 op，只能校验信封；body 需在调用方按 pending id 对应 op 后用
 *   parseBrokerResponse(op, text) 校验。
 * - 未知 op、信封/body 多余字段、类型错误一律拒绝（error.code = BAD_REQUEST）。
 */
export function parseBrokerFrame(text: string): ParseResult<BrokerFrame> {
  return parseChannelFrame<BrokerFrame>('broker', brokerOps, text)
}

/**
 * 校验 res 帧的 body：调用方按 id 关联出请求 op 后使用。
 * ok:false 时直接放行（error 已在信封层校验）。
 */
export function parseBrokerResponse<T extends BrokerReqOp>(
  op: T,
  text: string,
): ParseResult<BrokerResponseFrame<T>> {
  return parseChannelResponse<BrokerResponseFrame<T>>(op, brokerOps[op].response, text)
}

/** 便于运行期断言：op 是否属于 broker 协议。 */
export function isBrokerOp(op: string): op is BrokerOp {
  return Object.prototype.hasOwnProperty.call(brokerOps, op)
}

/** 便于运行期断言：请求是否由 origin 一侧发起（req 发起方 / evt 发出方）。 */
export function isBrokerOpFrom(op: BrokerOp, origin: 'broker' | 'gateway'): boolean {
  return brokerOps[op].direction.startsWith(origin)
}
