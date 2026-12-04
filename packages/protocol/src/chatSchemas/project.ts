import type {
  ChatApprovalRequestEventV3,
  ChatSnapshotEventV3,
  ChatStreamEvent,
} from './events.js'
import {
  downgradeImageAttachments,
  hasImageAttachment,
  type ChatMessage,
  type ChatSummary,
} from './primitives.js'

// ---------------------------------------------------------------------------
// chat.v3 → v2 / 非 lazy / 非 images 跨版本下行投影（V1）
// ---------------------------------------------------------------------------

/** 投影输入/输出：与 chat.event body 的事件部分同形（chatId/deviceId 由调用方补回）。 */
export interface ChatFramePayload {
  seq: number
  event: ChatStreamEvent
  subscriptionId?: string
}

function unsupportedEventGap(seq: number): ChatStreamEvent {
  return { type: 'gap', fromSeq: seq, toSeq: seq, reason: 'unsupported_event' }
}

function projectMessageToV2(message: ChatMessage): ChatMessage {
  const {
    id: _id,
    clientMessageId: _clientMessageId,
    actions: _actions,
    ...rest
  } = message
  return rest
}

/** 把 ChatSummary 投影成 v2 形状（剥离 v3、tasks.v1 与 scm.v1 新增可选字段）。 */
export function projectChatSummaryToV2(summary: ChatSummary): ChatSummary {
  if (
    summary.archived === undefined &&
    summary.runningSubagents === undefined &&
    summary.runningBgTasks === undefined &&
    summary.kind === undefined &&
    summary.projectPath === undefined &&
    summary.worktree === undefined &&
    summary.archiveReason === undefined &&
    summary.remoteStatus === undefined &&
    summary.parentTask === undefined &&
    summary.subtasks === undefined &&
    summary.orchestrator === undefined &&
    summary.confirmationState === undefined
  ) {
    return summary
  }
  const {
    archived: _archived,
    runningSubagents: _runningSubagents,
    runningBgTasks: _runningBgTasks,
    kind: _kind,
    projectPath: _projectPath,
    worktree: _worktree,
    archiveReason: _archiveReason,
    remoteStatus: _remoteStatus,
    parentTask: _parentTask,
    subtasks: _subtasks,
    orchestrator: _orchestrator,
    confirmationState: _confirmationState,
    ...rest
  } = summary
  return rest
}

function projectApprovalRequestToV2(
  event: ChatApprovalRequestEventV3,
): Extract<ChatStreamEvent, { type: 'approval_req' }> {
  const {
    proposal: _proposal,
    plan: _plan,
    reason: _reason,
    defaultToNo: _defaultToNo,
    ...rest
  } = event
  return rest
}

function projectSnapshotToV2(event: ChatSnapshotEventV3): ChatStreamEvent {
  const {
    todo: _todo,
    plan: _plan,
    usage: _usage,
    queue: _queue,
    model: _model,
    revert: _revert,
    questions: _questions,
    runningTools: _runningTools,
    pending,
    messages,
    ...rest
  } = event
  return {
    ...rest,
    messages: messages.map(projectMessageToV2),
    pending: pending
      .filter(request => request.kind !== 'edit' && request.kind !== 'plan')
      .map(projectApprovalRequestToV2),
  }
}

/**
 * 把一个 chat.v3 事件帧投影成 v2 合法帧（V1）。
 *
 * - 每个不受支持的事件恰好产出一个同 seq 的 `gap{reason:'unsupported_event'}`；
 *   `subscriptionId` 原样保留。
 * - message / tool_call / 普通 approval_req 去掉 v3 字段后照常下发。
 * - edit/plan 审批、question 请求与对应结果投影为 gap；结果按自带持久分类判定，
 *   不依赖该连接是否见过 req。
 * - snapshot 递归投影：messages 去 v3 字段、pending 只留普通审批、新字段删除。
 *
 * 纯函数：不修改输入，返回新对象。
 */
export function projectChatFrameToV2(frame: ChatFramePayload): ChatFramePayload {
  const { seq, event } = frame
  const projected = projectChatEventToV2(seq, event)
  return {
    seq,
    event: projected,
    ...(frame.subscriptionId === undefined ? {} : { subscriptionId: frame.subscriptionId }),
  }
}

function projectChatEventToV2(seq: number, event: ChatStreamEvent): ChatStreamEvent {
  switch (event.type) {
    case 'message':
      return { ...event, message: projectMessageToV2(event.message) }
    case 'tool_call': {
      const {
        kind: _kind,
        parentId: _parentId,
        childRef: _childRef,
        detail: _detail,
        durationMs: _durationMs,
        inputRef: _inputRef,
        outputRef: _outputRef,
        ...rest
      } = event
      return rest
    }
    case 'reasoning_delta': {
      const { blockId: _blockId, ...rest } = event
      return rest
    }
    case 'file_diff': {
      if (event.patchRef === undefined) return event
      const { patchRef: _patchRef, ...rest } = event
      return rest
    }
    case 'approval_req':
      if (event.kind === 'edit' || event.kind === 'plan') return unsupportedEventGap(seq)
      return projectApprovalRequestToV2(event)
    case 'approval_res': {
      if (event.requestKind === 'edit' || event.requestKind === 'plan') {
        return unsupportedEventGap(seq)
      }
      const { requestKind: _requestKind, ...rest } = event
      return rest
    }
    case 'snapshot':
      return projectSnapshotToV2(event)
    case 'text_delta':
    case 'turn_state':
    case 'mode_changed':
    case 'gap':
    case 'error':
      return event
    // chat.v3 / chat.lazy.v1 新增事件：v2 端不认识，逐个投影为 gap。
    case 'reasoning_start':
    case 'reasoning_end':
    case 'tool_output':
    case 'question_req':
    case 'question_res':
    case 'queue':
    case 'todo':
    case 'plan_state':
    case 'usage':
    case 'compaction':
    case 'catalog_changed':
    case 'revert_state':
    case 'notice':
    case 'model_changed':
      return unsupportedEventGap(seq)
  }
}

/**
 * 未协商 `chat.lazy.v1`（但已协商 `chat.v3`）的对端投影：
 * 去掉 `reasoning_end.textRef`、`file_diff.patchRef`、`tool_call.inputRef`，
 * `reasoning_start` 转为同 seq 的 `gap{reason:'unsupported_event'}`。
 */
export function projectChatEventWithoutLazy(seq: number, event: ChatStreamEvent): ChatStreamEvent {
  switch (event.type) {
    case 'reasoning_start':
      return unsupportedEventGap(seq)
    case 'reasoning_end': {
      if (event.textRef === undefined) return event
      const { textRef: _textRef, ...rest } = event
      return rest
    }
    case 'file_diff': {
      if (event.patchRef === undefined) return event
      const { patchRef: _patchRef, ...rest } = event
      return rest
    }
    case 'tool_call': {
      if (event.inputRef === undefined) return event
      const { inputRef: _inputRef, ...rest } = event
      return rest
    }
    case 'snapshot': {
      const v3 = event as ChatSnapshotEventV3
      if (v3.runningTools === undefined || !v3.runningTools.some(tool => tool.inputRef !== undefined)) {
        return event
      }
      return {
        ...v3,
        runningTools: v3.runningTools.map(tool => {
          if (tool.inputRef === undefined) return tool
          const { inputRef: _inputRef, ...rest } = tool
          return rest
        }),
      }
    }
    default:
      return event
  }
}

/** 未协商 `chat.lazy.v1` 的帧级投影，保留 `seq` 与可选 `subscriptionId`。 */
export function projectChatFrameWithoutLazy(frame: ChatFramePayload): ChatFramePayload {
  const projected = projectChatEventWithoutLazy(frame.seq, frame.event)
  if (projected === frame.event) return frame
  return {
    seq: frame.seq,
    event: projected,
    ...(frame.subscriptionId === undefined ? {} : { subscriptionId: frame.subscriptionId }),
  }
}

function downgradeMessageImages(message: ChatMessage): ChatMessage {
  if (message.attachments === undefined || !hasImageAttachment(message.attachments)) return message
  return { ...message, attachments: downgradeImageAttachments(message.attachments) }
}

/**
 * 给未协商 `chat.images.v1` 的对端（旧 gateway / 旧 Web）降级事件：message 与 snapshot
 * 里的图片附件改为 file 附件。无图片时原样返回同一对象。
 */
export function downgradeChatEventImages(event: ChatStreamEvent): ChatStreamEvent {
  if (event.type === 'message') {
    const message = downgradeMessageImages(event.message)
    return message === event.message ? event : { ...event, message }
  }
  if (event.type === 'snapshot') {
    let changed = false
    const messages = event.messages.map(message => {
      const next = downgradeMessageImages(message)
      if (next !== message) changed = true
      return next
    })
    return changed ? { ...event, messages } : event
  }
  return event
}
