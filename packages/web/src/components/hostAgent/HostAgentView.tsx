import type {
  DeviceSummary,
  HostAgentPendingDecision,
  HostAgentQuoteRef,
  HostAgentScope,
  HostAgentTaskDigest,
  Project,
  WorkspaceRole,
} from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { projectKey } from '../../state/projects'
import { ActiveTasksStrip } from './ActiveTasksStrip'
import { ClusterDevicesPopover } from './ClusterDevicesPopover'
import { DecisionBar } from './DecisionBar'
import { HostAgentExtrasModal, type HostAgentExtrasKind } from './HostAgentExtrasModal'
import { HostAgentHeaderMenu } from './HostAgentHeaderMenu'
import { HostAgentMessageList } from './HostAgentMessageList'
import styles from './HostAgentView.module.css'
import { ProposalPanel } from './ProposalPanel'
import {
  RemoteTaskPreviewDrawer,
  type RemoteTaskPreviewTarget,
} from './RemoteTaskPreviewDrawer'
import { useHostAgentSession } from './useHostAgentSession'

export interface HostAgentViewProps {
  variant: 'column' | 'page'
  deviceId: string
  device: DeviceSummary | undefined
  devices?: readonly DeviceSummary[]
  projects?: readonly Project[]
  workspaceRole?: WorkspaceRole
  scope: HostAgentScope
  title: string
  connection: UiConnection | null
  connectionOpen: boolean
  sidebarVisible?: boolean
  onShowSidebar?: () => void
  onOpenUpdates?: () => void
  onOpenFile?: (path: string, line?: number) => void
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onToast: (message: string) => void
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

/**
 * 嵌入式极简 Host Agent 对话视图：
 * - `column`：直接嵌入项目工作区左侧对话列（Project Host Agent）；
 * - `page`：直接嵌入主内容区（Device Host Agent，含集群态势、活跃任务卡、跨设备待决策、Quote Chip 与只读预览抽屉）。
 */
export function HostAgentView(props: HostAgentViewProps): ReactNode {
  const [draftText, setDraftText] = useState('')
  const [quotes, setQuotes] = useState<HostAgentQuoteRef[]>([])
  const [previewTarget, setPreviewTarget] = useState<RemoteTaskPreviewTarget | null>(null)
  const [extrasModal, setExtrasModal] = useState<HostAgentExtrasKind | null>(null)
  const bodyEndRef = useRef<HTMLDivElement | null>(null)

  const deviceById = useMemo(() => {
    const map = new Map<string, DeviceSummary>()
    if (props.device !== undefined) map.set(props.device.deviceId, props.device)
    for (const d of props.devices ?? []) map.set(d.deviceId, d)
    return map
  }, [props.device, props.devices])
  const canRemoteWrite = props.workspaceRole !== 'untrusted'

  const online = props.device?.status === 'online'
  const ready = props.connection !== null && props.connectionOpen && online

  const state = useHostAgentSession({
    enabled: ready,
    connection: props.connection,
    deviceId: props.deviceId,
    scope: props.scope,
    onToast: props.onToast,
  })

  useEffect(() => {
    setExtrasModal(null)
    setQuotes([])
    setPreviewTarget(null)
  }, [props.deviceId, props.scope])

  useEffect(() => {
    bodyEndRef.current?.scrollIntoView?.({ behavior: 'smooth' })
  }, [state.entries.length, state.streamingText])

  const conn = props.connection
  const isRunning = state.summary?.turnState === 'running'
  const actionDisabled = !ready || state.loading || state.busyAction || state.unsupported
  const activeTasks = state.board?.activeTasks ?? []
  const pendingDecisions = state.board?.pendingDecisions ?? []
  const clusterDevices = state.board?.clusterDevices ?? []
  const pendingProposals = state.proposals.filter(item => item.status === 'pending')
  const enabledCronsCount = state.crons.filter(item => item.enabled).length

  const appendQuote = (ref: HostAgentQuoteRef): void => {
    setQuotes(prev => {
      const k = `${ref.kind}:${ref.deviceId ?? props.deviceId}:${ref.chatId}:${ref.requestId ?? ''}`
      if (
        prev.some(
          item =>
            `${item.kind}:${item.deviceId ?? props.deviceId}:${item.chatId}:${item.requestId ?? ''}` === k,
        )
      ) {
        return prev
      }
      return [...prev.slice(-4), ref]
    })
  }

  const openTaskInWorkspace = (targetDeviceId: string, projPath: string, chatId: string): void => {
    if (!props.onOpenProjectChat) {
      props.onToast('当前视图不支持跳转工作区，请使用只读预览')
      return
    }
    const targetKey = projectKey(targetDeviceId, projPath)
    const registered =
      props.projects?.some(p => projectKey(p.deviceId, p.path) === targetKey) ?? true
    if (!registered) {
      props.onToast('目标项目尚未加入侧栏项目列表，请先在只读预览中查看')
      return
    }
    setPreviewTarget(null)
    props.onOpenProjectChat(targetKey, chatId)
  }

  const openTaskPreview = (task: HostAgentTaskDigest): void => {
    const targetDeviceId = task.deviceId ?? props.deviceId
    const isRemote = task.isRemote === true || targetDeviceId !== props.deviceId
    setPreviewTarget({
      deviceId: targetDeviceId,
      deviceHostname:
        deviceById.get(targetDeviceId)?.hostname ?? task.deviceHostname ?? targetDeviceId.slice(0, 8),
      isRemote,
      chatId: task.chatId,
      projectPath: task.projectPath,
      title: task.title,
      engine: task.engine,
    })
  }

  const openDecisionPreview = (dec: HostAgentPendingDecision): void => {
    const targetDeviceId = dec.deviceId ?? props.deviceId
    const matched = activeTasks.find(
      t => t.chatId === dec.chatId && (t.deviceId ?? props.deviceId) === targetDeviceId,
    )
    const isRemote = dec.isRemote === true || targetDeviceId !== props.deviceId
    setPreviewTarget({
      deviceId: targetDeviceId,
      deviceHostname:
        deviceById.get(targetDeviceId)?.hostname ?? dec.deviceHostname ?? targetDeviceId.slice(0, 8),
      isRemote,
      chatId: dec.chatId,
      projectPath: dec.projectPath,
      title: dec.taskTitle,
      engine: matched?.engine ?? 'claude',
    })
  }

  const selectedModelValue =
    state.summary?.modelSelection.providerId && state.summary?.modelSelection.model
      ? `${state.summary.modelSelection.providerId}::${state.summary.modelSelection.model}`
      : ''

  const handleSend = async (): Promise<void> => {
    const text = draftText.trim()
    if (!conn || !ready || !text) return
    const payloadQuotes = quotes.length > 0 ? [...quotes] : undefined
    const ok = await state.runAction(async () => {
      if (payloadQuotes !== undefined) {
        await conn.hostAgent.send(props.deviceId, props.scope, text, payloadQuotes)
      } else {
        await conn.hostAgent.send(props.deviceId, props.scope, text)
      }
    })
    if (ok) {
      setDraftText('')
      setQuotes([])
    }
  }

  const handleApproveProposal = async (
    proposalId: string,
    opts: { userNote?: string; engine?: 'claude' | 'codex' | 'agy' | 'opencode' },
  ): Promise<void> => {
    if (!conn) return
    await state.runAction(async () => {
      const res = await conn.hostAgent.approveProposal(props.deviceId, {
        scope: props.scope,
        proposalId,
        ...opts,
      })
      await state.reloadAll()
      props.onToast(`已派发执行任务 ${res.taskChatId}`)
    })
  }

  const handleRejectProposal = async (
    proposalId: string,
    opts: { reason?: string; dismissPermanently: boolean },
  ): Promise<void> => {
    if (!conn) return
    await state.runAction(async () => {
      await conn.hostAgent.rejectProposal(props.deviceId, {
        scope: props.scope,
        proposalId,
        ...opts,
      })
      await state.reloadAll()
    }, '已驳回提案')
  }

  const baseDir = props.scope.kind === 'project' ? props.scope.projectPath : undefined

  const inner = (
    <>
      <div
        className={`${styles.header} ${props.variant === 'column' && props.sidebarVisible !== false ? styles.headerColumn : ''}`}
      >
        {props.variant === 'page' && props.sidebarVisible === false && props.onShowSidebar ? (
          <button
            type="button"
            className="ib"
            title="显示侧栏"
            aria-label="显示侧栏"
            onClick={props.onShowSidebar}
          >
            <Icon name="side" />
          </button>
        ) : null}

        <div className={styles.headerTitle}>
          <Icon name="agent" />
          <span className={styles.headerName}>{props.title}</span>
          <span className={styles.roleTag}>Host Agent</span>
          {props.variant === 'page' && props.workspaceRole !== undefined ? (
            <span className={styles.metaPill}>
              {props.workspaceRole === 'untrusted' ? '只读成员' : props.workspaceRole}
            </span>
          ) : null}
          {isRunning ? <span className={styles.runningDot} title="思考中" /> : null}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {props.variant === 'page' && clusterDevices.length > 1 ? (
            <ClusterDevicesPopover devices={clusterDevices} />
          ) : null}
          <HostAgentHeaderMenu
            disabled={!ready || state.unsupported}
            actionDisabled={actionDisabled}
            isRunning={isRunning}
            enabledCronsCount={enabledCronsCount}
            cronsCount={state.crons.length}
            memoryNonEmpty={state.memoryDraft.trim().length > 0}
            proposalsCount={state.proposals.length}
            summary={state.summary}
            onOpenExtras={setExtrasModal}
            onCompress={() => {
              if (!conn) return
              void state.runAction(async isStillCurrent => {
                const res = await conn.hostAgent.compress(props.deviceId, props.scope)
                if (isStillCurrent()) {
                  state.setSummary(prev =>
                    prev ? { ...prev, compression: res.compression } : prev,
                  )
                  props.onToast(
                    `已压缩上下文，当前约 ${formatCompactTokens(res.compression.estimatedTokens)} tokens`,
                  )
                }
              })
            }}
          />
        </div>
      </div>

      {online && !state.unsupported && activeTasks.length > 0 ? (
        <ActiveTasksStrip
          currentDeviceId={props.deviceId}
          tasks={activeTasks}
          deviceById={deviceById}
          canRemoteWrite={canRemoteWrite}
          disabled={actionDisabled}
          onPreviewTask={openTaskPreview}
          onOpenTask={task =>
            openTaskInWorkspace(task.deviceId ?? props.deviceId, task.projectPath, task.chatId)
          }
          onQuoteTask={task =>
            appendQuote({
              kind: 'task',
              ...(task.deviceId !== undefined ? { deviceId: task.deviceId } : {}),
              ...(task.deviceHostname !== undefined ? { deviceHostname: task.deviceHostname } : {}),
              chatId: task.chatId,
              projectPath: task.projectPath,
              title: task.title,
            })
          }
          onStopTask={async task => {
            if (!conn) return
            const targetId = task.deviceId ?? props.deviceId
            await state.runAction(async () => {
              await conn.interruptChat(targetId, task.chatId)
              await state.reloadAll()
            }, '已发送停止指令')
          }}
        />
      ) : null}

      <HostAgentMessageList
        online={online}
        unsupported={state.unsupported}
        loading={state.loading}
        errorMsg={state.errorMsg}
        deviceId={props.deviceId}
        device={props.device}
        scope={props.scope}
        title={props.title}
        {...(baseDir !== undefined ? { baseDir } : {})}
        entries={state.entries}
        streamingText={state.streamingText}
        liveTools={state.liveTools}
        bodyEndRef={bodyEndRef}
        {...(props.onOpenUpdates !== undefined ? { onOpenUpdates: props.onOpenUpdates } : {})}
        {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
      />

      {online && !state.unsupported && (pendingDecisions.length > 0 || pendingProposals.length > 0) ? (
        <div className={styles.inlineDock} data-testid="host-agent-inline-dock">
          <DecisionBar
            currentDeviceId={props.deviceId}
            decisions={pendingDecisions}
            deviceById={deviceById}
            canRemoteWrite={canRemoteWrite}
            disabled={actionDisabled}
            onAnswerApproval={(targetDeviceId, chatId, requestId, decision) =>
              state.runAction(async () => {
                if (!conn) return
                await conn.approveChat(targetDeviceId, chatId, requestId, decision)
                await state.reloadAll()
              }, '已转发审批决策')
            }
            onAnswerQuestion={(targetDeviceId, chatId, requestId, questionKey, answerValue) =>
              state.runAction(async () => {
                if (!conn) return
                await conn.chatAnswer(targetDeviceId, chatId, requestId, {
                  answers: { [questionKey]: [answerValue] },
                })
                await state.reloadAll()
              }, '已转发回复')
            }
            onPreviewDecision={openDecisionPreview}
            onQuoteDecision={dec =>
              appendQuote({
                kind: 'decision',
                ...(dec.deviceId !== undefined ? { deviceId: dec.deviceId } : {}),
                ...(dec.deviceHostname !== undefined ? { deviceHostname: dec.deviceHostname } : {}),
                chatId: dec.chatId,
                projectPath: dec.projectPath,
                title: dec.taskTitle,
                requestId: dec.requestId,
              })
            }
          />
          {pendingProposals.length > 0 ? (
            <ProposalPanel
              compact
              proposals={pendingProposals}
              disabled={actionDisabled}
              onApprove={handleApproveProposal}
              onReject={handleRejectProposal}
            />
          ) : null}
        </div>
      ) : null}

      <div className={styles.composerWrap}>
        <div className={styles.composerBox}>
          {quotes.length > 0 ? (
            <div className={styles.quoteBar} data-testid="host-agent-quote-bar">
              {quotes.map((q, idx) => {
                const hostLabel =
                  q.deviceId !== undefined && q.deviceId !== props.deviceId
                    ? deviceById.get(q.deviceId)?.hostname ?? q.deviceHostname ?? q.deviceId.slice(0, 8)
                    : '本机'
                return (
                  <span key={`${q.chatId}:${q.requestId ?? idx}`} className={styles.quoteChip}>
                    <span>
                      @{hostLabel} · {q.title ?? q.chatId}
                    </span>
                    <button
                      type="button"
                      className={styles.quoteRemove}
                      aria-label={`移除引用 ${q.title ?? q.chatId}`}
                      onClick={() => setQuotes(prev => prev.filter((_, i) => i !== idx))}
                    >
                      ×
                    </button>
                  </span>
                )
              })}
            </div>
          ) : null}
          <textarea
            aria-label="向 Host Agent 发送消息"
            className={styles.composerInput}
            rows={2}
            value={draftText}
            disabled={!ready || state.unsupported}
            placeholder={
              !online
                ? '设备离线'
                : state.unsupported
                  ? '升级设备 broker 后可用'
                  : props.scope.kind === 'device'
                    ? '向设备 Host Agent 下达指令（可调度集群在线设备）…（Enter 发送，Shift+Enter 换行）'
                    : '向项目 Host Agent 下达指令…（Enter 发送，Shift+Enter 换行）'
            }
            onChange={event => setDraftText(event.target.value)}
            onKeyDown={event => {
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault()
                if (!actionDisabled && !isRunning && draftText.trim()) {
                  void handleSend()
                }
              }
            }}
          />
          <div className={styles.composerBar}>
            <select
              aria-label="选择路由模型"
              className={styles.modelSelect}
              value={selectedModelValue}
              disabled={actionDisabled}
              onChange={event => {
                if (!conn) return
                const raw = event.target.value
                const [providerId, model] = raw.split('::')
                void state.runAction(async isStillCurrent => {
                  const res = await conn.hostAgent.configure(props.deviceId, {
                    scope: props.scope,
                    modelSelection: providerId && model ? { providerId, model } : {},
                  })
                  if (isStillCurrent()) state.setSummary(res.summary)
                }, '已更新模型')
              }}
            >
              <option value="">
                自动路由（{state.summary?.resolvedModel ?? '默认'}）
              </option>
              {state.models.map(m => (
                <option key={`${m.providerId}::${m.model}`} value={`${m.providerId}::${m.model}`}>
                  {m.providerName} · {m.label ?? m.model}
                </option>
              ))}
            </select>

            {isRunning ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                disabled={!ready}
                onClick={() => {
                  if (!conn) return
                  void state.runAction(async () => {
                    await conn.hostAgent.abort(props.deviceId, props.scope)
                  }, '已中止')
                }}
              >
                停止
              </button>
            ) : (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={actionDisabled || !draftText.trim()}
                onClick={() => void handleSend()}
              >
                发送
              </button>
            )}
          </div>
        </div>
      </div>

      {extrasModal !== null ? (
        <HostAgentExtrasModal
          kind={extrasModal}
          title={props.title}
          scope={props.scope}
          disabled={actionDisabled}
          jobs={state.crons}
          recentRuns={state.recentRuns}
          proposals={state.proposals}
          memoryDraft={state.memoryDraft}
          onMemoryChange={state.setMemoryDraft}
          onSaveMemory={async () => {
            if (!conn) return
            await state.runAction(async isStillCurrent => {
              const res = await conn.hostAgent.configure(props.deviceId, {
                scope: props.scope,
                memory: state.memoryDraft,
              })
              if (isStillCurrent()) state.setSummary(res.summary)
            }, '已保存长期记忆')
          }}
          onUpsertCron={job =>
            state.runAction(async () => {
              if (!conn) return
              await conn.hostAgent.upsertCron(props.deviceId, job)
              await state.reloadAll()
            }, '已保存定时任务')
          }
          onToggleCron={(jobId, enabled) =>
            state.runAction(async () => {
              if (!conn) return
              await conn.hostAgent.toggleCron(props.deviceId, jobId, enabled)
              await state.reloadAll()
            })
          }
          onDeleteCron={jobId =>
            state.runAction(async () => {
              if (!conn) return
              await conn.hostAgent.deleteCron(props.deviceId, jobId)
              await state.reloadAll()
            }, '已删除定时任务')
          }
          onRunCronNow={jobId =>
            state.runAction(async () => {
              if (!conn) return
              const res = await conn.hostAgent.runCronNow(props.deviceId, jobId)
              await state.reloadAll()
              props.onToast(`巡检执行完成：${res.run.status}`)
            })
          }
          onApproveProposal={handleApproveProposal}
          onRejectProposal={handleRejectProposal}
          onClose={() => setExtrasModal(null)}
        />
      ) : null}

      {previewTarget !== null ? (
        <RemoteTaskPreviewDrawer
          target={previewTarget}
          connection={props.connection}
          connectionOpen={props.connectionOpen}
          online={!previewTarget.isRemote || deviceById.get(previewTarget.deviceId)?.status !== 'offline'}
          onClose={() => setPreviewTarget(null)}
          onQuote={() => {
            appendQuote({
              kind: 'task',
              deviceId: previewTarget.deviceId,
              deviceHostname: previewTarget.deviceHostname,
              chatId: previewTarget.chatId,
              projectPath: previewTarget.projectPath,
              title: previewTarget.title,
            })
            setPreviewTarget(null)
          }}
          onOpenProject={() =>
            openTaskInWorkspace(
              previewTarget.deviceId,
              previewTarget.projectPath,
              previewTarget.chatId,
            )
          }
        />
      ) : null}
    </>
  )

  return (
    <div
      className={styles.root}
      data-testid={props.variant === 'page' ? 'device-host-agent-view' : 'project-host-agent-view'}
    >
      {props.variant === 'page' ? <div className={styles.pageShell}>{inner}</div> : inner}
    </div>
  )
}
