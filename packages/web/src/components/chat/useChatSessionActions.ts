import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatCatalogResponse,
  ChatMessageAction,
  ChatMode,
  ChatSendV3Input,
} from '@starhive/protocol'
import { useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'

import { ConnectionError } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import type { ChatAction, ChatState, ChatUserItem } from '../../state/chatStore'
import { newClientMessageId, type ComposerSendOptions } from './ChatComposer'
import type { ChatCatalogStatus } from './ChatView'
import type { PlanDecision } from './PlanCard'
import type { ProposalDecision } from './ProposalCard'

export interface UseChatSessionActionsOptions {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  state: ChatState
  dispatch: Dispatch<ChatAction>
  lastSeq: MutableRefObject<number>
  catalogStatus: ChatCatalogStatus
  v3Ready?: boolean
  setCatalog: Dispatch<SetStateAction<ChatCatalogResponse | null>>
  loadCatalog: () => void
  attachments: readonly ChatAttachment[]
  onClearAttachments: () => void
  images: {
    uploading: boolean
    attachments: readonly ChatAttachment[]
    clear: () => void
  }
  onNotice: (message: string) => void
  onPrefill?: (text: string) => void
  onSelectChat?: (chatId: string, restoredInput?: string) => void
}

/** 对话交互与控制操作：发送、审批/问题/提案/计划决策、消息动作、模型/模式/队列/导出。 */
export function useChatSessionActions(opts: UseChatSessionActionsOptions) {
  const {
    connection,
    deviceId,
    chatId,
    state,
    dispatch,
    lastSeq,
    catalogStatus,
    v3Ready = catalogStatus === 'ready',
    setCatalog,
    loadCatalog,
    attachments: propAttachments,
    onClearAttachments,
    images,
    onNotice,
    onPrefill,
    onSelectChat,
  } = opts

  const [submittingApproval, setSubmittingApproval] = useState<string | null>(null)
  const [submittingQuestion, setSubmittingQuestion] = useState<string | null>(null)
  const [submittingProposal, setSubmittingProposal] = useState<string | null>(null)
  const [submittingPlan, setSubmittingPlan] = useState<string | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [mutingStall, setMutingStall] = useState(false)
  const [restartingEngine, setRestartingEngine] = useState(false)
  const [rewindFailedFiles, setRewindFailedFiles] = useState<string[]>([])

  const send = (text: string): void => {
    if (connection === null) return
    if (images.uploading) {
      onNotice(CHAT_UI.imageWaitUpload)
      return
    }
    const imageAttachments = images.attachments
    const attachments = [...propAttachments, ...imageAttachments]
    if (text === '' && imageAttachments.length === 0) return
    const localMessageId = newClientMessageId()
    dispatch({
      type: 'send',
      text,
      at: new Date().toISOString(),
      clientMessageId: localMessageId,
      ...(attachments.length > 0 ? { attachments } : {}),
    })
    onClearAttachments()
    images.clear()
    void connection.sendChat(deviceId, chatId, text, attachments).catch((error: unknown) => {
      dispatch({ type: 'rollback-send', clientMessageId: localMessageId })
      if (error instanceof ConnectionError && error.code === 'CHAT_BUSY') {
        dispatch({ type: 'local-notice', tone: 'warn', text: CHAT_UI.sendBusy })
        onNotice(CHAT_UI.sendBusy)
        void connection.subscribeChat(deviceId, chatId, lastSeq.current).catch(() => undefined)
        return
      }
      const message =
        imageAttachments.length > 0 &&
        error instanceof ConnectionError &&
        error.code === 'UNSUPPORTED_BY_DEVICE'
          ? CHAT_UI.imageUnsupportedDevice
          : CHAT_UI.sendFailed
      dispatch({ type: 'local-notice', tone: 'error', text: message })
      onNotice(message)
    })
  }

  const sendV3 = async (
    input: ChatSendV3Input,
    options: ComposerSendOptions,
  ): Promise<boolean> => {
    if (connection === null) return false
    if (images.uploading) {
      onNotice(CHAT_UI.imageWaitUpload)
      return false
    }
    const imageAttachments = images.attachments
    const attachments = [...propAttachments, ...imageAttachments]
    if (
      input.kind === 'prompt' &&
      input.text === '' &&
      imageAttachments.length === 0 &&
      (input.mentions?.length ?? 0) === 0
    ) {
      return false
    }
    const clientMessageId = newClientMessageId()
    const promptInput: ChatSendV3Input =
      input.kind === 'prompt' && attachments.length > 0 ? { ...input, attachments } : input
    const optimisticDispatched = options.delivery === undefined && promptInput.kind === 'prompt'
    if (optimisticDispatched) {
      dispatch({
        type: 'send',
        text: promptInput.text,
        at: new Date().toISOString(),
        clientMessageId,
        ...(attachments.length > 0 ? { attachments } : {}),
      })
    }
    try {
      await connection.sendChatV3(deviceId, chatId, {
        clientMessageId,
        input: promptInput,
        ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
        ...(state.revert?.staged === true ? { revertVersion: state.revert.version } : {}),
      })
      onClearAttachments()
      images.clear()
      if (options.delivery === 'queue') onNotice(CHAT_UI.sendQueued)
      if (options.delivery === 'steer') onNotice(CHAT_UI.sendSteerQueued)
      if (options.delivery === 'interrupt') onNotice(CHAT_UI.sendNowStarted)
      return true
    } catch (error: unknown) {
      if (optimisticDispatched) {
        dispatch({ type: 'rollback-send', clientMessageId })
      }
      if (error instanceof ConnectionError && error.code === 'CHAT_BUSY') {
        dispatch({ type: 'local-notice', tone: 'warn', text: CHAT_UI.sendBusy })
        onNotice(CHAT_UI.sendBusy)
        void connection.subscribeChat(deviceId, chatId, lastSeq.current).catch(() => undefined)
        return false
      }
      if (error instanceof ConnectionError && error.code === 'REVERT_STAGED') {
        dispatch({ type: 'local-notice', tone: 'warn', text: CHAT_UI.revertStagedError })
        onNotice(CHAT_UI.revertStagedError)
        void connection.subscribeChat(deviceId, chatId, lastSeq.current).catch(() => undefined)
        return false
      }
      dispatch({ type: 'local-notice', tone: 'error', text: CHAT_UI.sendFailed })
      onNotice(CHAT_UI.sendFailed)
      return false
    }
  }

  /** 按原用户消息的文本与附件独立重发，不读取也不清空输入框待发附件。 */
  const retryMessage = async (item: ChatUserItem): Promise<boolean> => {
    if (connection === null) return false
    const attachments = item.attachments ?? []
    if (item.text.trim().length === 0 && attachments.length === 0) return false
    const clientMessageId = newClientMessageId()
    dispatch({
      type: 'send',
      text: item.text,
      at: new Date().toISOString(),
      clientMessageId,
      ...(attachments.length > 0 ? { attachments } : {}),
    })
    try {
      if (v3Ready) {
        const promptInput: ChatSendV3Input =
          attachments.length > 0
            ? { kind: 'prompt', text: item.text, attachments }
            : { kind: 'prompt', text: item.text }
        await connection.sendChatV3(deviceId, chatId, {
          clientMessageId,
          input: promptInput,
          ...(state.revert?.staged === true ? { revertVersion: state.revert.version } : {}),
        })
      } else {
        await connection.sendChat(deviceId, chatId, item.text, attachments)
      }
      return true
    } catch (error: unknown) {
      dispatch({ type: 'rollback-send', clientMessageId })
      if (error instanceof ConnectionError && error.code === 'CHAT_BUSY') {
        dispatch({ type: 'local-notice', tone: 'warn', text: CHAT_UI.sendBusy })
        onNotice(CHAT_UI.sendBusy)
        void connection.subscribeChat(deviceId, chatId, lastSeq.current).catch(() => undefined)
        return false
      }
      if (error instanceof ConnectionError && error.code === 'REVERT_STAGED') {
        dispatch({ type: 'local-notice', tone: 'warn', text: CHAT_UI.revertStagedError })
        onNotice(CHAT_UI.revertStagedError)
        void connection.subscribeChat(deviceId, chatId, lastSeq.current).catch(() => undefined)
        return false
      }
      dispatch({ type: 'local-notice', tone: 'error', text: CHAT_UI.sendFailed })
      onNotice(CHAT_UI.sendFailed)
      return false
    }
  }

  const refreshAfterStale = (): void => {
    if (connection === null) return
    onNotice(CHAT_UI.approvalStale)
    void connection.subscribeChat(deviceId, chatId, lastSeq.current).catch(() => undefined)
    loadCatalog()
  }

  const answerQuestion = (requestId: string, answers: Record<string, string[]>): void => {
    if (connection === null) return
    setSubmittingQuestion(requestId)
    void connection
      .chatAnswer(deviceId, chatId, requestId, { answers })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingQuestion(null))
  }

  const cancelQuestion = (requestId: string): void => {
    if (connection === null) return
    setSubmittingQuestion(requestId)
    void connection
      .chatAnswer(deviceId, chatId, requestId, { cancel: true })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingQuestion(null))
  }

  const decideProposal = (requestId: string, decision: ProposalDecision): void => {
    if (connection === null) return
    setSubmittingProposal(requestId)
    void connection
      .approveChat(deviceId, chatId, requestId, decision.decision, {
        ...(decision.proposalId === undefined ? {} : { proposalId: decision.proposalId }),
        ...(decision.message === undefined ? {} : { message: decision.message }),
        ...(decision.edited === undefined ? {} : { edited: decision.edited }),
      })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingProposal(null))
  }

  const decidePlan = (requestId: string, decision: PlanDecision): void => {
    if (connection === null) return
    setSubmittingPlan(requestId)
    void connection
      .approveChat(deviceId, chatId, requestId, decision.decision, {
        ...(decision.nextMode === undefined ? {} : { nextMode: decision.nextMode }),
        ...(decision.message === undefined ? {} : { message: decision.message }),
        ...(decision.edited === undefined ? {} : { edited: decision.edited }),
      })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingPlan(null))
  }

  const handleUserAction = (item: ChatUserItem, action: ChatMessageAction): void => {
    if (connection === null) return
    if (action === 'fork' || action === 'forkAndRewind') {
      void connection
        .chatFork(deviceId, chatId, {
          messageId: item.id,
          ...(action === 'forkAndRewind' ? { rewindFiles: true } : {}),
        })
        .then(result => {
          onNotice(CHAT_UI.msgForked)
          if (result.files !== undefined) {
            if ((result.files.failed?.length ?? 0) > 0) {
              setRewindFailedFiles(result.files.failed ?? [])
            } else {
              onNotice(CHAT_UI.msgRewound(0))
            }
          }
          if (result.child !== undefined) {
            onSelectChat?.(result.child.chatId, result.restoredInput)
          }
        })
        .catch(() => onNotice(CHAT_UI.msgActionFailed))
      return
    }
    if (action === 'rewindFiles') {
      void connection
        .chatRewindFiles(deviceId, chatId, item.id)
        .then(result => {
          const failed = result.failed ?? []
          const restoredCount = result.filesChanged?.length ?? 0
          setRewindFailedFiles(failed)
          dispatch({
            type: 'local-notice',
            tone: failed.length > 0 ? 'warn' : 'info',
            text: CHAT_UI.msgRewound(restoredCount),
          })
          onNotice(CHAT_UI.msgRewound(restoredCount))
        })
        .catch(() => onNotice(CHAT_UI.msgActionFailed))
      return
    }
    if (action === 'revert') {
      void connection
        .chatRevert(deviceId, chatId, { op: 'stage', messageId: item.id })
        .then(() => {
          onPrefill?.(item.text)
          onNotice(CHAT_UI.msgReverted)
        })
        .catch(() => onNotice(CHAT_UI.msgActionFailed))
    }
  }

  const handleRevertClear = (): void => {
    if (connection === null) return
    void connection
      .chatRevert(deviceId, chatId, {
        op: 'clear',
        ...(state.revert?.version === undefined ? {} : { version: state.revert.version }),
      })
      .then(() => onNotice(CHAT_UI.revertRestored))
      .catch(() => onNotice(CHAT_UI.msgActionFailed))
  }

  const handleCompact = (): void => {
    if (connection === null) return
    setCompacting(true)
    void connection
      .chatCompact(deviceId, chatId)
      .catch(() => onNotice(CHAT_UI.contextCompactFailed))
      .finally(() => setCompacting(false))
  }

  const handleMcpAction = (
    op: 'toggle' | 'reconnect',
    name: string,
    enabled?: boolean,
  ): void => {
    if (connection === null) return
    void connection
      .chatMcp(deviceId, chatId, {
        op,
        name,
        ...(enabled === undefined ? {} : { enabled }),
      })
      .then(result => {
        setCatalog(prev => (prev === null ? prev : { ...prev, mcp: result.servers }))
      })
      .catch(() => onNotice(CHAT_UI.mcpControlFailed))
  }

  const handleExport = (format: 'markdown' | 'json'): void => {
    if (connection === null) return
    void connection
      .chatExport(deviceId, chatId, format)
      .then(async result => {
        const content = await connection.fetchChatBlobText(deviceId, chatId, result.blob)
        if (typeof document !== 'undefined' && typeof URL.createObjectURL === 'function') {
          const blob = new Blob([content], { type: result.blob.mime })
          const url = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = `chat-${chatId}.${format === 'json' ? 'json' : 'md'}`
          document.body.appendChild(link)
          link.click()
          link.remove()
          URL.revokeObjectURL(url)
        }
        onNotice(CHAT_UI.exportDone)
      })
      .catch(() => onNotice(CHAT_UI.exportFailed))
  }

  const setModel = async (patch: {
    model: string
    variant?: string
    effort?: string
    thinking?: boolean
  }): Promise<boolean> => {
    if (connection === null) return false
    try {
      await connection.chatSetModel(deviceId, chatId, patch)
      return true
    } catch {
      onNotice(CHAT_UI.modelFailed)
      return false
    }
  }

  const queueEdit = async (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ): Promise<boolean> => {
    if (connection === null) return false
    try {
      await connection.chatQueueEdit(deviceId, chatId, clientMessageId, version, op, text)
      return true
    } catch {
      onNotice(op === 'cancel' ? CHAT_UI.queueCancelFailed : CHAT_UI.queueSteerFailed)
      return false
    }
  }

  const interrupt = (): void => {
    if (connection === null) return
    void connection
      .interruptChat(deviceId, chatId)
      .catch(() => onNotice(CHAT_UI.interruptFailed))
  }

  const muteStall = async (): Promise<boolean> => {
    if (connection === null || mutingStall) return false
    setMutingStall(true)
    try {
      const res = await connection.muteChatStall(deviceId, chatId)
      if (res.muted) onNotice('已静音本轮卡死提醒，将继续等待执行')
      return res.muted
    } catch {
      onNotice('静音本轮卡死提醒失败，请稍后重试')
      return false
    } finally {
      setMutingStall(false)
    }
  }

  const restartEngine = async (): Promise<boolean> => {
    if (connection === null || restartingEngine) return false
    setRestartingEngine(true)
    try {
      const res = await connection.restartChatEngine(deviceId, chatId)
      if (res.restarted) {
        onNotice('引擎已重启，可继续发送消息续跑')
      } else {
        onNotice('当前会话未在运行或无法重启引擎')
      }
      return res.restarted
    } catch {
      onNotice('重启引擎失败，请稍后重试')
      return false
    } finally {
      setRestartingEngine(false)
    }
  }

  const decide = (requestId: string, decision: ChatApprovalDecision): void => {
    if (connection === null) return
    setSubmittingApproval(requestId)
    void connection
      .approveChat(deviceId, chatId, requestId, decision)
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          onNotice(CHAT_UI.approvalStale)
          return
        }
        onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingApproval(null))
  }

  const setMode = (mode: ChatMode): void => {
    if (connection === null) return
    if (catalogStatus !== 'ready' && state.turnState !== 'idle') {
      onNotice(CHAT_UI.modeBusy)
      return
    }
    void connection.setChatMode(deviceId, chatId, mode).catch((error: unknown) => {
      if (error instanceof ConnectionError && error.code === 'CHAT_BUSY') {
        onNotice(CHAT_UI.modeBusy)
        return
      }
      onNotice(CHAT_UI.modeFailed)
    })
  }

  return {
    submittingApproval,
    submittingQuestion,
    submittingProposal,
    submittingPlan,
    compacting,
    mutingStall,
    restartingEngine,
    rewindFailedFiles,
    dismissRewindFiles: () => setRewindFailedFiles([]),
    send,
    sendV3,
    retryMessage,
    answerQuestion,
    cancelQuestion,
    decideProposal,
    decidePlan,
    handleUserAction,
    handleRevertClear,
    handleCompact,
    handleMcpAction,
    handleExport,
    setModel,
    queueEdit,
    interrupt,
    muteStall,
    restartEngine,
    decide,
    setMode,
  }
}
