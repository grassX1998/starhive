import {
  isTargetInBotScope,
  type BotDefinition,
  type BotTagsRecord,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type DeviceSummary,
  type HostAgentStateBoard,
  type Project,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
  type SessionReviewSuggestion,
} from '@starhive/protocol'
import { useMemo, type ReactNode } from 'react'

import { basename } from '../../copy'
import { Icon } from '../../icons'
import { Button } from '../../ui'
import { CronPanel } from '../hostAgent/CronPanel'
import { FlowPanel } from './FlowPanel'

export type BotDrawerTab = 'tasks' | 'flow' | 'scope'

export interface BotRightDrawerProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  tags: BotTagsRecord
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  hostOffline: boolean
  activeTab: BotDrawerTab
  onTabChange: (tab: BotDrawerTab) => void
  onClose: () => void
  board: HostAgentStateBoard | null
  crons: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  flows?: readonly ScenarioFlow[]
  flowRuns?: readonly ScenarioFlowRunRecord[]
  memoryDraft: string
  onMemoryDraftChange: (next: string) => void
  onSaveMemory: (content: string) => Promise<boolean>
  onCompressNow: () => Promise<void>
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onEditBot?: () => void
  onUpsertCron: (job: CronJobUpsertInput) => Promise<boolean>
  onToggleCron: (jobId: string, enabled: boolean) => Promise<boolean>
  onDeleteCron: (jobId: string) => Promise<boolean>
  onRunCronNow: (jobId: string) => Promise<boolean>
  onUpsertFlow?: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
  onToggleFlow?: (flowId: string, enabled: boolean) => Promise<boolean>
  onDeleteFlow?: (flowId: string) => Promise<boolean>
  onRunFlowNow?: (flowId: string) => Promise<boolean>
  onReviewSessionNow?: () => Promise<SessionReviewSuggestion[]>
  busyAction: boolean
}

/**
 * Scenario Bot 右侧按需上下文抽屉（L2 渐进披露）：
 * - `任务`：当前 Bot 领地内的活跃任务列表 + 一键下钻进入项目工作区 + 同领地协作提示；
 * - `Flow`：该 Bot 挂载的自动化流程/定时任务（复用 CronPanel）；
 * - `领地与记忆`：宿主设备展示/迁移入口、设备/项目/标签领地概览、场景 memory.md 编辑与上下文压缩。
 */
export function BotRightDrawer(props: BotRightDrawerProps): ReactNode {
  const { bot, allBots, tags, devices, projects, hostOffline, activeTab, onTabChange } = props
  const deviceNameById = useMemo(
    () => new Map(devices.map(d => [d.deviceId, d.hostname])),
    [devices],
  )
  const scopedProjects = useMemo(
    () =>
      projects.filter(p =>
        isTargetInBotScope(bot, { deviceId: p.deviceId, projectPath: p.path }, tags),
      ),
    [bot, projects, tags],
  )
  const overlappingBots = useMemo(() => {
    if (bot.kind !== 'scenario') return []
    const out: BotDefinition[] = []
    for (const other of allBots) {
      if (other.id === bot.id || other.archived === true || other.kind !== 'scenario') continue
      const sharesProject = scopedProjects.some(p =>
        isTargetInBotScope(other, { deviceId: p.deviceId, projectPath: p.path }, tags),
      )
      const sharesDevice = (bot.scope.deviceIds ?? []).some(id =>
        isTargetInBotScope(other, { deviceId: id }, tags),
      )
      if (sharesProject || sharesDevice) out.push(other)
    }
    return out
  }, [allBots, bot, scopedProjects, tags])

  const tasks = props.board?.activeTasks ?? []
  const hostName = deviceNameById.get(bot.hostDeviceId) ?? bot.hostDeviceId

  return (
    <aside
      data-testid="bot-right-drawer"
      aria-label="Bot 上下文抽屉"
      style={{
        width: 340,
        minWidth: 280,
        maxWidth: 420,
        borderLeft: '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        background: 'var(--bg-elevated, var(--bg-panel, transparent))',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          padding: '8px 10px',
          borderBottom: '1px solid var(--border-subtle, rgba(127,127,127,0.18))',
        }}
      >
        <div role="tablist" aria-label="抽屉标签" style={{ display: 'flex', gap: 4, flex: 1 }}>
          <Button
            role="tab"
            variant={activeTab === 'tasks' ? 'primary' : 'default'}
            aria-selected={activeTab === 'tasks'}
            onClick={() => onTabChange('tasks')}
            data-testid="bot-drawer-tab-tasks"
          >
            任务 ({tasks.length})
          </Button>
          <Button
            role="tab"
            variant={activeTab === 'flow' ? 'primary' : 'default'}
            aria-selected={activeTab === 'flow'}
            onClick={() => onTabChange('flow')}
            data-testid="bot-drawer-tab-flow"
          >
            Flow ({(props.flows?.length ?? 0) + props.crons.length})
          </Button>
          <Button
            role="tab"
            variant={activeTab === 'scope' ? 'primary' : 'default'}
            aria-selected={activeTab === 'scope'}
            onClick={() => onTabChange('scope')}
            data-testid="bot-drawer-tab-scope"
          >
            领地与记忆
          </Button>
        </div>
        <button
          type="button"
          className="ibtn"
          title="收起右侧抽屉"
          aria-label="收起右侧抽屉"
          onClick={props.onClose}
        >
          <Icon name="x" />
        </button>
      </div>

      <div style={{ flex: 1, overflowY: 'auto', padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {activeTab === 'tasks' ? (
          <>
            {tasks.length === 0 ? (
              <div style={{ fontSize: 12, opacity: 0.72, padding: '12px 4px' }}>
                当前没有活跃任务。在左侧对话中下达指令，Bot 会自动按领地派发并追踪任务。
              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {tasks.map(task => {
                  const taskDevice = task.deviceId ?? bot.hostDeviceId
                  const devLabel = deviceNameById.get(taskDevice) ?? taskDevice
                  return (
                    <div
                      key={`${taskDevice}:${task.chatId}`}
                      data-testid={`bot-drawer-task-${task.chatId}`}
                      style={{
                        border: '1px solid var(--border-subtle, rgba(255,255,255,0.1))',
                        borderRadius: 8,
                        padding: '8px 10px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                        <span style={{ fontWeight: 600, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {task.title}
                        </span>
                        <span className="hq-pill neutral" style={{ flexShrink: 0 }}>
                          {task.turnState === 'running' ? '运行中' : '空闲'}
                        </span>
                      </div>
                      <div style={{ fontSize: 11, opacity: 0.75 }}>
                        {devLabel} · {basename(task.projectPath)}
                        {task.branch ? ` · ${task.branch}` : ''}
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <Button
                          onClick={() => props.onEnterTask(task.chatId, task.projectPath, taskDevice)}
                          data-testid={`bot-enter-task-${task.chatId}`}
                        >
                          进入项目工作区 ↗
                        </Button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {overlappingBots.length > 0 ? (
              <div
                data-testid="bot-overlap-hint"
                style={{
                  border: '1px solid var(--border-subtle, rgba(255,255,255,0.1))',
                  borderRadius: 8,
                  padding: '8px 10px',
                  fontSize: 12,
                  opacity: 0.85,
                }}
              >
                <div style={{ fontWeight: 600, marginBottom: 4 }}>同领地协作提示</div>
                <div>
                  与 {overlappingBots.map(b => `「${b.name}」`).join('、')} 共享部分设备或项目；Git 项目默认独立 Worktree 并行，非 Git 原地任务由独占锁防冲突。
                </div>
              </div>
            ) : null}
          </>
        ) : null}

        {activeTab === 'flow' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {props.onUpsertFlow !== undefined ? (
              <FlowPanel
                hostDeviceId={bot.hostDeviceId}
                flows={props.flows ?? []}
                recentRuns={props.flowRuns ?? []}
                disabled={hostOffline || props.busyAction}
                onUpsertFlow={props.onUpsertFlow}
                onToggleFlow={props.onToggleFlow ?? (async () => false)}
                onDeleteFlow={props.onDeleteFlow ?? (async () => false)}
                onRunFlowNow={props.onRunFlowNow ?? (async () => false)}
                {...(props.onReviewSessionNow !== undefined
                  ? { onReviewSessionNow: props.onReviewSessionNow }
                  : {})}
                onApplyMemoryAddition={addition =>
                  props.onSaveMemory(
                    props.memoryDraft.trim().length > 0
                      ? `${props.memoryDraft.trimEnd()}\n${addition}\n`
                      : `${addition}\n`,
                  )
                }
              />
            ) : null}
            {props.crons.length > 0 || props.onUpsertFlow === undefined ? (
              <CronPanel
                scope={{ kind: 'device' }}
                jobs={props.crons}
                recentRuns={props.recentRuns}
                disabled={hostOffline || props.busyAction}
                onUpsert={props.onUpsertCron}
                onToggle={props.onToggleCron}
                onDelete={props.onDeleteCron}
                onRunNow={props.onRunCronNow}
              />
            ) : null}
          </div>
        ) : null}

        {activeTab === 'scope' ? (
          <>
            <div
              style={{
                border: '1px solid var(--border-subtle, rgba(255,255,255,0.1))',
                borderRadius: 8,
                padding: 10,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontWeight: 600, fontSize: 12 }}>宿主与领地</span>
                {bot.kind === 'scenario' && props.onEditBot !== undefined ? (
                  <Button onClick={props.onEditBot} data-testid="bot-drawer-edit-btn">
                    编辑 / 迁移宿主
                  </Button>
                ) : null}
              </div>
              <div style={{ fontSize: 12 }}>
                宿主设备：<strong>{hostName}</strong>{' '}
                <span style={{ opacity: 0.72 }}>({hostOffline ? '离线' : '在线'})</span>
              </div>
              <div style={{ fontSize: 12, opacity: 0.8 }}>
                领地模式：{bot.scope.mode === 'cluster' ? '全集群设备与项目' : `${scopedProjects.length} 个匹配项目`}
              </div>
              {(bot.scope.tags ?? []).length > 0 ? (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {(bot.scope.tags ?? []).map(tag => (
                    <span key={tag} className="hq-pill neutral">
                      #{tag}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontWeight: 600, fontSize: 12 }}>场景长期记忆 (memory.md)</span>
                <Button
                  disabled={hostOffline || props.busyAction}
                  onClick={() => void props.onCompressNow()}
                >
                  压缩上下文
                </Button>
              </div>
              <textarea
                value={props.memoryDraft}
                onChange={e => props.onMemoryDraftChange(e.target.value)}
                disabled={hostOffline}
                rows={10}
                placeholder="记录本场景的运维规范、架构约束与排障经验…"
                style={{
                  width: '100%',
                  resize: 'vertical',
                  fontFamily: 'var(--font-mono, monospace)',
                  fontSize: 12,
                  padding: 8,
                  borderRadius: 6,
                  border: '1px solid var(--border-subtle, rgba(255,255,255,0.12))',
                  background: 'var(--bg-input, transparent)',
                  color: 'inherit',
                }}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <Button
                  disabled={hostOffline || props.busyAction}
                  onClick={() => void props.onSaveMemory(props.memoryDraft)}
                  data-testid="bot-save-memory-btn"
                >
                  保存记忆
                </Button>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </aside>
  )
}
