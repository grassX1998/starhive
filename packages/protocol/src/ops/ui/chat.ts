import { z } from 'zod'

import {
  chatAnswerAnswersBodyObjectSchema,
  chatAnswerCancelBodyObjectSchema,
  chatApprovalBatchGetBodySchema,
  chatApprovalBatchGetResponseSchema,
  chatApprovalPolicyGetBodySchema,
  chatApprovalPolicyResponseSchema,
  chatApprovalPolicySetBodyObjectSchema,
  chatApproveBatchBodySchema,
  chatApproveBatchResponseSchema,
  chatApproveBodySchema,
  chatApproveV3BodyObjectSchema,
  chatArchiveBodySchema,
  chatBlobGetBodySchema,
  chatBlobGetResponseSchema,
  chatCatalogBodySchema,
  chatCatalogResponseSchema,
  chatChildHistoryBodySchema,
  chatChildHistoryResponseSchema,
  chatCloseBodySchema,
  chatCompactBodySchema,
  chatCreateBodyForUiObjectSchema,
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
  chatMcpBodyObjectSchema,
  chatMcpResponseSchema,
  chatMuteStallBodySchema,
  chatMuteStallResponseSchema,
  chatQueueEditBodyObjectSchema,
  chatRenameBodySchema,
  chatRestartEngineBodySchema,
  chatRestartEngineResponseSchema,
  chatRevertBodySchema,
  chatRevertResponseSchema,
  chatRewindFilesBodySchema,
  chatRewindFilesResponseSchema,
  chatSendBodyObjectSchema,
  chatSendV3BodySchema,
  chatSetModeBodySchema,
  chatSetModelBodySchema,
  chatStopTaskBodySchema,
  chatStopTaskResponseSchema,
  chatSubscribeBodySchema,
  chatSubscribeResponseSchema,
  chatUnsubscribeBodySchema,
  validateChatAnswerAnswers,
  validateChatApprovalPolicySetBody,
  validateChatApproveV3Body,
  validateChatEngineMode,
  validateChatMcpBody,
  validateChatQueueEditBody,
  validateChatSendBody,
} from '../../chat.js'
import { emptyObjectSchema, nonEmptyStringSchema } from '../../common.js'
import { withDeviceId, withDeviceIdChat } from './helpers.js'

export const uiChatCreateBodySchema = chatCreateBodyForUiObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .omit({ clientProto: true })
  .superRefine(validateChatEngineMode)

export const uiChatListBodySchema = withDeviceIdChat(chatListBodySchema)

/**
 * chat.send / chat.approve 的 UI 联合：v2 形状原样接受，v3 形状由 gateway 按
 * 本连接的 chat.v3 协商结果附 clientProto 后转发。浏览器不得自带 clientProto。
 */
export const uiChatSendBodySchema = z.union([
  chatSendBodyObjectSchema
    .extend({ deviceId: nonEmptyStringSchema })
    .omit({ clientProto: true })
    .superRefine(validateChatSendBody),
  chatSendV3BodySchema.extend({ deviceId: nonEmptyStringSchema }).omit({ clientProto: true }),
])

export const uiChatInterruptBodySchema = withDeviceIdChat(chatInterruptBodySchema)

export const uiChatApproveBodySchema = z.union([
  chatApproveBodySchema.extend({ deviceId: nonEmptyStringSchema }).omit({ clientProto: true }),
  chatApproveV3BodyObjectSchema
    .extend({ deviceId: nonEmptyStringSchema })
    .omit({ clientProto: true })
    .superRefine(validateChatApproveV3Body),
])

export const uiChatSetModeBodySchema = withDeviceIdChat(chatSetModeBodySchema)
export const uiChatSubscribeBodySchema = withDeviceIdChat(chatSubscribeBodySchema)
export const uiChatUnsubscribeBodySchema = withDeviceIdChat(chatUnsubscribeBodySchema)
export const uiChatCloseBodySchema = withDeviceIdChat(chatCloseBodySchema)

/** chat.v3 第二批：问题回答、模型切换、队列编辑。浏览器必须协商 chat.v3。 */
export const uiChatAnswerBodySchema = z.union([
  chatAnswerAnswersBodyObjectSchema
    .extend({ deviceId: nonEmptyStringSchema })
    .omit({ clientProto: true })
    .superRefine(validateChatAnswerAnswers),
  chatAnswerCancelBodyObjectSchema
    .extend({ deviceId: nonEmptyStringSchema })
    .omit({ clientProto: true }),
])

export const uiChatSetModelBodySchema = withDeviceIdChat(chatSetModelBodySchema)

export const uiChatQueueEditBodySchema = chatQueueEditBodyObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .omit({ clientProto: true })
  .superRefine(validateChatQueueEditBody)

/**
 * chat.v3 第一批：只读目录与 blob 读取。浏览器必须协商 chat.v3；
 * gateway 在转发前按连接协商结果校验并附 clientProto。
 */
export const uiChatCatalogBodySchema = withDeviceIdChat(chatCatalogBodySchema)
export const uiChatBlobGetBodySchema = withDeviceIdChat(chatBlobGetBodySchema)

/** chat.v3 第三批：会话操作、MCP 控制、导出、diff 与子会话历史。浏览器必须协商 chat.v3。 */
export const uiChatForkBodySchema = withDeviceIdChat(chatForkBodySchema)
export const uiChatRewindFilesBodySchema = withDeviceIdChat(chatRewindFilesBodySchema)
export const uiChatRevertBodySchema = withDeviceIdChat(chatRevertBodySchema)
export const uiChatCompactBodySchema = withDeviceIdChat(chatCompactBodySchema)
export const uiChatRenameBodySchema = withDeviceIdChat(chatRenameBodySchema)
export const uiChatArchiveBodySchema = withDeviceIdChat(chatArchiveBodySchema)

export const uiChatMcpBodySchema = chatMcpBodyObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .omit({ clientProto: true })
  .superRefine(validateChatMcpBody)

export const uiChatExportBodySchema = withDeviceIdChat(chatExportBodySchema)
export const uiChatDiffBodySchema = withDeviceIdChat(chatDiffBodySchema)
export const uiChatChildHistoryBodySchema = withDeviceIdChat(chatChildHistoryBodySchema)
export const uiChatHistoryBodySchema = withDeviceIdChat(chatHistoryBodySchema)
export const uiChatStopTaskBodySchema = withDeviceIdChat(chatStopTaskBodySchema)
export const uiChatMuteStallBodySchema = withDeviceIdChat(chatMuteStallBodySchema)
export const uiChatRestartEngineBodySchema = withDeviceIdChat(chatRestartEngineBodySchema)
export const uiChatApprovalBatchGetBodySchema = withDeviceIdChat(chatApprovalBatchGetBodySchema)
export const uiChatApproveBatchBodySchema = withDeviceIdChat(chatApproveBatchBodySchema)
export const uiChatApprovalPolicyGetBodySchema = withDeviceIdChat(chatApprovalPolicyGetBodySchema)
export const uiChatApprovalPolicySetBodySchema = chatApprovalPolicySetBodyObjectSchema
  .extend({ deviceId: nonEmptyStringSchema })
  .omit({ clientProto: true })
  .superRefine(validateChatApprovalPolicySetBody)

/**
 * gateway→browser 的对话事件：追加 deviceId。subscriptionId 已由共享
 * chatEventBodySchema 定义（定向回放帧必带，实时帧不带）。
 * 交付顺序：订阅回执 → snapshot（如有）→ 连续回放直到 replayTo → 实时帧（seq > replayTo）。
 * 订阅窗口在收到回执前收到的实时帧按 seq 暂存，回放完成后合并。
 */
export const uiChatEventBodySchema = withDeviceId(chatEventBodySchema)

/** 对话列表有变化（新建、关闭、模式或标题改变）：提示 web 重新拉取 chat.list。 */
export const uiChatsChangedBodySchema = z.object({ deviceId: nonEmptyStringSchema }).strict()

/** /ws/ui 对话（chat.v2 / chat.v3）op 定义。 */
export const uiChatOps = {
  'chat.create': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatCreateBodySchema,
    response: chatCreateResponseSchema,
  },
  'chat.list': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatListBodySchema,
    response: chatListResponseSchema,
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
    response: chatSubscribeResponseSchema,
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
    response: chatCatalogResponseSchema,
  },
  'chat.blobGet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatBlobGetBodySchema,
    response: chatBlobGetResponseSchema,
  },
  'chat.fork': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatForkBodySchema,
    response: chatForkResponseSchema,
  },
  'chat.rewindFiles': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatRewindFilesBodySchema,
    response: chatRewindFilesResponseSchema,
  },
  'chat.revert': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatRevertBodySchema,
    response: chatRevertResponseSchema,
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
    response: chatMcpResponseSchema,
  },
  'chat.export': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatExportBodySchema,
    response: chatExportResponseSchema,
  },
  'chat.diff': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatDiffBodySchema,
    response: chatDiffResponseSchema,
  },
  'chat.childHistory': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatChildHistoryBodySchema,
    response: chatChildHistoryResponseSchema,
  },
  'chat.history': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatHistoryBodySchema,
    response: chatHistoryResponseSchema,
  },
  'chat.stopTask': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatStopTaskBodySchema,
    response: chatStopTaskResponseSchema,
  },
  'chat.muteStall': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatMuteStallBodySchema,
    response: chatMuteStallResponseSchema,
  },
  'chat.restartEngine': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatRestartEngineBodySchema,
    response: chatRestartEngineResponseSchema,
  },
  'chat.approvalBatchGet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatApprovalBatchGetBodySchema,
    response: chatApprovalBatchGetResponseSchema,
  },
  'chat.approveBatch': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatApproveBatchBodySchema,
    response: chatApproveBatchResponseSchema,
  },
  'chat.approvalPolicyGet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatApprovalPolicyGetBodySchema,
    response: chatApprovalPolicyResponseSchema,
  },
  'chat.approvalPolicySet': {
    kind: 'req',
    direction: 'browser->gateway',
    body: uiChatApprovalPolicySetBodySchema,
    response: chatApprovalPolicyResponseSchema,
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
} as const
