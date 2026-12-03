import {
  MAX_HOST_MEMORY_CHARS,
  type DeviceSummary,
  type Project,
} from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { CronPanel } from './CronPanel'
import { DecisionBar } from './DecisionBar'
import styles from './HostAgentDrawer.module.css'
import { ProposalPanel } from './ProposalPanel'
import { useHostAgentDrawer } from './useHostAgentDrawer'

export interface HostAgentDrawerProps {
  open: boolean
  connection: UiConnection | null
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  initialDeviceId?: string
  initialProjectPath?: string
  onClose: () => void
  onToast: (message: string) => void
}

type DrawerTab = 'chat' | 'proposals' | 'crons' | 'memory'

export function HostAgentDrawer(props: HostAgentDrawerProps): ReactNode {
  const [tab, setTab] = useState<DrawerTab>('chat')
  const [draftText, setDraftText] = useState('')
  const bodyEndRef = useRef<HTMLDivElement | null>(null)

  const state = useHostAgentDrawer({
    open: props.open,
    connection: props.connection,
    devices: props.devices,
    ...(props.initialDeviceId !== undefined ? { initialDeviceId: props.initialDeviceId } : {}),
    ...(props.initialProjectPath !== undefined
      ? { initialProjectPath: props.initialProjectPath }
      : {}),
    onToast: props.onToast,
  })

  const deviceProjects = useMemo(
    () => props.projects.filter(p => p.deviceId === state.deviceId),
    [props.projects, state.deviceId],
  )

  useEffect(() => {
    if (!props.open) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') props.onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [props.open, props.onClose])

  useEffect(() => {
    if (tab === 'chat') {
      bodyEndRef.current?.scrollIntoView?.({ behavior: 'smooth' })
    }
  }, [state.entries.length, state.streamingText, tab])

  if (!props.open) return null

  const conn = props.connection
  const isRunning = state.summary?.turnState === 'running'
  const actionDisabled = !conn || !state.deviceId || state.loading || state.busyAction
  const pendingProposals = state.proposals.filter(p => p.status === 'pending').length
  const pendingDecisions = state.board?.pendingDecisions ?? []

  const selectedModelValue =
    state.summary?.modelSelection.providerId && state.summary?.modelSelection.model
      ? `${state.summary.modelSelection.providerId}::${state.summary.modelSelection.model}`
      : ''

  const handleSend = async (): Promise<void> => {
    const text = draftText.trim()
    if (!conn || !state.deviceId || !text) return
    const ok = await state.runAction(async () => {
      await conn.hostAgent.send(state.deviceId, state.scope, text)
    })
    if (ok) setDraftText('')
  }

  return (
    <div
      className={styles.overlay}
      role="dialog"
      aria-modal="true"
      aria-label="Starhive Host Agent 管家"
      onClick={e => {
        if (e.target === e.currentTarget) props.onClose()
      }}
    >
      <div className={styles.drawer} data-testid="host-agent-drawer">
        <div className={styles.header}>
          <div className={styles.title}>
            <span>{state.summary?.title ?? 'Host Agent 管家'}</span>
            {isRunning ? <span className={styles.badge}>思考与编排中…</span> : null}
          </div>

          <select
            aria-label="选择设备"
            className={styles.select}
            value={state.deviceId}
            onChange={e => state.selectDevice(e.target.value)}
          >
            {props.devices.map(d => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.hostname} ({d.status === 'online' ? '在线' : '离线'})
              </option>
            ))}
          </select>

          <select
            aria-label="选择管家作用域"
            className={styles.select}
            value={state.scope.kind === 'device' ? '__device__' : state.scope.projectPath}
            onChange={e => {
              const val = e.target.value
              state.selectScope(
                val === '__device__' ? { kind: 'device' } : { kind: 'project', projectPath: val },
              )
            }}
          >
            <option value="__device__">设备管家 (Device)</option>
            {deviceProjects.map(p => (
              <option key={p.path} value={p.path}>
                项目: {p.path.split(/[\\/]/).filter(Boolean).slice(-1)[0] ?? p.path}
              </option>
            ))}
          </select>

          <select
            aria-label="选择路由模型"
            className={styles.select}
            value={selectedModelValue}
            disabled={actionDisabled}
            onChange={e => {
              if (!conn || !state.deviceId) return
              const raw = e.target.value
              const [providerId, model] = raw.split('::')
              void state.runAction(async isStillCurrent => {
                const res = await conn.hostAgent.configure(state.deviceId, {
                  scope: state.scope,
                  modelSelection: providerId && model ? { providerId, model } : {},
                })
                if (isStillCurrent()) state.setSummary(res.summary)
              }, '已更新 Host Agent 模型路由')
            }}
          >
            <option value="">
              自动路由（{state.summary?.resolvedProviderId ?? 'magpie'}/
              {state.summary?.resolvedModel ?? '默认'}）
            </option>
            {state.models.map(m => (
              <option key={`${m.providerId}::${m.model}`} value={`${m.providerId}::${m.model}`}>
                {m.providerName} · {m.label ?? m.model} ({m.protocol})
              </option>
            ))}
          </select>

          <button type="button" className={styles.btn} onClick={props.onClose}>
            关闭
          </button>
        </div>

        <div className={styles.statsBar}>
          <span>活跃任务：{state.board?.activeTasks.length ?? 0}</span>
          <span>待决策：{pendingDecisions.length}</span>
          <span>待确认提案：{pendingProposals}</span>
          <span>启用定时：{state.crons.filter(c => c.enabled).length}</span>
          <span>
            上下文：{state.summary?.compression.estimatedTokens ?? 0} /{' '}
            {state.summary?.compression.hardBudgetTokens ?? 24000} tokens（折叠{' '}
            {state.summary?.compression.compressedSpans ?? 0} 段）
          </span>
          <button
            type="button"
            className={styles.btn}
            style={{ marginLeft: 'auto' }}
            disabled={actionDisabled || isRunning}
            onClick={() => {
              if (!conn || !state.deviceId) return
              void state.runAction(async isStillCurrent => {
                const res = await conn.hostAgent.compress(state.deviceId, state.scope)
                if (isStillCurrent()) {
                  state.setSummary(prev => (prev ? { ...prev, compression: res.compression } : prev))
                  props.onToast(`已完成 DCP 压缩，当前估算 ${res.compression.estimatedTokens} tokens`)
                }
              })
            }}
          >
            立即 DCP 压缩
          </button>
        </div>

        <DecisionBar
          decisions={pendingDecisions}
          disabled={actionDisabled}
          onAnswerApproval={(chatId, requestId, decision) =>
            state.runAction(async () => {
              if (!conn || !state.deviceId) return
              await conn.approveChat(state.deviceId, chatId, requestId, decision)
              await state.reloadAll()
            }, '已转发审批决策给子任务')
          }
          onAnswerQuestion={(chatId, requestId, questionKey, answerValue) =>
            state.runAction(async () => {
              if (!conn || !state.deviceId) return
              await conn.chatAnswer(state.deviceId, chatId, requestId, {
                answers: { [questionKey]: [answerValue] },
              })
              await state.reloadAll()
            }, '已转发回复给子任务')
          }
        />

        <div className={styles.tabs} role="tablist" aria-label="Host Agent 功能标签">
          {(
            [
              ['chat', '管家对话'],
              ['proposals', `待确认提案 (${pendingProposals})`],
              ['crons', `定时任务 (${state.crons.length})`],
              ['memory', '长期记忆 (memory.md)'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`${styles.tab} ${tab === id ? styles.tabActive : ''}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className={styles.body}>
          {state.errorMsg ? <div className={styles.msgError}>{state.errorMsg}</div> : null}
          {state.loading && state.entries.length === 0 ? (
            <div className={styles.muted}>正在加载管家状态…</div>
          ) : null}

          {tab === 'chat' ? (
            <>
              {state.entries.length === 0 && !state.loading ? (
                <div className={styles.card}>
                  <strong>
                    我是本{state.scope.kind === 'device' ? '设备' : '项目'}的常驻 Host Agent 管家
                  </strong>
                  <span className={styles.muted}>
                    我不会直接读写代码文件，只负责帮你统筹所有 Task 进度、转发待决策问题、管理提案与定时巡检。
                  </span>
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
                      [后台事件 · {entry.source}] {entry.summary}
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
                    <div>{entry.text}</div>
                    {entry.toolCalls && entry.toolCalls.length > 0 ? (
                      <div className={styles.toolBox}>
                        {entry.toolCalls.map(tc => (
                          <div key={tc.callId}>
                            {tc.isError ? '❌' : '🔧'} {tc.name}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                )
              })}

              {state.streamingText || state.liveTools.length > 0 ? (
                <div className={styles.msgAssistant}>
                  {state.streamingText || '正在调用控制面工具…'}
                  {state.liveTools.length > 0 ? (
                    <div className={styles.toolBox}>
                      {state.liveTools.map(t => (
                        <div key={t.callId}>
                          {t.done ? (t.isError ? '❌' : '✓') : '⏳'} {t.name}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div ref={bodyEndRef} />
            </>
          ) : tab === 'proposals' ? (
            <ProposalPanel
              proposals={state.proposals}
              disabled={actionDisabled}
              onApprove={async (proposalId, opts) => {
                await state.runAction(async () => {
                  if (!conn || !state.deviceId) return
                  const res = await conn.hostAgent.approveProposal(state.deviceId, {
                    scope: state.scope,
                    proposalId,
                    ...opts,
                  })
                  props.onToast(`已确认方案并派发隔离任务 ${res.taskChatId}`)
                })
              }}
              onReject={async (proposalId, opts) => {
                await state.runAction(async () => {
                  if (!conn || !state.deviceId) return
                  await conn.hostAgent.rejectProposal(state.deviceId, {
                    scope: state.scope,
                    proposalId,
                    ...opts,
                  })
                }, '已驳回提案并写入去重清单')
              }}
            />
          ) : tab === 'crons' ? (
            <CronPanel
              scope={state.scope}
              jobs={state.crons}
              recentRuns={state.recentRuns}
              disabled={actionDisabled}
              onUpsert={job =>
                state.runAction(async () => {
                  if (!conn || !state.deviceId) return
                  await conn.hostAgent.upsertCron(state.deviceId, job)
                  await state.reloadAll()
                }, '已保存定时任务')
              }
              onToggle={(jobId, enabled) =>
                state.runAction(async () => {
                  if (!conn || !state.deviceId) return
                  await conn.hostAgent.toggleCron(state.deviceId, jobId, enabled)
                }, enabled ? '已启用定时任务' : '已暂停定时任务')
              }
              onDelete={jobId =>
                state.runAction(async () => {
                  if (!conn || !state.deviceId) return
                  await conn.hostAgent.deleteCron(state.deviceId, jobId)
                  await state.reloadAll()
                }, '已删除定时任务')
              }
              onRunNow={jobId =>
                state.runAction(async () => {
                  if (!conn || !state.deviceId) return
                  const res = await conn.hostAgent.runCronNow(state.deviceId, jobId)
                  props.onToast(`试跑结束：${res.run.status}`)
                  await state.reloadAll()
                })
              }
            />
          ) : (
            <div className={styles.card}>
              <strong>长期记忆（memory.md · 上限 {MAX_HOST_MEMORY_CHARS} 字符）</strong>
              <span className={styles.muted}>
                用于保存你的长期偏好、项目架构红线与自动化约束，常驻 Layer 0 缓存前缀。
              </span>
              <textarea
                aria-label="长期记忆内容"
                className={styles.input}
                rows={10}
                maxLength={MAX_HOST_MEMORY_CHARS}
                value={state.memoryDraft}
                onChange={e => state.setMemoryDraft(e.target.value)}
              />
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className={styles.muted}>
                  {state.memoryDraft.length} / {MAX_HOST_MEMORY_CHARS}
                </span>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={actionDisabled || state.memoryDraft.length > MAX_HOST_MEMORY_CHARS}
                  onClick={() => {
                    if (!conn || !state.deviceId) return
                    void state.runAction(async isStillCurrent => {
                      const res = await conn.hostAgent.configure(state.deviceId, {
                        scope: state.scope,
                        memory: state.memoryDraft,
                      })
                      if (isStillCurrent()) state.setSummary(res.summary)
                    }, '已保存长期记忆')
                  }}
                >
                  保存记忆
                </button>
              </div>
            </div>
          )}
        </div>

        {tab === 'chat' ? (
          <div className={styles.composer}>
            <textarea
              aria-label="输入管家指令"
              className={styles.input}
              placeholder="输入需求、查进度、配置定时任务或拍板决策… (Enter 发送，Shift+Enter 换行)"
              value={draftText}
              onChange={e => setDraftText(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void handleSend()
                }
              }}
            />
            {isRunning ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                onClick={() => {
                  if (!conn || !state.deviceId) return
                  void state.runAction(async () => {
                    await conn.hostAgent.abort(state.deviceId, state.scope)
                  }, '已发送中止信号')
                }}
              >
                中止
              </button>
            ) : (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPrimary}`}
                disabled={actionDisabled || draftText.trim().length === 0}
                onClick={() => void handleSend()}
              >
                发送
              </button>
            )}
          </div>
        ) : null}
      </div>
    </div>
  )
}
