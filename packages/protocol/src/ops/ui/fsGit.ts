import { emptyObjectSchema, nonEmptyStringSchema } from '../../common.js'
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
  fsWriteBeginBodyObjectSchema,
  fsWriteBeginResponseSchema,
  fsWriteChunkBodySchema,
  fsWriteCommitBodySchema,
  fsWriteCommitResponseSchema,
  validateFsWriteBeginBody,
} from '../../fs.js'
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
} from '../../git.js'
import {
  gitFetchBodySchema,
  gitPushBodySchema,
  gitPushResponseSchema,
  gitRemoteInfoBodySchema,
  gitRemoteInfoResponseSchema,
} from '../../scm.js'
import { withDeviceId } from './helpers.js'

export const uiFsListBodySchema = withDeviceId(fsListBodySchema)
export const uiFsStatBodySchema = withDeviceId(fsStatBodySchema)
export const uiFsReadBodySchema = withDeviceId(fsReadBodySchema)
export const uiFsWriteBeginBodySchema = fsWriteBeginBodyObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .superRefine(validateFsWriteBeginBody)
export const uiFsWriteChunkBodySchema = withDeviceId(fsWriteChunkBodySchema)
export const uiFsWriteCommitBodySchema = withDeviceId(fsWriteCommitBodySchema)
export const uiFsWriteAbortBodySchema = withDeviceId(fsWriteAbortBodySchema)
export const uiFsMkdirBodySchema = withDeviceId(fsMkdirBodySchema)
export const uiFsRenameBodySchema = withDeviceId(fsRenameBodySchema)
export const uiFsDeleteBodySchema = withDeviceId(fsDeleteBodySchema)
export const uiFsWatchBodySchema = withDeviceId(fsWatchBodySchema)
export const uiFsUnwatchBodySchema = withDeviceId(fsUnwatchBodySchema)

/** gateway→browser 的文件变化事件：追加 deviceId 便于多设备路由。 */
export const uiFsChangedBodySchema = withDeviceId(fsChangedBodySchema)

export const uiGitStatusBodySchema = withDeviceId(gitStatusBodySchema)
export const uiGitDiffBaseBodySchema = withDeviceId(gitDiffBaseBodySchema)
export const uiGitStageBodySchema = withDeviceId(gitStageBodySchema)
export const uiGitUnstageBodySchema = withDeviceId(gitUnstageBodySchema)
export const uiGitDiscardBodySchema = withDeviceId(gitDiscardBodySchema)
export const uiGitCommitBodySchema = withDeviceId(gitCommitBodySchema)
export const uiGitBranchesBodySchema = withDeviceId(gitBranchesBodySchema)
export const uiGitCheckoutBodySchema = withDeviceId(gitCheckoutBodySchema)
export const uiGitWorktreeListBodySchema = withDeviceId(gitWorktreeListBodySchema)
export const uiGitWorktreeCreateBodySchema = withDeviceId(gitWorktreeCreateBodySchema)
export const uiGitWorktreeRemoveBodySchema = withDeviceId(gitWorktreeRemoveBodySchema)
export const uiGitBranchRenameBodySchema = withDeviceId(gitBranchRenameBodySchema)
export const uiGitBranchDeleteBodySchema = withDeviceId(gitBranchDeleteBodySchema)
export const uiGitDiffBranchBodySchema = withDeviceId(gitDiffBranchBodySchema)
export const uiGitMergeCheckBodySchema = withDeviceId(gitMergeCheckBodySchema)
export const uiGitRemoteInfoBodySchema = withDeviceId(gitRemoteInfoBodySchema)
export const uiGitFetchBodySchema = withDeviceId(gitFetchBodySchema)
export const uiGitPushBodySchema = withDeviceId(gitPushBodySchema)

/** /ws/ui 文件系统与 Git op 定义。 */
export const uiFsGitOps = {
  'fs.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsListBodySchema,
    response: fsListResponseSchema,
  },
  'fs.stat': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsStatBodySchema,
    response: fsStatResponseSchema,
  },
  'fs.read': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsReadBodySchema,
    response: fsReadResponseSchema,
  },
  'fs.writeBegin': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiFsWriteBeginBodySchema,
    response: fsWriteBeginResponseSchema,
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
    response: fsWriteCommitResponseSchema,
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
    response: fsWatchResponseSchema,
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
    response: gitStatusResponseSchema,
  },
  'git.diffBase': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitDiffBaseBodySchema,
    response: gitDiffBaseResponseSchema,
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
    response: gitBranchesResponseSchema,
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
    response: gitWorktreeListResponseSchema,
  },
  'git.worktreeCreate': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitWorktreeCreateBodySchema,
    response: gitWorktreeCreateResponseSchema,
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
    response: gitBranchRenameResponseSchema,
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
    response: gitDiffBranchResponseSchema,
  },
  'git.mergeCheck': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitMergeCheckBodySchema,
    response: gitMergeCheckResponseSchema,
  },
  'git.remoteInfo': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiGitRemoteInfoBodySchema,
    response: gitRemoteInfoResponseSchema,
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
    response: gitPushResponseSchema,
  },
} as const
