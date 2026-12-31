import { validateChatEngineMode } from '../../chat.js'
import { emptyObjectSchema, nonEmptyStringSchema } from '../../common.js'
import {
  taskReviewGetBodySchema,
  taskReviewGetResponseSchema,
  taskReviewRunBodySchema,
  taskReviewRunResponseSchema,
} from '../../codeReview.js'
import {
  missionControlBodySchema,
  missionControlResponseSchema,
  missionCreateBodySchema,
  missionCreateResponseSchema,
  missionGetBodySchema,
  missionGetResponseSchema,
  missionListBodySchema,
  missionListResponseSchema,
  missionUpdateStagesBodySchema,
  missionUpdateStagesResponseSchema,
} from '../../missionRpc.js'
import {
  scmAccountDeleteBodySchema,
  scmAccountListBodySchema,
  scmAccountListResponseSchema,
  scmAccountPutBodySchema,
  scmAccountPutResponseSchema,
  scmAccountTestBodySchema,
  scmAccountTestResponseSchema,
  scmNodeDeliveryGetBodySchema,
  scmNodeDeliveryGetResponseSchema,
  scmNodeDeliveryPutBodySchema,
  scmNodeDeliveryPutResponseSchema,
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
} from '../../scm.js'
import {
  taskArchiveBodySchema,
  taskArchiveResponseSchema,
  taskCancelSetupBodySchema,
  taskCancelSetupResponseSchema,
  taskCreateBodyObjectSchema,
  taskCreateResponseSchema,
  taskExecuteStagingDraftsBodySchema,
  taskExecuteStagingDraftsResponseSchema,
  taskPromoteWorkspaceBodySchema,
  taskPromoteWorkspaceResponseSchema,
  taskRespondPromotionBodySchema,
  taskRespondPromotionResponseSchema,
  taskReopenBodySchema,
  taskReopenResponseSchema,
  taskSetIntentBodySchema,
  taskSetIntentResponseSchema,
  taskSetRecyclePolicyBodySchema,
  taskSetRecyclePolicyResponseSchema,
  taskSetupProgressBodySchema,
} from '../../task.js'
import {
  projectGitInitBodySchema,
  projectGitInitResponseSchema,
  projectInspectBodySchema,
  projectInspectResponseSchema,
  taskApplyCopyBodySchema,
  taskApplyCopyResponseSchema,
  taskDiffBodySchema,
  taskDiffResponseSchema,
  taskMergeLocalBodySchema,
  taskMergeLocalResponseSchema,
  taskNonGitDiffBodySchema,
  taskNonGitDiffResponseSchema,
  taskRollbackBodySchema,
  taskRollbackResponseSchema,
} from '../../taskWorkspace.js'
import { withDeviceId, withDeviceIdChat } from './helpers.js'

export const uiScmAccountListBodySchema = withDeviceId(scmAccountListBodySchema)
export const uiScmAccountPutBodySchema = withDeviceId(scmAccountPutBodySchema)
export const uiScmAccountDeleteBodySchema = withDeviceId(scmAccountDeleteBodySchema)
export const uiScmAccountTestBodySchema = withDeviceId(scmAccountTestBodySchema)
export const uiScmProjectGetBodySchema = withDeviceId(scmProjectGetBodySchema)
export const uiScmProjectPutBodySchema = withDeviceId(scmProjectPutBodySchema)
export const uiScmNodeDeliveryGetBodySchema = withDeviceId(scmNodeDeliveryGetBodySchema)
export const uiScmNodeDeliveryPutBodySchema = withDeviceId(scmNodeDeliveryPutBodySchema)
export const uiScmPrCreateBodySchema = withDeviceIdChat(scmPrCreateBodySchema)

export const uiTaskCreateBodySchema = taskCreateBodyObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .omit({ clientProto: true })
  .superRefine(validateChatEngineMode)

export const uiTaskCancelSetupBodySchema = withDeviceId(taskCancelSetupBodySchema)
export const uiTaskArchiveBodySchema = withDeviceIdChat(taskArchiveBodySchema)
export const uiTaskReopenBodySchema = withDeviceIdChat(taskReopenBodySchema)
export const uiTaskSetIntentBodySchema = withDeviceIdChat(taskSetIntentBodySchema)
export const uiTaskSetRecyclePolicyBodySchema = withDeviceIdChat(taskSetRecyclePolicyBodySchema)
export const uiTaskPromoteWorkspaceBodySchema = withDeviceIdChat(taskPromoteWorkspaceBodySchema)
export const uiTaskRespondPromotionBodySchema = withDeviceIdChat(taskRespondPromotionBodySchema)
export const uiTaskExecuteStagingDraftsBodySchema = withDeviceIdChat(taskExecuteStagingDraftsBodySchema)
export const uiTaskSetupProgressBodySchema = withDeviceId(taskSetupProgressBodySchema)
export const uiTaskRefreshRemoteBodySchema = withDeviceId(taskRefreshRemoteBodySchema)
export const uiTaskFailedCheckLogBodySchema = withDeviceId(taskFailedCheckLogBodySchema)
export const uiTaskDeliveryUpdateBodySchema = withDeviceId(taskDeliveryUpdateBodySchema)
export const uiTaskRemoteStatusBodySchema = withDeviceId(taskRemoteStatusEventSchema)
export const uiProjectInspectBodySchema = withDeviceId(projectInspectBodySchema)
export const uiProjectGitInitBodySchema = withDeviceId(projectGitInitBodySchema)
export const uiTaskMergeLocalBodySchema = withDeviceId(taskMergeLocalBodySchema)
export const uiTaskDiffBodySchema = withDeviceId(taskDiffBodySchema)
export const uiTaskNonGitDiffBodySchema = withDeviceId(taskNonGitDiffBodySchema)
export const uiTaskRollbackBodySchema = withDeviceId(taskRollbackBodySchema)
export const uiTaskApplyCopyBodySchema = withDeviceId(taskApplyCopyBodySchema)
export const uiTaskReviewRunBodySchema = withDeviceId(taskReviewRunBodySchema)
export const uiTaskReviewGetBodySchema = withDeviceId(taskReviewGetBodySchema)
export const uiMissionCreateBodySchema = withDeviceId(missionCreateBodySchema)
export const uiMissionGetBodySchema = withDeviceId(missionGetBodySchema)
export const uiMissionListBodySchema = withDeviceId(missionListBodySchema)
export const uiMissionControlBodySchema = withDeviceId(missionControlBodySchema)
export const uiMissionUpdateStagesBodySchema = withDeviceId(missionUpdateStagesBodySchema)

/** /ws/ui SCM 与并行 Task op 定义。 */
export const uiTasksScmOps = {
  'scm.accountList': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmAccountListBodySchema,
    response: scmAccountListResponseSchema,
  },
  'scm.accountPut': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmAccountPutBodySchema,
    response: scmAccountPutResponseSchema,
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
    response: scmAccountTestResponseSchema,
  },
  'scm.projectGet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmProjectGetBodySchema,
    response: scmProjectGetResponseSchema,
  },
  'scm.projectPut': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmProjectPutBodySchema,
    response: scmProjectPutResponseSchema,
  },
  'scm.nodeDeliveryGet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmNodeDeliveryGetBodySchema,
    response: scmNodeDeliveryGetResponseSchema,
  },
  'scm.nodeDeliveryPut': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmNodeDeliveryPutBodySchema,
    response: scmNodeDeliveryPutResponseSchema,
  },
  'scm.prCreate': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiScmPrCreateBodySchema,
    response: scmPrCreateResponseSchema,
  },
  'task.create': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskCreateBodySchema,
    response: taskCreateResponseSchema,
  },
  'task.cancelSetup': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskCancelSetupBodySchema,
    response: taskCancelSetupResponseSchema,
  },
  'task.archive': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskArchiveBodySchema,
    response: taskArchiveResponseSchema,
  },
  'task.reopen': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskReopenBodySchema,
    response: taskReopenResponseSchema,
  },
  'task.setIntent': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskSetIntentBodySchema,
    response: taskSetIntentResponseSchema,
  },
  'task.setRecyclePolicy': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskSetRecyclePolicyBodySchema,
    response: taskSetRecyclePolicyResponseSchema,
  },
  'task.promoteWorkspace': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskPromoteWorkspaceBodySchema,
    response: taskPromoteWorkspaceResponseSchema,
  },
  'task.respondPromotion': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskRespondPromotionBodySchema,
    response: taskRespondPromotionResponseSchema,
  },
  'task.executeStagingDrafts': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskExecuteStagingDraftsBodySchema,
    response: taskExecuteStagingDraftsResponseSchema,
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
    response: taskRefreshRemoteResponseSchema,
  },
  'task.failedCheckLog': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskFailedCheckLogBodySchema,
    response: taskFailedCheckLogResponseSchema,
  },
  'task.deliveryUpdate': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskDeliveryUpdateBodySchema,
    response: taskDeliveryUpdateResponseSchema,
  },
  'task.remoteStatus': {
    kind: 'evt',
    direction: 'gateway->browser',
    body: uiTaskRemoteStatusBodySchema,
  },
  'project.inspect': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiProjectInspectBodySchema,
    response: projectInspectResponseSchema,
  },
  'project.gitInit': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiProjectGitInitBodySchema,
    response: projectGitInitResponseSchema,
  },
  'task.mergeLocal': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskMergeLocalBodySchema,
    response: taskMergeLocalResponseSchema,
  },
  'task.diff': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskDiffBodySchema,
    response: taskDiffResponseSchema,
  },
  'task.nonGitDiff': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskNonGitDiffBodySchema,
    response: taskNonGitDiffResponseSchema,
  },
  'task.rollback': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskRollbackBodySchema,
    response: taskRollbackResponseSchema,
  },
  'task.applyCopy': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskApplyCopyBodySchema,
    response: taskApplyCopyResponseSchema,
  },
  'task.reviewRun': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskReviewRunBodySchema,
    response: taskReviewRunResponseSchema,
  },
  'task.reviewGet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiTaskReviewGetBodySchema,
    response: taskReviewGetResponseSchema,
  },
  'mission.create': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiMissionCreateBodySchema,
    response: missionCreateResponseSchema,
  },
  'mission.get': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiMissionGetBodySchema,
    response: missionGetResponseSchema,
  },
  'mission.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiMissionListBodySchema,
    response: missionListResponseSchema,
  },
  'mission.control': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiMissionControlBodySchema,
    response: missionControlResponseSchema,
  },
  'mission.updateStages': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiMissionUpdateStagesBodySchema,
    response: missionUpdateStagesResponseSchema,
  },
} as const
