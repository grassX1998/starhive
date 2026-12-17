import {
  isHiddenSystemWorkspacePath,
  STARHIVE_BOT_ID,
  type BotDefinition,
  type DeviceSummary,
} from '@starhive/protocol'
import { useEffect, useRef, type Dispatch, type MutableRefObject } from 'react'

import type { AuthState } from '../state/appState'
import { readActive, readWorkspace, writeActive } from '../state/persistence'
import {
  keyForProject,
  type ActiveSelection,
  type WorkspaceV2Action,
  type WorkspaceV2State,
} from '../state/workspaceState'

export interface UseWorkspaceBootstrapParams {
  auth: AuthState
  devices: DeviceSummary[]
  bots: readonly BotDefinition[]
  botsLoaded: boolean
  ws: WorkspaceV2State
  wsRef: MutableRefObject<WorkspaceV2State>
  wsDispatch: Dispatch<WorkspaceV2Action>
  applyActive: (selection: ActiveSelection) => boolean
}

/**
 * 启动后恢复本窗口选中项、补齐本浏览器已存项目现场。
 */
export function useWorkspaceBootstrap(params: UseWorkspaceBootstrapParams): void {
  const { auth, devices, bots, botsLoaded, ws, wsRef, wsDispatch, applyActive } = params
  const activeInitRef = useRef(false)

  // 启动后：等设备快照、项目列表（或「不支持」）与 Bot 列表全部到位，统一恢复或计算默认落点，消除首屏竞态。
  useEffect(() => {
    if (auth !== 'authed' || activeInitRef.current) return
    if (ws.projectsSync === 'unloaded' || ws.projectsSync === 'loading') return
    if (devices.length === 0 || !botsLoaded) return
    activeInitRef.current = true
    const activeBots = bots.filter(bot => bot.archived !== true)
    let stored: ActiveSelection = null
    try {
      stored = readActive()
    } catch {
      stored = null
    }
    if (stored !== null) {
      if (stored.type === 'bot') {
        if (activeBots.some(bot => bot.id === stored.botId)) {
          wsDispatch({ type: 'activate-bot', botId: stored.botId })
          return
        }
      } else if (applyActive(stored)) {
        return
      }
    }
    if (wsRef.current.active !== null) return
    const defaultBot =
      activeBots.find(bot => bot.id === STARHIVE_BOT_ID || bot.kind === 'starhive') ?? activeBots[0]
    if (defaultBot !== undefined) {
      wsDispatch({ type: 'activate-bot', botId: defaultBot.id })
      writeActive({ type: 'bot', botId: defaultBot.id })
      return
    }
    const first = ws.projects.find(project => !isHiddenSystemWorkspacePath(project.path))
    if (first !== undefined) {
      const key = keyForProject(first)
      wsDispatch({ type: 'activate-project', key })
      writeActive({ type: 'project', key })
    }
  }, [auth, bots, botsLoaded, devices.length, ws.projectsSync, ws.projects, wsRef, applyActive, wsDispatch])

  // 项目列表到位后补齐本浏览器保存的现场（只在缺失时写，不覆盖已加载的值）。
  useEffect(() => {
    if (ws.projectsSync !== 'ready') return
    for (const project of ws.projects) {
      const key = keyForProject(project)
      if (ws.workspaces[key] !== undefined) continue
      try {
        const scene = readWorkspace(key)
        if (scene !== undefined) wsDispatch({ type: 'workspace-patch', key, patch: scene })
      } catch {
        // 读不到就按默认布局。
      }
    }
  }, [ws.projectsSync, ws.projects, ws.workspaces, wsDispatch])
}
