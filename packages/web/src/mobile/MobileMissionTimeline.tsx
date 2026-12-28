import type {
  ChatSummary,
  DeviceSummary,
  HostAgentReplyContext,
  MissionGetResponse,
  MissionStage,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  computeMissionStageLevels,
  extractStageObjective,
  formatStageDuration,
  getStagePrTag,
  missionPhaseLabel,
  missionPhaseTone,
  missionStageStatusLabel,
  stageStatusTone,
  type SemanticTone,
} from '../components/chat/missionBoardHelpers'
import { useMissionLiveRefresh } from '../components/chat/useMissionLiveRefresh'
import { buildTaskReplyContext } from '../components/hostAgent/HostAgentConfirmationActions'
import type { UiConnection } from '../conn/UiConnection'
import { Button } from '../ui'
import { buildMobileChatReplyContext } from './mobileShellHelpers'
import { LongPressSurface } from './useLongPress'

export interface MobileMissionEntry {
  device: DeviceSummary
  chat: ChatSummary
}

export interface MobileMissionTimelineProps {
  missions: readonly MobileMissionEntry[]
  connection: UiConnection | null
  connectionOpen: boolean
  now: number
  initialMissionDataByChatId?: Readonly<Record<string, MissionGetResponse>>
  onOpenMissionChat: (deviceId: string, chat: ChatSummary) => void
  onOpenStageTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onQuoteTask?: (replyTo: HostAgentReplyContext) => void
}

function toneClass(tone: SemanticTone): string {
  switch (tone) {
    case 'ok':
      return 'ok'
    case 'run':
      return 'run'
    case 'warn':
      return 'warn'
    case 'err':
      return 'err'
    default:
      return 'idle'
  }
}

/**
 * 移动端竖屏托管 Mission 纵向阶段依赖推进时间轴（适配 360px–430px 单列）：
 * - 复用 `useMissionLiveRefresh` 与 `missionBoardHelpers` 拓扑分层逻辑；
 * - 展示阶段序号、依赖流向、状态徽标、PR 交付状态与一键进入子任务详情。
 */
export function MobileMissionTimeline(props: MobileMissionTimelineProps): ReactNode {
  const { missions, connection, connectionOpen, now, initialMissionDataByChatId } = props
  const [selectedChatId, setSelectedChatId] = useState<string>(
    () => missions[0]?.chat.chatId ?? '',
  )
  const [data, setData] = useState<MissionGetResponse | null>(() => {
    const firstId = missions[0]?.chat.chatId
    return firstId !== undefined ? (initialMissionDataByChatId?.[firstId] ?? null) : null
  })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const fetchGenRef = useRef(0)
  const hasDataRef = useRef(data !== null)
  hasDataRef.current = data !== null

  const active = useMemo(
    () => missions.find(m => m.chat.chatId === selectedChatId) ?? missions[0],
    [missions, selectedChatId],
  )

  useEffect(() => {
    if (active !== undefined && active.chat.chatId !== selectedChatId) {
      setSelectedChatId(active.chat.chatId)
    }
  }, [active, selectedChatId])

  const activeDeviceId = active?.device.deviceId ?? ''
  const activeChatId = active?.chat.chatId ?? ''
  const deviceOnline = active?.device.status === 'online'
  const ready =
    active !== undefined &&
    connection !== null &&
    connectionOpen &&
    deviceOnline &&
    typeof connection.scm?.missionGet === 'function'

  const preloaded = activeChatId ? initialMissionDataByChatId?.[activeChatId] : undefined

  const fetchMission = useCallback(async (): Promise<void> => {
    if (!ready || connection === null || !activeDeviceId || !activeChatId) return
    const gen = ++fetchGenRef.current
    if (!hasDataRef.current) setLoading(true)
    try {
      const res = await connection.scm.missionGet(activeDeviceId, activeChatId)
      if (fetchGenRef.current !== gen) return
      setData(res)
      setError(null)
    } catch (err) {
      if (fetchGenRef.current !== gen) return
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (fetchGenRef.current === gen) setLoading(false)
    }
  }, [activeChatId, activeDeviceId, connection, ready])

  useEffect(() => {
    if (preloaded !== undefined) {
      setData(preloaded)
      setLoading(false)
      setError(null)
      return
    }
    setData(null)
    if (!ready) return
    void fetchMission()
  }, [activeChatId, activeDeviceId, preloaded, ready, fetchMission])

  const stages = data?.ledger.stages ?? []
  const stageChatIds = useMemo(() => stages.map(s => s.chatId), [stages])
  useMissionLiveRefresh({
    connection,
    ready: ready && preloaded === undefined,
    deviceId: activeDeviceId,
    chatId: activeChatId,
    stageChatIds,
    onRefresh: fetchMission,
  })

  const orderedStages = useMemo<MissionStage[]>(() => {
    const levels = computeMissionStageLevels(stages)
    return levels.flat()
  }, [stages])

  const stageIndexById = useMemo(() => {
    const map = new Map<string, { index: number; title: string }>()
    orderedStages.forEach((s, idx) => {
      map.set(s.id, { index: idx + 1, title: s.title })
    })
    return map
  }, [orderedStages])

  if (active === undefined) return null

  const progress = data?.progress ?? active.chat.missionProgress
  const phase = data?.ledger.phase ?? progress?.phase ?? 'running'
  const phaseTone = toneClass(missionPhaseTone(phase))
  const doneCount = progress?.doneStages ?? progress?.doneMilestones ?? 0
  const totalCount = progress?.totalStages ?? progress?.totalMilestones ?? orderedStages.length
  const missionTitle =
    data?.ledger.goal?.trim() || active.chat.title?.trim() || `Mission ${active.chat.chatId.slice(0, 8)}`

  return (
    <section
      className="m-mission-panel"
      aria-label="托管 Mission 纵向推进图"
      data-testid="mobile-mission-timeline"
    >
      {missions.length > 1 ? (
        <div className="m-chips" style={{ paddingBottom: 8 }}>
          {missions.map(m => {
            const selected = m.chat.chatId === active.chat.chatId
            return (
              <button
                key={m.chat.chatId}
                type="button"
                className={`m-chip${selected ? ' active' : ''}`}
                data-testid={`mobile-mission-pick-${m.chat.chatId}`}
                onClick={() => setSelectedChatId(m.chat.chatId)}
              >
                🎯 {m.chat.title?.trim() || m.chat.chatId.slice(0, 8)}
              </button>
            )
          })}
        </div>
      ) : null}

      <LongPressSurface
        className="m-mission-head"
        dataTestId={`mobile-mission-head-${active.chat.chatId}`}
        {...(props.onQuoteTask !== undefined
          ? {
              onLongPress: () =>
                props.onQuoteTask!(
                  buildMobileChatReplyContext({
                    chat: active.chat,
                    device: active.device,
                    titleOverride: missionTitle,
                  }),
                ),
            }
          : {})}
      >
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="m-card-row" style={{ gap: 6 }}>
            <span className={`m-mission-pill ${phaseTone}`}>{missionPhaseLabel(phase)}</span>
            {totalCount > 0 ? (
              <span className="muted small">
                {doneCount}/{totalCount} 阶段
              </span>
            ) : null}
          </div>
          <div className="m-mission-title" title={missionTitle}>
            {missionTitle}
          </div>
        </div>
        <Button
          size="sm"
          data-testid="mobile-mission-open-controller"
          onClick={() => props.onOpenMissionChat(active.device.deviceId, active.chat)}
        >
          主控会话
        </Button>
      </LongPressSurface>

      {loading && orderedStages.length === 0 ? (
        <div className="muted small" style={{ padding: '8px 0' }}>
          正在加载 Mission 阶段推进图…
        </div>
      ) : error !== null && orderedStages.length === 0 ? (
        <div className="mark-err small" style={{ padding: '6px 0' }}>
          阶段加载失败：{error}
        </div>
      ) : orderedStages.length === 0 ? (
        <div className="muted small" style={{ padding: '6px 0' }}>
          当前 Mission 尚未拆解阶段节点。
        </div>
      ) : (
        <ol className="m-timeline" data-testid="mobile-mission-stage-list">
          {orderedStages.map((stage, idx) => {
            const tone = toneClass(stageStatusTone(stage.status))
            const prTag = getStagePrTag(stage)
            const duration = formatStageDuration(stage.startedAt, stage.completedAt, now)
            const objective = extractStageObjective(stage).text
            const depLabels = stage.dependsOn
              .map(depId => {
                const info = stageIndexById.get(depId)
                return info !== undefined ? `#${info.index}` : depId
              })
              .filter(Boolean)
            const hasChildTask = stage.chatId !== undefined && stage.chatId.length > 0
            const quoteStage =
              props.onQuoteTask !== undefined
                ? () => {
                    const targetChatId = hasChildTask ? stage.chatId! : active.chat.chatId
                    const targetProjectPath =
                      stage.projectPath ?? active.chat.projectPath ?? active.chat.cwd
                    const targetDeviceId = stage.deviceId ?? active.device.deviceId
                    props.onQuoteTask!(
                      buildTaskReplyContext({
                        chatId: targetChatId,
                        title: hasChildTask ? stage.title : `${missionTitle} · ${stage.title}`,
                        projectPath: targetProjectPath,
                        deviceId: targetDeviceId,
                        ...(targetDeviceId === active.device.deviceId
                          ? { deviceHostname: active.device.hostname }
                          : {}),
                      }),
                    )
                  }
                : undefined
            return (
              <LongPressSurface
                as="li"
                key={stage.id}
                className={`m-timeline-item ${tone}`}
                dataTestId={`mobile-mission-stage-${stage.id}`}
                {...(quoteStage !== undefined ? { onLongPress: quoteStage } : {})}
              >
                <div className="m-timeline-rail" aria-hidden="true">
                  <span className={`m-timeline-dot ${tone}`}>{idx + 1}</span>
                  {idx < orderedStages.length - 1 ? <span className="m-timeline-line" /> : null}
                </div>
                <div className="m-timeline-body">
                  <div className="m-card-row" style={{ gap: 6 }}>
                    <strong className="m-timeline-title">{stage.title}</strong>
                    <span className={`m-mission-pill ${tone}`}>
                      {missionStageStatusLabel(stage.status)}
                    </span>
                  </div>
                  <div className="m-card-meta" style={{ gap: 6 }}>
                    {depLabels.length > 0 ? (
                      <span data-testid={`mobile-mission-stage-deps-${stage.id}`}>
                        ↳ 依赖 {depLabels.join(', ')}
                      </span>
                    ) : (
                      <span>起点阶段</span>
                    )}
                    {prTag.kind === 'pr' ? (
                      prTag.url !== undefined ? (
                        <a
                          href={prTag.url}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="m-mission-pr-link"
                          data-testid={`mobile-mission-stage-pr-${stage.id}`}
                          onClick={e => e.stopPropagation()}
                        >
                          · PR {prTag.text} ↗
                        </a>
                      ) : (
                        <span>· PR {prTag.text}</span>
                      )
                    ) : null}
                    {duration !== null ? <span>· {duration}</span> : null}
                  </div>
                  {objective && objective !== stage.title ? (
                    <div className="m-timeline-obj">{objective}</div>
                  ) : null}
                  {hasChildTask ? (
                    <div className="m-inline-actions" style={{ marginTop: 6 }}>
                      <Button
                        size="sm"
                        data-testid={`mobile-mission-stage-open-${stage.id}`}
                        onClick={() =>
                          props.onOpenStageTask(
                            stage.chatId!,
                            stage.projectPath,
                            stage.deviceId ?? active.device.deviceId,
                          )
                        }
                      >
                        进入子任务 →
                      </Button>
                    </div>
                  ) : null}
                </div>
              </LongPressSurface>
            )
          })}
        </ol>
      )}
    </section>
  )
}
