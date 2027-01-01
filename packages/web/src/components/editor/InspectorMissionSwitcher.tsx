import type { ChatSummary } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { keyForProject } from '../../state/workspaceState'
import { MissionBoard } from '../chat/MissionBoard'
import styles from '../chat/PlanMissionDualFaceBar.module.css'
import { AgentInspectorPanel, type AgentInspectorPanelProps } from './AgentInspectorPanel'

export type InspectorPlanMissionTab = 'plan' | 'dag'

export interface InspectorMissionSwitcherProps extends AgentInspectorPanelProps {
  activeChat?: ChatSummary | null
  deviceId: string
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onToast?: (message: string) => void
}

/**
 * 宽屏右侧 Inspector 面板对照切换器（方案 1）：
 * 当当前任务绑定了活跃托管 Mission 时，在右侧 Inspector 顶部提供
 * 「PLAN 方案文档 ⇄ 实时推进图」切换 Tab，支持左看 Plan 对话、右看紧凑推进图同屏对照。
 */
export function InspectorMissionSwitcher({
  activeChat,
  deviceId,
  connection,
  connectionOpen,
  deviceOnline,
  onOpenProjectChat,
  onToast,
  ...inspectorProps
}: InspectorMissionSwitcherProps): ReactNode {
  const boundMissionId =
    activeChat?.managedMissionId ??
    (activeChat?.taskKind === 'orchestrator' ? activeChat.chatId : undefined)
  const [tab, setTab] = useState<InspectorPlanMissionTab>('plan')

  useEffect(() => {
    setTab('plan')
  }, [boundMissionId])

  if (boundMissionId === undefined) {
    return <AgentInspectorPanel {...inspectorProps} />
  }

  return (
    <div className={styles.inspWrap} data-testid="inspector-mission-switcher">
      <div className={styles.inspHead} role="tablist" aria-label="右侧同屏对照视图">
        <div className={styles.tabs}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'plan'}
            className={`${styles.tab}${tab === 'plan' ? ` ${styles.tabActive}` : ''}`}
            data-testid="inspector-tab-plan-doc"
            onClick={() => setTab('plan')}
          >
            PLAN 方案文档
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'dag'}
            className={`${styles.tab}${tab === 'dag' ? ` ${styles.tabActive}` : ''}`}
            data-testid="inspector-tab-mission-dag"
            onClick={() => setTab('dag')}
          >
            实时推进图
          </button>
        </div>
      </div>
      <div className={styles.inspBody}>
        {tab === 'plan' ? (
          <AgentInspectorPanel {...inspectorProps} />
        ) : (
          <MissionBoard
            key={`insp-mission:${boundMissionId}`}
            connection={connection}
            connectionOpen={connectionOpen}
            deviceOnline={deviceOnline}
            deviceId={deviceId}
            chatId={boundMissionId}
            embedded
            hideDrawer
            onOpenStageTask={target => {
              const targetKey = keyForProject({
                deviceId: target.deviceId ?? deviceId,
                path: target.projectPath,
              })
              if (onOpenProjectChat !== undefined) {
                onOpenProjectChat(targetKey, target.chatId)
              } else if (
                target.workspaceTarget === 'device_workspace' ||
                target.workspaceTarget === 'bot_ui'
              ) {
                onToast?.('当前视图不支持直接切换工作区，请前往主任务视图查看该会话')
              }
            }}
            {...(onToast !== undefined ? { onNotice: onToast } : {})}
          />
        )}
      </div>
    </div>
  )
}
