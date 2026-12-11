import {
  STARHIVE_BOT_ID,
  type BotDefinition,
  type BotUpsertInput,
} from '@starhive/protocol'
import { useCallback, useEffect, useState, type Dispatch } from 'react'

import type { ApiClient } from '../../api/client'
import type { UiConnection } from '../../conn/UiConnection'
import { useBots } from '../../hooks/useBots'
import type { AuthState } from '../../state/appState'
import { readActive } from '../../state/persistence'
import { keyForProject, type ActiveSelection, type WorkspaceV2Action } from '../../state/workspaceState'

export interface BotReturnTarget {
  botId: string
  botName: string
}

export interface BotEditorModalState {
  open: boolean
  editing?: BotDefinition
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

  // 首次登录且尚无本地持久化激活视图时，默认直达创世 Starhive Bot（避免与 useWorkspaceBootstrap 首屏竞态）
  useEffect(() => {
    if (params.auth !== 'authed' || params.active !== null || botsState.bots.length === 0) return
    let stored: ActiveSelection = null
    try {
      stored = readActive()
    } catch {
      stored = null
    }
    if (stored !== null && stored.type !== 'bot') return
    const preferred =
      stored?.type === 'bot' ? botsState.bots.find(b => b.id === stored.botId) : undefined
    const starhive = botsState.bots.find(b => b.id === STARHIVE_BOT_ID || b.kind === 'starhive')
    const target = preferred ?? starhive ?? botsState.bots[0]
    if (target !== undefined) {
      params.wsDispatch({ type: 'activate-bot', botId: target.id })
    }
  }, [params.auth, params.active, botsState.bots, params.wsDispatch])

  const activateBot = useCallback(
    (botId: string) => {
      setReturnToBot(null)
      params.wsDispatch({ type: 'activate-bot', botId })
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
      params.onToast(input.id !== undefined ? `已更新 Scenario Bot「${saved.name}」` : `已创建 Scenario Bot「${saved.name}」`)
      params.wsDispatch({ type: 'activate-bot', botId: saved.id })
    },
    [botsState, params],
  )

  const handleArchiveBot = useCallback(
    async (botId: string) => {
      const archived = await botsState.archiveBot(botId)
      params.onToast(`已归档 Scenario Bot「${archived.name}」`)
      if (params.active?.type === 'bot' && params.active.botId === botId) {
        const starhive = botsState.bots.find(b => b.id === STARHIVE_BOT_ID || b.kind === 'starhive')
        if (starhive !== undefined) {
          params.wsDispatch({ type: 'activate-bot', botId: starhive.id })
        } else {
          params.wsDispatch({ type: 'activate-none' })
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
