import type { EngineName, HostAgentScope } from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { Splitter } from '../../layout'
import { DEFAULT_WORKSPACE_LAYOUT, WORKSPACE_LIMITS } from '../../state/workspaceState'
import { loadChatImagePreview } from '../chat/chatImages'
import { HostCanvasView, type HostCanvasTabId } from './HostCanvasView'
import { HostControlPanel } from './HostControlPanel'
import { HostGovernancePanel } from './HostGovernancePanel'
import styles from './HostWorkspace.module.css'
import type { HostAgentSessionState } from './useHostAgentSession'

export type HostSideTab = 'control' | 'governance' | 'files' | 'scm'

export interface HostWorkspaceRightPaneProps {
  projectName: string
  deviceId: string
  scope: HostAgentScope
  connection: UiConnection | null
  ready: boolean
  session: HostAgentSessionState
  sideTab: HostSideTab
  canvasTab: HostCanvasTabId
  treeCollapsed: boolean
  treeWidth: number
  onSideTabChange: (tab: HostSideTab) => void
  onCanvasTabChange: (tab: HostCanvasTabId) => void
  onTreeWidth: (width: number) => void
  onToggleTree: () => void
  onShowTree: () => void
  onFocusDecision: (decisionKey: string) => void
  onEnterTask: (chatId: string, projectPath: string) => void
  onArchiveTask?: (chatId: string) => void
  onOpenFile?: (path: string) => void
  onToast: (message: string) => void
  /** 当用户切到「项目文件」或「主分支 Git」时展示已挂载的 EditorWorkspace。 */
  editorSlot: ReactNode
}

export function HostWorkspaceRightPane(props: HostWorkspaceRightPaneProps): ReactNode {
  const [openTabs, setOpenTabs] = useState<HostCanvasTabId[]>(['overview'])

  useEffect(() => {
    setOpenTabs(prev => (prev.includes(props.canvasTab) ? prev : [...prev, props.canvasTab]))
  }, [props.canvasTab])

  const state = props.session
  const conn = props.connection
  const isRunning = state.summary?.turnState === 'running'
  const actionDisabled = !props.ready || state.loading || state.busyAction || state.unsupported
  const tasks = state.board?.activeTasks ?? []
  const decisions = state.board?.pendingDecisions ?? []
  const pendingProposalsCount = state.proposals.filter(p => p.status === 'pending').length
  const enabledCronsCount = state.crons.filter(j => j.enabled).length

  const isEditorTab = props.sideTab === 'files' || props.sideTab === 'scm'

  const clickTab = (target: HostSideTab): void => {
    if (props.sideTab === target && !props.treeCollapsed && !isEditorTab) {
      props.onToggleTree()
      return
    }
    props.onSideTabChange(target)
    if (props.treeCollapsed) props.onShowTree()
  }

  const openCanvasTab = (tab: HostCanvasTabId): void => {
    setOpenTabs(prev => (prev.includes(tab) ? prev : [...prev, tab]))
    props.onCanvasTabChange(tab)
    if (isEditorTab) {
      props.onSideTabChange(tab === 'memory' || tab === 'crons' ? 'governance' : 'control')
    }
  }

  const closeCanvasTab = (tab: HostCanvasTabId): void => {
    if (tab === 'overview') return
    setOpenTabs(prev => {
      const next = prev.filter(t => t !== tab)
      if (props.canvasTab === tab) {
        props.onCanvasTabChange(next[next.length - 1] ?? 'overview')
      }
      return next.length > 0 ? next : ['overview']
    })
  }

  const handleApproveProposal = async (
    proposalId: string,
    opts: { userNote?: string; engine?: EngineName },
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

  const handleSaveMemory = async (): Promise<void> => {
    if (!conn) return
    await state.runAction(async isStillCurrent => {
      const res = await conn.hostAgent.configure(props.deviceId, {
        scope: props.scope,
        memory: state.memoryDraft,
      })
      if (isStillCurrent()) state.setSummary(res.summary)
    }, '已保存长期记忆')
  }

  const handleCompress = async (): Promise<void> => {
    if (!conn) return
    await state.runAction(async isStillCurrent => {
      const res = await conn.hostAgent.compress(props.deviceId, props.scope)
      if (isStillCurrent()) {
        state.setSummary(prev => (prev ? { ...prev, compression: res.compression } : prev))
        props.onToast(`已压缩上下文（${res.compression.estimatedTokens} tokens）`)
      }
    })
  }

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      if (conn === null) return Promise.reject(new Error('not connected'))
      return loadChatImagePreview(conn, props.deviceId, path, mimeType)
    },
    [conn, props.deviceId],
  )

  return (
    <div className={styles.hostPane} data-testid="host-workspace-right-pane">
      <nav className={styles.actbar} role="tablist" aria-label="Host Agent 工作区视图">
        <button
          type="button"
          role="tab"
          aria-selected={props.sideTab === 'control' && !props.treeCollapsed}
          className={`${styles.actBtn} ${props.sideTab === 'control' && !props.treeCollapsed ? styles.actBtnOn : ''}`}
          title="项目总控（活跃任务与待审提案）"
          aria-label="项目总控"
          onClick={() => clickTab('control')}
        >
          <Icon name="agent" />
          {decisions.length > 0 ? (
            <span className={styles.actDot} aria-hidden="true" />
          ) : pendingProposalsCount > 0 ? (
            <span className={styles.actBadge}>{pendingProposalsCount}</span>
          ) : null}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={props.sideTab === 'governance' && !props.treeCollapsed}
          className={`${styles.actBtn} ${props.sideTab === 'governance' && !props.treeCollapsed ? styles.actBtnOn : ''}`}
          title="巡检与记忆（定时巡检 / memory.md / 上下文压缩）"
          aria-label="巡检与记忆"
          onClick={() => clickTab('governance')}
        >
          <Icon name="worktree" />
          {enabledCronsCount > 0 ? <span className={styles.actBadge}>{enabledCronsCount}</span> : null}
        </button>

        <div className={styles.actSep} />

        <button
          type="button"
          role="tab"
          aria-selected={props.sideTab === 'files'}
          className={`${styles.actBtn} ${props.sideTab === 'files' ? styles.actBtnOn : ''}`}
          title="项目文件（主分支浏览）"
          aria-label="项目文件"
          onClick={() => clickTab('files')}
        >
          <Icon name="file" />
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={props.sideTab === 'scm'}
          className={`${styles.actBtn} ${props.sideTab === 'scm' ? styles.actBtnOn : ''}`}
          title="主分支 Git 状态"
          aria-label="主分支 Git"
          onClick={() => clickTab('scm')}
        >
          <Icon name="git" />
        </button>
      </nav>

      {!isEditorTab ? (
        <>
          {!props.treeCollapsed ? (
            <>
              <aside
                className={styles.sidePane}
                style={{ width: props.treeWidth || DEFAULT_WORKSPACE_LAYOUT.treeWidth }}
              >
                {props.sideTab === 'control' ? (
                  <HostControlPanel
                    tasks={tasks}
                    decisions={decisions}
                    proposals={state.proposals}
                    activeCanvasId={props.canvasTab}
                    disabled={actionDisabled}
                    onOpenOverview={() => openCanvasTab('overview')}
                    onFocusDecision={props.onFocusDecision}
                    onPreviewTask={chatId => openCanvasTab(`task:${chatId}`)}
                    onEnterTask={props.onEnterTask}
                    {...(props.onArchiveTask !== undefined
                      ? { onArchiveTask: props.onArchiveTask }
                      : {})}
                    onInspectProposal={id => openCanvasTab(`proposal:${id}`)}
                  />
                ) : (
                  <HostGovernancePanel
                    jobs={state.crons}
                    memoryDraft={state.memoryDraft}
                    compression={state.summary?.compression}
                    disabled={actionDisabled}
                    isRunning={isRunning}
                    onToggleCron={async (jobId, enabled) => {
                      if (!conn) return
                      await state.runAction(async () => {
                        await conn.hostAgent.toggleCron(props.deviceId, jobId, enabled)
                        await state.reloadAll()
                      })
                    }}
                    onRunCronNow={async jobId => {
                      if (!conn) return
                      await state.runAction(async () => {
                        const res = await conn.hostAgent.runCronNow(props.deviceId, jobId)
                        await state.reloadAll()
                        props.onToast(`巡检执行完成：${res.run.status}`)
                      })
                    }}
                    onManageCrons={() => openCanvasTab('crons')}
                    onOpenMemoryEditor={() => openCanvasTab('memory')}
                    onCompressContext={handleCompress}
                  />
                )}
              </aside>
              <Splitter
                orientation="vertical"
                value={props.treeWidth}
                min={WORKSPACE_LIMITS.treeWidth.min}
                max={WORKSPACE_LIMITS.treeWidth.max}
                onChange={props.onTreeWidth}
                label="调整 Host 侧栏宽度"
              />
            </>
          ) : null}

          <HostCanvasView
            projectName={props.projectName}
            scope={props.scope}
            activeTab={props.canvasTab}
            openTabs={openTabs}
            tasks={tasks}
            decisions={decisions}
            proposals={state.proposals}
            jobs={state.crons}
            recentRuns={state.recentRuns}
            memoryDraft={state.memoryDraft}
            disabled={actionDisabled}
            onSelectTab={openCanvasTab}
            onCloseTab={closeCanvasTab}
            onOpenGovernance={() => props.onSideTabChange('governance')}
            {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
            loadImage={loadImage}
            onFocusDecision={props.onFocusDecision}
            onEnterTask={props.onEnterTask}
            onApproveProposal={handleApproveProposal}
            onRejectProposal={handleRejectProposal}
            onMemoryChange={state.setMemoryDraft}
            onSaveMemory={handleSaveMemory}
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
          />
        </>
      ) : null}

      <div className={isEditorTab ? styles.embeddedEditor : styles.hiddenPane}>
        {props.editorSlot}
      </div>
    </div>
  )
}
