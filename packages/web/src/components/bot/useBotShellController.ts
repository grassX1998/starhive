import {
  isHiddenSystemWorkspacePath,
  STARHIVE_BOT_ID,
  type BotDefinition,
  type BotUpsertInput,
} from '@starhive/protocol'
import { useCallback, useRef, useState, type Dispatch } from 'react'

import type { ApiClient } from '../../api/client'
import type { UiConnection } from '../../conn/UiConnection'
import type { BotNotificationFocus } from '../../hooks/useAttentionNotifications'
import { useBots } from '../../hooks/useBots'
import type { AuthState } from '../../state/appState'
import { writeActive } from '../../state/persistence'
import { keyForProject, type ActiveSelection, type WorkspaceV2Action } from '../../state/workspaceState'

export interface BotReturnTarget {
  botId: string
  botName: string
}

export interface BotEditorModalState {
  open: boolean
  editing?: BotDefinition
}

export interface DesktopBotFocusIntent {
  botId: string
  focusReportSeq?: number
  focusConfirmationId?: string
  focusChatId?: string
  focusNonce: number
}

export function useBotShellController(params: {
  api: ApiClient
  auth: AuthState
  connection: UiConnection | null
  connectionOpen: boolean
  active: ActiveSelection
  projects: readonly { deviceId: string; path: string }[]
  wsDispatch: Dispatch<WorkspaceV2Action>
  openProjectChat: (projectKey: string, chatId: string) => void
  openProject: (key: string) => void
  addProject: (deviceId: string, path: string) => void
  onToast: (message: string) => void
}) {
  const botsState = useBots(params.api, params.auth, params.connection, params.connectionOpen)
  const [editor, setEditor] = useState<BotEditorModalState>({ open: false })
  const [returnToBot, setReturnToBot] = useState<BotReturnTarget | null>(null)
  const [botFocusIntent, setBotFocusIntent] = useState<DesktopBotFocusIntent | null>(null)
  const focusNonceRef = useRef(0)

  const activateBot = useCallback(
    (botId: string, focus?: BotNotificationFocus) => {
      setReturnToBot(null)
      if (focus !== undefined) {
        focusNonceRef.current += 1
        setBotFocusIntent({
          botId,
          ...(focus.reportSeq !== undefined ? { focusReportSeq: focus.reportSeq } : {}),
          ...(focus.confirmationId !== undefined ? { focusConfirmationId: focus.confirmationId } : {}),
          ...(focus.chatId !== undefined ? { focusChatId: focus.chatId } : {}),
          focusNonce: focusNonceRef.current,
        })
      } else {
        setBotFocusIntent(null)
      }
      params.wsDispatch({ type: 'activate-bot', botId })
      writeActive({ type: 'bot', botId })
    },
    [params.wsDispatch],
  )

  const openCreateModal = useCallback(() => {
    setEditor({ open: true })
  }, [])

  const openEditModal = useCallback((bot: BotDefinition) => {
    setEditor({ open: true, editing: bot })
  }, [])

  const closeModal = useCallback(() => {
    setEditor({ open: false })
  }, [])

  const handleSubmitBot = useCallback(
    async (input: BotUpsertInput) => {
      const saved = await botsState.upsertBot(input)
      params.onToast(input.id !== undefined ? `已更新场景助手「${saved.name}」` : `已创建场景助手「${saved.name}」`)
      params.wsDispatch({ type: 'activate-bot', botId: saved.id })
      writeActive({ type: 'bot', botId: saved.id })
    },
    [botsState, params],
  )

  const handleArchiveBot = useCallback(
    async (botId: string) => {
      const archived = await botsState.archiveBot(botId)
      params.onToast(`已归档场景助手「${archived.name}」`)
      if (params.active?.type === 'bot' && params.active.botId === botId) {
        const starhive = botsState.bots.find(
          b => b.archived !== true && (b.id === STARHIVE_BOT_ID || b.kind === 'starhive'),
        )
        if (starhive !== undefined) {
          params.wsDispatch({ type: 'activate-bot', botId: starhive.id })
          writeActive({ type: 'bot', botId: starhive.id })
        } else {
          params.wsDispatch({ type: 'activate-none' })
          writeActive(null)
        }
      }
    },
    [botsState, params],
  )

  const openBotProjectChat = useCallback(
    (projectKey: string, chatId: string, fromBot: BotReturnTarget) => {
      setReturnToBot(fromBot)
      params.openProjectChat(projectKey, chatId)
    },
    [params],
  )

  const openBotProject = useCallback(
    (projectPath: string, deviceId: string, fromBot: BotReturnTarget) => {
      if (isHiddenSystemWorkspacePath(projectPath)) {
        params.onToast('设备级隐藏系统工作区不支持作为常规项目打开，请在任务详情中查看')
        return
      }
      setReturnToBot(fromBot)
      const targetKey = keyForProject({ deviceId, path: projectPath })
      if (params.projects.some(p => keyForProject(p) === targetKey)) {
        params.openProject(targetKey)
      } else {
        params.addProject(deviceId, projectPath)
      }
    },
    [params],
  )

  return {
    ...botsState,
    editor,
    returnToBot,
    botFocusIntent,
    clearReturnToBot: () => setReturnToBot(null),
    activateBot,
    openCreateModal,
    openEditModal,
    closeModal,
    handleSubmitBot,
    handleArchiveBot,
    openBotProjectChat,
    openBotProject,
  }
}
