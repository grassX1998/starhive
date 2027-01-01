import {
  foldPlanMissionTasks,
  isSubtaskSummary,
  type ChatSummary,
  type DeviceSummary,
  type FoldedPlanMissionItem,
  type Project,
  type SessionInfo,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { formatMissionBadge } from '../components/chat/missionBoardHelpers'
import { formatMissionStagesToggleLabel } from '../components/hostAgent/missionInlineStages'
import type { UiConnection } from '../conn/UiConnection'
import { relativeTime } from '../copy'
import { Button, StatusDot } from '../ui'
import { MobileDiffSheet } from './MobileDiffSheet'
import { LongPressSurface } from './useLongPress'

export interface MobileProjectDetailProps {
  project: Project
  device: DeviceSummary | undefined
  chats: readonly ChatSummary[]
  sessions: readonly SessionInfo[]
  connection: UiConnection | null
  now: number
  onBack: () => void
  onOpenChat: (chat: ChatSummary) => void
  onOpenMission?: (chat: ChatSummary) => void
  onQuoteTask?: (chat: ChatSummary) => void
  onOpenTerminal: (sessionName?: string) => void
  onCreateShell: () => void
}

function projectItemDotTone(item: FoldedPlanMissionItem<ChatSummary>): 'ok' | 'warn' | 'off' {
  if (
    item.pendingApprovalsCount > 0 ||
    item.isBlocked ||
    item.missionProgress?.phase === 'paused' ||
    item.missionProgress?.phase === 'waiting_decision' ||
    (item.missionProgress?.failedStages ?? 0) > 0
  ) {
    return 'warn'
  }
  return item.isRunning ? 'ok' : 'off'
}

/** 二级页：项目详情（顶部 Segmented Control 切换 对话 / 终端 / 变更&文件；复用 Protocol 唯一折叠器单卡展示 Plan↔Mission）。 */
export function MobileProjectDetail(props: MobileProjectDetailProps): ReactNode {
  const [segment, setSegment] = useState<'chats' | 'terminal' | 'changes'>('chats')
  const [diffOpen, setDiffOpen] = useState(false)
  const [expandedMissions, setExpandedMissions] = useState<Record<string, boolean>>({})
  const name = props.project.path.split(/[\\/]/).filter(Boolean).pop() ?? props.project.path

  const foldedItems = useMemo(() => {
    const visible = props.chats.filter(c => c.archived !== true && !isSubtaskSummary(c))
    return foldPlanMissionTasks(visible, {
      skipArchived: true,
      getDeviceId: () => props.project.deviceId,
    }).items
  }, [props.chats, props.project.deviceId])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="mobile-project-detail">
      <header className="m-appbar">
        <button type="button" className="m-icon-btn" aria-label="返回" onClick={props.onBack}>
          ←
        </button>
        <div className="m-appbar-title">
          <strong>{name}</strong>
          <small>
            {props.device?.hostname ?? props.project.deviceId} · {props.project.path}
          </small>
        </div>
      </header>

      <div className="m-segmented" role="tablist">
        <button
          type="button"
          className={segment === 'chats' ? 'active' : undefined}
          data-testid="mobile-project-tab-chats"
          onClick={() => setSegment('chats')}
        >
          对话 ({foldedItems.length})
        </button>
        <button
          type="button"
          className={segment === 'terminal' ? 'active' : undefined}
          onClick={() => setSegment('terminal')}
        >
          终端 ({props.sessions.length})
        </button>
        <button
          type="button"
          className={segment === 'changes' ? 'active' : undefined}
          onClick={() => {
            setSegment('changes')
            setDiffOpen(true)
          }}
        >
          变更与 Diff
        </button>
      </div>

      <div className="m-scroll">
        {segment === 'chats' ? (
          foldedItems.length === 0 ? (
            <div className="muted small" style={{ textAlign: 'center', marginTop: 32 }}>
              该项目下暂无活跃对话。
            </div>
          ) : (
            foldedItems.map(item => {
              const chat = item.primary
              const isComposite = item.kind === 'composite'
              const isMissionItem = item.kind === 'composite' || item.kind === 'mission'
              const missionBadge =
                item.missionProgress !== undefined ? formatMissionBadge(item.missionProgress) : null
              const stageChildren = item.children
              const hasExpandableStages = stageChildren.length > 0
              const expanded = hasExpandableStages && expandedMissions[chat.chatId] === true
              const updatedAt = item.updatedAt ?? chat.updatedAt
              const openMissionTarget = (): void => {
                const target = item.mission ?? chat
                if (props.onOpenMission !== undefined) props.onOpenMission(target)
                else props.onOpenChat(target)
              }

              return (
                <div key={chat.chatId}>
                  <LongPressSurface
                    role="button"
                    tabIndex={0}
                    className={`m-card${item.pendingApprovalsCount > 0 ? ' urgent' : ''}`}
                    dataTestId={`mobile-project-chat-${chat.chatId}`}
                    {...(props.onQuoteTask !== undefined
                      ? { onLongPress: () => props.onQuoteTask!(chat) }
                      : {})}
                    onClick={() => props.onOpenChat(chat)}
                    onKeyDown={e => {
                      if (e.target !== e.currentTarget) return
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        props.onOpenChat(chat)
                      }
                    }}
                  >
                    <div className="m-card-row">
                      <StatusDot tone={projectItemDotTone(item)} />
                      <span className="m-card-title">{chat.title?.trim() || `${chat.engine} 对话`}</span>
                      {item.pendingApprovalsCount > 0 ? (
                        <span className="m-badge">待审批 {item.pendingApprovalsCount}</span>
                      ) : null}
                      <span className="muted" style={{ fontSize: 11, whiteSpace: 'nowrap', flexShrink: 0 }}>
                        {relativeTime(updatedAt, props.now)}
                      </span>
                    </div>
                    <div className="m-card-meta">
                      <span>{chat.engine}</span>
                      <span>·</span>
                      <span>{chat.turnState}</span>
                      {isComposite ? (
                        <span
                          className="m-task-pill neutral"
                          data-testid={`mobile-project-composite-badge-${chat.chatId}`}
                        >
                          方案+监护
                        </span>
                      ) : null}
                      {missionBadge !== null ? (
                        <span
                          className={`m-task-pill ${missionBadge.tone}`}
                          data-testid={`mobile-project-mission-badge-${chat.chatId}`}
                        >
                          {missionBadge.label}
                        </span>
                      ) : null}
                    </div>
                    {hasExpandableStages || isMissionItem ? (
                      <div
                        className="m-inline-actions"
                        onClick={e => e.stopPropagation()}
                        onKeyDown={e => e.stopPropagation()}
                      >
                        {hasExpandableStages ? (
                          <Button
                            size="sm"
                            aria-expanded={expanded}
                            data-testid={`mobile-project-mission-toggle-${chat.chatId}`}
                            onClick={() =>
                              setExpandedMissions(prev => ({ ...prev, [chat.chatId]: !expanded }))
                            }
                          >
                            {formatMissionStagesToggleLabel(
                              expanded,
                              item.missionProgress,
                              stageChildren.length,
                            )}
                          </Button>
                        ) : null}
                        {isMissionItem ? (
                          <Button
                            size="sm"
                            data-testid={`mobile-project-open-mission-${chat.chatId}`}
                            onClick={openMissionTarget}
                          >
                            查看推进图 ↗
                          </Button>
                        ) : null}
                      </div>
                    ) : null}
                  </LongPressSurface>

                  {expanded ? (
                    <div
                      className="m-task-children"
                      data-testid={`mobile-project-mission-children-${chat.chatId}`}
                    >
                      {stageChildren.map(child => (
                        <LongPressSurface
                          as="button"
                          key={child.chatId}
                          type="button"
                          className="m-task-child-row"
                          dataTestId={`mobile-project-stage-child-${child.chatId}`}
                          {...(props.onQuoteTask !== undefined
                            ? { onLongPress: () => props.onQuoteTask!(child) }
                            : {})}
                          onClick={() => props.onOpenChat(child)}
                        >
                          <StatusDot
                            tone={
                              (child.pendingApprovals ?? 0) > 0
                                ? 'warn'
                                : child.turnState === 'running'
                                  ? 'ok'
                                  : 'off'
                            }
                          />
                          <span className="m-task-child-title">
                            {child.title?.trim() || `${child.engine} 对话`}
                          </span>
                          <span className="muted" style={{ fontSize: 11, flexShrink: 0 }}>
                            {child.turnState}
                          </span>
                        </LongPressSurface>
                      ))}
                    </div>
                  ) : null}
                </div>
              )
            })
          )
        ) : segment === 'terminal' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <Button
              variant="primary"
              style={{ minHeight: 44 }}
              disabled={props.device?.status !== 'online'}
              onClick={props.onCreateShell}
            >
              {props.device?.status === 'online' ? '+ 在此项目新建终端' : '设备已离线，无法新建终端'}
            </Button>
            {props.sessions.map(s => (
              <button
                key={s.name}
                type="button"
                className="m-card"
                onClick={() => props.onOpenTerminal(s.name)}
              >
                <div className="m-card-row">
                  <StatusDot tone="ok" />
                  <span className="m-card-title">{s.name}</span>
                </div>
                <div className="m-card-meta">
                  <span>{s.kind}</span>
                  <span>·</span>
                  <span>{s.cwd}</span>
                </div>
              </button>
            ))}
          </div>
        ) : (
          <div style={{ textAlign: 'center', marginTop: 24 }}>
            <Button variant="primary" style={{ minHeight: 44 }} onClick={() => setDiffOpen(true)}>
              查看 Git 变更（Unified Diff）
            </Button>
          </div>
        )}
      </div>

      <MobileDiffSheet
        open={diffOpen}
        deviceId={props.project.deviceId}
        projectPath={props.project.path}
        connection={props.connection}
        onClose={() => setDiffOpen(false)}
      />
    </div>
  )
}
