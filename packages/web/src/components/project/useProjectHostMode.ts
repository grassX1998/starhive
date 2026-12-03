import type { ChatSummary, DeviceSummary, HostAgentScope } from '@starhive/protocol'
import { useCallback, useMemo, useRef, useState } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import type { EditorWorkspaceHandle } from '../editor/EditorWorkspace'
import type { HostCanvasTabId } from '../hostAgent/HostCanvasView'
import type { HostSideTab } from '../hostAgent/HostWorkspaceRightPane'
import { useHostAgentSession, type HostAgentSessionState } from '../hostAgent/useHostAgentSession'

export interface ProjectHostBridge {
  active: boolean
  ready: boolean
  scope: HostAgentScope
  session: HostAgentSessionState
  sideTab: HostSideTab
  canvasTab: HostCanvasTabId
  focusedDecisionKey: { key: string; seq: number } | null
  setSideTab: (tab: HostSideTab) => void
  setCanvasTab: (tab: HostCanvasTabId) => void
  focusDecision: (key: string) => void
  inspectTask: (chatId: string) => void
  inspectProposal: (proposalId: string) => void
  openGovernance: (target: 'crons' | 'memory') => void
  enterTask: (chatId: string) => void
  openFileInEditor: (path: string, line?: number) => void
  archiveTaskById: (chatId: string) => void
}

export interface UseProjectHostModeOptions {
  active: boolean
  deviceId: string
  projectPath: string
  device: DeviceSummary | undefined
  connection: UiConnection | null
  connectionOpen: boolean
  projectChats: readonly ChatSummary[] | undefined
  onSelectChat: (chatId: string) => void
  onArchiveChat?: (chat: ChatSummary) => void
  onOpenEditorFile: (path: string, line?: number) => void
  getEditorHandle: () => EditorWorkspaceHandle | undefined
  onToast: (message: string) => void
}

/**
 * 项目级 Host Agent 模式共享状态与三栏联动控制器：
 * - 单例持有 `useHostAgentSession`，同时喂给左侧 `HostAgentView` 与右侧 `HostWorkspaceRightPane`；
 * - 独立管理 Host 侧栏 Tab（默认「项目总控」）、主画布标签与「去拍板」聚焦联动。
 */
export function useProjectHostMode(opts: UseProjectHostModeOptions): ProjectHostBridge {
  const scope = useMemo<HostAgentScope>(
    () => ({ kind: 'project', projectPath: opts.projectPath }),
    [opts.projectPath],
  )
  const ready = opts.connection !== null && opts.connectionOpen && opts.device?.status === 'online'
  const session = useHostAgentSession({
    enabled: opts.active && ready,
    connection: opts.connection,
    deviceId: opts.deviceId,
    scope,
    onToast: opts.onToast,
  })

  const [sideTab, setSideTabState] = useState<HostSideTab>('control')
  const [canvasTab, setCanvasTab] = useState<HostCanvasTabId>('overview')
  const [focusedDecisionKey, setFocusedDecisionKey] = useState<{ key: string; seq: number } | null>(
    null,
  )
  const focusSeqRef = useRef(0)

  const setSideTab = useCallback(
    (tab: HostSideTab): void => {
      setSideTabState(tab)
      if (tab === 'files' || tab === 'scm') {
        opts.getEditorHandle()?.setSideView?.(tab)
      }
    },
    [opts],
  )

  const focusDecision = useCallback((key: string): void => {
    focusSeqRef.current += 1
    setFocusedDecisionKey({ key, seq: focusSeqRef.current })
  }, [])

  const inspectTask = useCallback((chatId: string): void => {
    setSideTabState('control')
    setCanvasTab(`task:${chatId}`)
  }, [])

  const inspectProposal = useCallback((proposalId: string): void => {
    setSideTabState('control')
    setCanvasTab(`proposal:${proposalId}`)
  }, [])

  const openGovernance = useCallback((target: 'crons' | 'memory'): void => {
    setSideTabState('governance')
    setCanvasTab(target)
  }, [])

  const enterTask = useCallback(
    (chatId: string): void => {
      opts.onSelectChat(chatId)
    },
    [opts],
  )

  const openFileInEditor = useCallback(
    (path: string, line?: number): void => {
      setSideTabState('files')
      opts.getEditorHandle()?.setSideView?.('files')
      opts.onOpenEditorFile(path, line)
    },
    [opts],
  )

  const archiveTaskById = useCallback(
    (chatId: string): void => {
      const target = opts.projectChats?.find(c => c.chatId === chatId)
      if (target !== undefined && opts.onArchiveChat !== undefined) {
        opts.onArchiveChat(target)
        return
      }
      opts.onToast('请在任务会话中确认归档')
    },
    [opts],
  )

  return {
    active: opts.active,
    ready,
    scope,
    session,
    sideTab,
    canvasTab,
    focusedDecisionKey,
    setSideTab,
    setCanvasTab,
    focusDecision,
    inspectTask,
    inspectProposal,
    openGovernance,
    enterTask,
    openFileInEditor,
    archiveTaskById,
  }
}
