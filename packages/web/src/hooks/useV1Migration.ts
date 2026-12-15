import {
  isHiddenDeviceWorkspacePath,
  STARHIVE_BOT_ID,
  type BotDefinition,
  type DeviceSummary,
} from '@starhive/protocol'
import { useEffect, useRef, type Dispatch, type MutableRefObject } from 'react'

import type { ApiClient } from '../api/client'
import type { UiConnection } from '../conn/UiConnection'
import type { AuthState } from '../state/appState'
import { planMigration, runMigration } from '../state/migrateV1'
import {
  readActive,
  readMigrationMarker,
  readV1Dock,
  readV1Tabs,
  readWorkspace,
  readWorkspaces,
  writeActive,
  writeMigrationMarker,
  writeWorkspace,
} from '../state/persistence'
import {
  keyForProject,
  type ActiveSelection,
  type WorkspaceV2Action,
  type WorkspaceV2State,
} from '../state/workspaceState'

export interface UseWorkspaceBootstrapParams {
  api: ApiClient
  auth: AuthState
  devices: DeviceSummary[]
  bots: readonly BotDefinition[]
  botsLoaded: boolean
  ws: WorkspaceV2State
  wsRef: MutableRefObject<WorkspaceV2State>
  connectionRef: MutableRefObject<UiConnection | null>
  connGenRef: MutableRefObject<number>
  wsDispatch: Dispatch<WorkspaceV2Action>
  applyActive: (selection: ActiveSelection) => boolean
  loadProjects: (gen: number) => void
}

/**
 * 启动后恢复本窗口选中项、补齐本浏览器已存项目现场、执行一次性的 v1 → v2 迁移。
 */
export function useWorkspaceBootstrap(params: UseWorkspaceBootstrapParams): void {
  const {
    api,
    auth,
    devices,
    bots,
    botsLoaded,
    ws,
    wsRef,
    connectionRef,
    connGenRef,
    wsDispatch,
    applyActive,
    loadProjects,
  } = params
  const activeInitRef = useRef(false)
  const migrationRef = useRef(false)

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
    const first = ws.projects.find(project => !isHiddenDeviceWorkspacePath(project.path))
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

  // v1 → v2 迁移：鉴权 + 设备快照 + hub 项目快照都到位后执行一次；unsupported 不迁移。
  useEffect(() => {
    if (auth !== 'authed' || migrationRef.current) return
    if (devices.length === 0) return
    if (ws.projectsSync === 'unloaded' || ws.projectsSync === 'loading') return
    migrationRef.current = true
    let marker = false
    try {
      marker = readMigrationMarker()
    } catch {
      return
    }
    if (marker) return
    const conn = connectionRef.current
    if (conn === null) return
    let v1Tabs
    let dock
    let existing
    try {
      v1Tabs = readV1Tabs()
      dock = readV1Dock()
      existing = readWorkspaces()
    } catch {
      return
    }
    // 无 v1 旧标签时直接标记迁移完成，避免空迁移把 projects[0] 写入 active 抢占默认落点。
    if (v1Tabs.length === 0) {
      if (ws.projectsSync !== 'unsupported') {
        try {
          writeMigrationMarker()
        } catch {
          // 静默忽略存储受限。
        }
      }
      return
    }
    const hub = ws.projectsSync === 'unsupported' ? 'unsupported' : ws.projects
    const plan = planMigration(v1Tabs, dock, devices, hub, {
      workspaces: existing,
      active: readActive(),
    })
    if (!plan.ready) return
    void runMigration(
      plan,
      {
        listProjects: () => api.listProjects(),
        addProject: (deviceId, path) => api.addProject(deviceId, path),
      },
      {
        readWorkspace,
        writeWorkspace,
        readActive,
        writeActive,
        readMigrationMarker,
        writeMigrationMarker,
      },
    )
      .then(outcome => {
        if (outcome.added.length > 0) loadProjects(connGenRef.current)
        for (const key of outcome.written) {
          try {
            const scene = readWorkspace(key)
            if (scene !== undefined) wsDispatch({ type: 'workspace-patch', key, patch: scene })
          } catch {
            // 单项坏数据跳过。
          }
        }
        if (wsRef.current.active === null && plan.active !== null) applyActive(plan.active)
      })
      .catch(() => undefined)
  }, [
    api,
    auth,
    devices,
    ws.projectsSync,
    ws.projects,
    wsRef,
    connectionRef,
    connGenRef,
    wsDispatch,
    applyActive,
    loadProjects,
  ])
}
