import type { DeviceSummary } from '@starhive/protocol'
import { useEffect, useRef, type Dispatch, type MutableRefObject } from 'react'

import type { AuthState } from '../state/appState'
import { readActive, readWorkspace } from '../state/persistence'
import {
  keyForProject,
  type ActiveSelection,
  type WorkspaceV2Action,
  type WorkspaceV2State,
} from '../state/workspaceState'

export interface UseWorkspaceBootstrapParams {
  auth: AuthState
  devices: DeviceSummary[]
  ws: WorkspaceV2State
  wsRef: MutableRefObject<WorkspaceV2State>
  wsDispatch: Dispatch<WorkspaceV2Action>
  applyActive: (selection: ActiveSelection) => boolean
}

/**
 * 启动后恢复本窗口选中项、补齐本浏览器已存项目现场。
 */
export function useWorkspaceBootstrap(params: UseWorkspaceBootstrapParams): void {
  const { auth, devices, ws, wsRef, wsDispatch, applyActive } = params
  const activeInitRef = useRef(false)

  // 启动后：等设备快照与项目列表（或「不支持」）到位，恢复本窗口选中项。
  useEffect(() => {
    if (auth !== 'authed' || activeInitRef.current) return
    if (ws.projectsSync === 'unloaded' || ws.projectsSync === 'loading') return
    if (devices.length === 0) return
    activeInitRef.current = true
    let stored: ActiveSelection = null
    try {
      stored = readActive()
    } catch {
      stored = null
    }
    if (stored !== null && applyActive(stored)) return
    if (wsRef.current.active !== null) return
    const first = ws.projects[0]
    if (first !== undefined) wsDispatch({ type: 'activate-project', key: keyForProject(first) })
  }, [auth, devices.length, ws.projectsSync, ws.projects, wsRef, applyActive, wsDispatch])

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
