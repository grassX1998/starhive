import type { DeviceSummary, HostAgentScope } from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { loadChatImagePreview } from '../chat/chatImages'
import { MarkdownView } from '../chat/MarkdownView'
import { DecisionBar } from './DecisionBar'
import { HostAgentExtrasModal, type HostAgentExtrasKind } from './HostAgentExtrasModal'
import {
  HostAgentFilePreviewModal,
  type HostAgentPreviewTarget,
} from './HostAgentFilePreviewModal'
import styles from './HostAgentView.module.css'
import { ProposalPanel } from './ProposalPanel'
import { useHostAgentSession } from './useHostAgentSession'

export interface HostAgentViewProps {
  variant: 'column' | 'page'
  deviceId: string
  device: DeviceSummary | undefined
  scope: HostAgentScope
  title: string
  connection: UiConnection | null
  connectionOpen: boolean
  sidebarVisible?: boolean
  onShowSidebar?: () => void
  onOpenUpdates?: () => void
  onOpenFile?: (path: string, line?: number) => void
  onToast: (message: string) => void
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

/**
 * 嵌入式极简 Host Agent 对话视图：
 * - `column`：直接嵌入项目工作区左侧对话列（Project Host Agent）；
 * - `page`：直接嵌入主内容区（Device Host Agent）；
 * - 主体以对话为主，待决策/待审提案按需内联浮现，定时任务/长期记忆/上下文压缩收进右上角轻量菜单。
 */
export function HostAgentView(props: HostAgentViewProps): ReactNode {
  const [draftText, setDraftText] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const [extrasModal, setExtrasModal] = useState<HostAgentExtrasKind | null>(null)
  const [previewHistory, setPreviewHistory] = useState<HostAgentPreviewTarget[]>([])
  const bodyEndRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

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
    setMenuOpen(false)
    setExtrasModal(null)
    setPreviewHistory([])
  }, [props.deviceId, props.scope])

  useEffect(() => {
    bodyEndRef.current?.scrollIntoView?.({ behavior: 'smooth' })
  }, [state.entries.length, state.streamingText])

  useEffect(() => {
    if (!menuOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [menuOpen])

  const conn = props.connection
  const isRunning = state.summary?.turnState === 'running'
  const actionDisabled = !ready || state.loading || state.busyAction || state.unsupported
  const pendingDecisions = state.board?.pendingDecisions ?? []
  const pendingProposals = state.proposals.filter(item => item.status === 'pending')
  const enabledCronsCount = state.crons.filter(item => item.enabled).length

  const selectedModelValue =
    state.summary?.modelSelection.providerId && state.summary?.modelSelection.model
      ? `${state.summary.modelSelection.providerId}::${state.summary.modelSelection.model}`
      : ''

  const handleSend = async (): Promise<void> => {
    const text = draftText.trim()
    if (!conn || !ready || !text) return
    const ok = await state.runAction(async () => {
      await conn.hostAgent.send(props.deviceId, props.scope, text)
    })
    if (ok) setDraftText('')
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

  const baseDir =
    props.scope.kind === 'project' ? props.scope.projectPath : props.device?.home
  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      if (conn === null || !props.connectionOpen) {
        return Promise.reject(new Error('offline'))
      }
      return loadChatImagePreview(
        conn,
        props.deviceId,
        path,
        mimeType,
        MAX_PREVIEW_IMAGE_BYTES,
      )
    },
    [conn, props.connectionOpen, props.deviceId],
  )
  const externalOpenFile = props.onOpenFile
  const handleOpenFile = useCallback(
    (path: string, line?: number): void => {
      if (externalOpenFile !== undefined) {
        externalOpenFile(path, line)
        return
      }
      setPreviewHistory(prev => {
        const next: HostAgentPreviewTarget = line === undefined ? { path } : { path, line }
        const top = prev[prev.length - 1]
        if (top?.path === next.path && top?.line === next.line) return prev
        return [...prev, next]
      })
    },
    [externalOpenFile],
  )
  const activePreview =
    previewHistory.length > 0 ? previewHistory[previewHistory.length - 1] : undefined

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
          {isRunning ? <span className={styles.runningDot} title="思考中" /> : null}
        </div>

        <div className={styles.menuAnchor} ref={menuRef}>
          <button
            type="button"
            className={styles.menuTrigger}
            aria-label="Host Agent 选项"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            disabled={!ready || state.unsupported}
            onClick={() => setMenuOpen(open => !open)}
          >
            <span>···</span>
            {enabledCronsCount > 0 ? (
              <span className={styles.menuBadge} title={`${enabledCronsCount} 个定时任务启用中`}>
                {enabledCronsCount}
              </span>
            ) : null}
          </button>

          {menuOpen ? (
            <div className={styles.popover} role="menu" data-testid="host-agent-menu">
              <button
                type="button"
                role="menuitem"
                className={styles.popoverItem}
                onClick={() => {
                  setMenuOpen(false)
                  setExtrasModal('crons')
                }}
              >
                <span>定时任务</span>
                <span className={styles.popoverMeta}>{state.crons.length}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className={styles.popoverItem}
                onClick={() => {
                  setMenuOpen(false)
                  setExtrasModal('memory')
                }}
              >
                <span>长期记忆 (memory.md)</span>
                <span className={styles.popoverMeta}>
                  {state.memoryDraft.trim().length > 0 ? '已配置' : '空'}
                </span>
              </button>
              {state.proposals.length > 0 ? (
                <button
                  type="button"
                  role="menuitem"
                  className={styles.popoverItem}
                  onClick={() => {
                    setMenuOpen(false)
                    setExtrasModal('proposals')
                  }}
                >
                  <span>全部提案</span>
                  <span className={styles.popoverMeta}>{state.proposals.length}</span>
                </button>
              ) : null}
              <div className={styles.popoverDivider} />
              <button
                type="button"
                role="menuitem"
                className={styles.popoverItem}
                disabled={actionDisabled || isRunning}
                onClick={() => {
                  setMenuOpen(false)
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
              >
                <span>压缩上下文</span>
                <span className={styles.popoverMeta}>
                  {formatCompactTokens(state.summary?.compression.estimatedTokens ?? 0)} /{' '}
                  {formatCompactTokens(state.summary?.compression.hardBudgetTokens ?? 24000)}
                </span>
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div className={styles.messages} data-testid="host-agent-messages">
        {!online ? (
          <div className={styles.empty}>
            <div className={styles.emptyTitle}>设备离线</div>
            <div className={styles.emptyHint}>
              {props.device?.hostname ?? props.deviceId} 当前离线，恢复连接后即可与 Host Agent 对话。
            </div>
          </div>
        ) : state.unsupported ? (
          <div className={styles.empty}>
            <div className={styles.emptyTitle}>需要升级设备版本</div>
            <div className={styles.emptyHint}>
              当前设备的 broker 尚未支持 Host Agent（hostAgent.v1），升级后即可直接对话编排任务。
            </div>
            {props.onOpenUpdates ? (
              <div className={styles.emptyActions}>
                <button type="button" className={styles.btn} onClick={props.onOpenUpdates}>
                  查看版本与更新
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <>
            {state.errorMsg ? <div className={styles.msgError}>{state.errorMsg}</div> : null}

            {state.loading && state.entries.length === 0 ? (
              <div className={styles.empty}>
                <div className={styles.emptyHint}>正在连接 Host Agent…</div>
              </div>
            ) : null}

            {!state.loading && state.entries.length === 0 && !state.streamingText ? (
              <div className={styles.empty}>
                <div className={styles.emptyTitle}>{props.title}</div>
                <div className={styles.emptyHint}>
                  {props.scope.kind === 'device'
                    ? '当前设备的 Host Agent，可直接统筹跨项目任务、查看进度或委派指令。'
                    : '当前项目的 Host Agent，可直接派发隔离任务、汇总阻塞决策与巡检提案。'}
                </div>
              </div>
            ) : null}

            {state.entries.map(entry => {
              if (entry.kind === 'user') {
                return (
                  <div key={entry.seq} className={styles.msgUser}>
                    {entry.text}
                  </div>
                )
              }
              if (entry.kind === 'system_event') {
                return (
                  <div key={entry.seq} className={styles.msgEvent}>
                    [{entry.source}] {entry.summary}
                  </div>
                )
              }
              if (entry.kind === 'error') {
                return (
                  <div key={entry.seq} className={styles.msgError}>
                    {entry.message}
                  </div>
                )
              }
              return (
                <div key={entry.seq} className={styles.msgAssistant}>
                  <MarkdownView
                    text={entry.text}
                    {...(baseDir !== undefined ? { baseDir } : {})}
                    onOpenFile={handleOpenFile}
                    loadImage={loadImage}
                  />
                  {entry.toolCalls && entry.toolCalls.length > 0 ? (
                    <details className={styles.toolDetails}>
                      <summary>已调用 {entry.toolCalls.length} 个控制面工具</summary>
                      <div className={styles.toolList} style={{ marginTop: 6 }}>
                        {entry.toolCalls.map(tc => (
                          <span key={tc.callId} className={styles.toolChip}>
                            {tc.isError ? '✕' : '✓'} {tc.name}
                          </span>
                        ))}
                      </div>
                    </details>
                  ) : null}
                </div>
              )
            })}

            {state.streamingText || state.liveTools.length > 0 ? (
              <div className={styles.msgAssistant} data-testid="host-agent-streaming">
                {state.liveTools.length > 0 ? (
                  <div className={styles.toolList}>
                    {state.liveTools.map(tool => (
                      <span key={tool.callId} className={styles.toolChip}>
                        {tool.done ? (tool.isError ? '✕' : '✓') : '…'} {tool.name}
                      </span>
                    ))}
                  </div>
                ) : null}
                {state.streamingText ? (
                  <MarkdownView
                    text={state.streamingText}
                    {...(baseDir !== undefined ? { baseDir } : {})}
                    onOpenFile={handleOpenFile}
                    loadImage={loadImage}
                  />
                ) : (
                  <span className={styles.muted}>正在处理…</span>
                )}
              </div>
            ) : null}

            <div ref={bodyEndRef} />
          </>
        )}
      </div>

      {online && !state.unsupported && (pendingDecisions.length > 0 || pendingProposals.length > 0) ? (
        <div className={styles.inlineDock} data-testid="host-agent-inline-dock">
          <DecisionBar
            decisions={pendingDecisions}
            disabled={actionDisabled}
            onAnswerApproval={(chatId, requestId, decision) =>
              state.runAction(async () => {
                if (!conn) return
                await conn.approveChat(props.deviceId, chatId, requestId, decision)
                await state.reloadAll()
              }, '已转发审批决策')
            }
            onAnswerQuestion={(chatId, requestId, questionKey, answerValue) =>
              state.runAction(async () => {
                if (!conn) return
                await conn.chatAnswer(props.deviceId, chatId, requestId, {
                  answers: { [questionKey]: [answerValue] },
                })
                await state.reloadAll()
              }, '已转发回复')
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
                    ? '向设备 Host Agent 下达指令…（Enter 发送，Shift+Enter 换行）'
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

      {activePreview !== undefined ? (
        <HostAgentFilePreviewModal
          connection={conn}
          connectionOpen={props.connectionOpen}
          deviceId={props.deviceId}
          target={activePreview}
          canGoBack={previewHistory.length > 1}
          loadImage={loadImage}
          onOpenFile={handleOpenFile}
          onGoBack={() => setPreviewHistory(prev => prev.slice(0, -1))}
          onClose={() => setPreviewHistory([])}
          onToast={props.onToast}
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
