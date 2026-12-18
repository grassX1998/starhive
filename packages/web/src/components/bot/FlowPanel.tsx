import {
  DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES,
  DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES,
  DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import { Button } from '../../ui'
import hostStyles from '../hostAgent/HostWorkspace.module.css'
import { FlowEditorForm } from './FlowEditorForm'
import { FlowRecentRunsSection } from './FlowRecentRunsSection'

export interface FlowPanelProps {
  hostDeviceId: string
  managedProjects?: readonly string[]
  flows: readonly ScenarioFlow[]
  recentRuns: readonly ScenarioFlowRunRecord[]
  disabled?: boolean
  testId?: string
  onUpsertFlow: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
  onToggleFlow: (flowId: string, enabled: boolean) => Promise<boolean>
  onDeleteFlow: (flowId: string) => Promise<boolean>
  onRunFlowNow: (flowId: string) => Promise<boolean>
}

type FlowFilterKind = 'all' | 'schedule' | 'github_issue' | 'github_workflow_run' | 'event'

function triggerLabel(flow: ScenarioFlow): string {
  if (flow.trigger.kind === 'schedule') return `定时 ${flow.trigger.expr}`
  if (flow.trigger.kind === 'event') return `事件 ${flow.trigger.on}`
  if (flow.trigger.kind === 'github_issue') {
    const src =
      'owner' in flow.trigger.source
        ? `${flow.trigger.source.owner}/${flow.trigger.source.repo}`
        : basename(flow.trigger.source.projectPath)
    return `Issue · ${src}`
  }
  if (flow.trigger.kind === 'github_workflow_run') {
    const src =
      'owner' in flow.trigger.source
        ? `${flow.trigger.source.owner}/${flow.trigger.source.repo}`
        : basename(flow.trigger.source.projectPath)
    const branches = flow.trigger.branches.join(', ')
    return `CI/CD · ${src}${branches ? ` (${branches})` : ''}`
  }
  return `指标 ${flow.trigger.metric}${flow.trigger.op}${flow.trigger.value}%`
}

function securityBadge(flow: ScenarioFlow): { label: string; tone: 'ok' | 'warn' | 'neutral' } {
  const mode = flow.approvalPolicy?.mode ?? 'manual'
  if (flow.sourceTrust === 'untrusted') {
    return { label: '不可信 · 仅分诊', tone: 'warn' }
  }
  if (flow.trigger.kind === 'github_issue') {
    if (mode === 'auto_if_trusted') {
      return { label: '可信自动', tone: 'ok' }
    }
    return { label: '外部仅分诊', tone: 'warn' }
  }
  if (flow.trigger.kind === 'github_workflow_run') {
    if (flow.trigger.autoRerunTransient?.enabled) {
      return {
        label: `自动重跑 ≤${flow.trigger.autoRerunTransient.maxRetriesPerRun}次`,
        tone: 'warn',
      }
    }
    if (mode === 'auto_if_trusted') return { label: '可信自动修复', tone: 'ok' }
    if (mode === 'report_only') return { label: '仅分诊汇报', tone: 'neutral' }
    return { label: '人工审批', tone: 'neutral' }
  }
  if (mode === 'auto_if_trusted') return { label: '可信自动', tone: 'ok' }
  if (mode === 'report_only') return { label: '仅汇报', tone: 'neutral' }
  return { label: '人工审批', tone: 'neutral' }
}

function attentionLabel(notifyWhen: ScenarioFlow['attentionGate']['notifyWhen']): string {
  switch (notifyWhen) {
    case 'always':
      return '始终提醒'
    case 'on_failure_only':
      return '仅失败提醒'
    case 'never_silent_log':
      return '静默日志'
    default:
      return '正常静默'
  }
}

/**
 * Unified Flow 统一管理面板（适配 360px 抽屉宽度，可直接被 Bot UI 方案 A 抽屉复用）：
 * - 统一承载定时调度（schedule）、GitHub Issue 轮询（github_issue）、事件与指标类 Flow；
 * - 展示触发源徽标、来源信任标识（trusted / untrusted）、审批模式标签与审计轨迹；
 * - 支持一键启停、立即运行、新建预设、原地编辑与删除。
 */
export function FlowPanel(props: FlowPanelProps): ReactNode {
  const { flows, recentRuns, disabled } = props
  const [editorMode, setEditorMode] = useState<'closed' | 'create' | { editId: string }>('closed')
  const [filterKind, setFilterKind] = useState<FlowFilterKind>('all')
  const [expandedFlowId, setExpandedFlowId] = useState<string | null>(null)

  const flowNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const f of flows) map.set(f.id, f.name)
    return map
  }, [flows])

  const enabledCount = useMemo(() => flows.filter(f => f.enabled).length, [flows])
  const filteredFlows = useMemo(() => {
    if (filterKind === 'all') return flows
    if (filterKind === 'event') {
      return flows.filter(f => f.trigger.kind === 'event' || f.trigger.kind === 'metric_threshold')
    }
    return flows.filter(f => f.trigger.kind === filterKind)
  }, [filterKind, flows])

  const editingFlow =
    typeof editorMode === 'object' ? flows.find(f => f.id === editorMode.editId) : undefined

  return (
    <div
      data-testid={props.testId ?? 'bot-flow-panel'}
      style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          flexWrap: 'wrap',
        }}
      >
        <span style={{ fontWeight: 600, fontSize: 12 }}>
          Unified Flows ({enabledCount}/{flows.length})
        </span>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          <Button
            disabled={disabled}
            onClick={() => setEditorMode(cur => (cur === 'create' ? 'closed' : 'create'))}
            data-testid="flow-new-btn"
          >
            {editorMode === 'create' ? '取消' : '+ 新建 Flow'}
          </Button>
        </div>
      </div>

      {flows.length > 0 ? (
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }} data-testid="flow-filter-bar">
          {(
            [
              ['all', `全部 (${flows.length})`],
              ['schedule', `定时 (${flows.filter(f => f.trigger.kind === 'schedule').length})`],
              ['github_issue', `Issue (${flows.filter(f => f.trigger.kind === 'github_issue').length})`],
              [
                'github_workflow_run',
                `CI/CD (${flows.filter(f => f.trigger.kind === 'github_workflow_run').length})`,
              ],
              [
                'event',
                `事件 (${flows.filter(f => f.trigger.kind === 'event' || f.trigger.kind === 'metric_threshold').length})`,
              ],
            ] as const
          ).map(([kind, label]) => (
            <button
              key={kind}
              type="button"
              data-testid={`flow-filter-${kind}`}
              className={`${hostStyles.btn} ${hostStyles.btnXs} ${
                filterKind === kind ? hostStyles.btnPri : hostStyles.btnGhost
              }`}
              onClick={() => setFilterKind(kind)}
            >
              {label}
            </button>
          ))}
        </div>
      ) : null}

      {editorMode !== 'closed' ? (
        <FlowEditorForm
          key={editingFlow?.id ?? 'create'}
          hostDeviceId={props.hostDeviceId}
          {...(props.managedProjects !== undefined ? { managedProjects: props.managedProjects } : {})}
          {...(editingFlow !== undefined ? { initialFlow: editingFlow } : {})}
          {...(disabled !== undefined ? { disabled } : {})}
          onSave={props.onUpsertFlow}
          onCancel={() => setEditorMode('closed')}
        />
      ) : null}

      {filteredFlows.length === 0 ? (
        <div style={{ fontSize: 12, opacity: 0.72, padding: '8px 2px', lineHeight: 1.5 }}>
          {flows.length === 0
            ? '暂无 Unified Flow。支持定时巡检、GitHub Issue 分诊、主分支 CI/CD 监控与事件自动化，点击上方「+ 新建 Flow」快速配置。'
            : '当前筛选分类下暂无 Flow。'}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
          {filteredFlows.map(flow => {
            const sec = securityBadge(flow)
            const expanded = expandedFlowId === flow.id
            const flowRuns = recentRuns.filter(r => r.flowId === flow.id).slice(0, 4)
            return (
              <div
                key={flow.id}
                data-testid={`flow-item-${flow.id}`}
                style={{
                  border: '1px solid var(--line, rgba(255,255,255,0.12))',
                  borderRadius: 8,
                  padding: '8px 10px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  minWidth: 0,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 6,
                    minWidth: 0,
                  }}
                >
                  <span
                    style={{
                      fontWeight: 600,
                      fontSize: 12,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      minWidth: 0,
                    }}
                    title={flow.name}
                  >
                    {flow.name}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={flow.enabled}
                    aria-label={`切换 Flow ${flow.name}`}
                    data-testid={`flow-toggle-${flow.id}`}
                    className={`${hostStyles.tog} ${flow.enabled ? hostStyles.togOn : ''}`}
                    disabled={disabled}
                    onClick={() => void props.onToggleFlow(flow.id, !flow.enabled)}
                  />
                </div>

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, fontSize: 11, minWidth: 0 }}>
                  {(() => {
                    const label = triggerLabel(flow)
                    return (
                      <span
                        className={hostStyles.branchTag}
                        style={{ maxWidth: '100%' }}
                        title={label}
                      >
                        {label}
                      </span>
                    )
                  })()}
                  <span
                    data-testid={`flow-source-trust-badge-${flow.id}`}
                    className={`${hostStyles.pill} ${
                      flow.sourceTrust === 'untrusted' ? hostStyles.pillWarn : hostStyles.pillOk
                    }`}
                  >
                    {flow.sourceTrust === 'untrusted' ? '⚠ 外部隔离 (untrusted)' : '✓ 可信来源 (trusted)'}
                  </span>
                  <span
                    data-testid={`flow-security-badge-${flow.id}`}
                    className={`${hostStyles.pill} ${
                      sec.tone === 'warn'
                        ? hostStyles.pillWarn
                        : sec.tone === 'ok'
                          ? hostStyles.pillOk
                          : ''
                    }`}
                  >
                    {sec.label}
                  </span>
                  {flow.trigger.kind === 'github_issue' &&
                  flow.approvalPolicy?.publicWriteMode !== 'disabled' ? (
                    <span className={hostStyles.pill}>Staging Draft</span>
                  ) : null}
                  <span className={hostStyles.pill}>{attentionLabel(flow.attentionGate.notifyWhen)}</span>
                  {flow.silentCount > 0 ? (
                    <span className={hostStyles.pill}>静默 {flow.silentCount} 次</span>
                  ) : null}
                </div>

                {flow.pausedReason ? (
                  <div style={{ fontSize: 11, color: 'var(--warn, #e5a93c)', wordBreak: 'break-word' }}>
                    ⚠ {flow.pausedReason}
                  </div>
                ) : null}

                {flow.lastStatus ? (
                  <div style={{ fontSize: 11, opacity: 0.74, wordBreak: 'break-word' }}>
                    上次状态：{flow.lastStatus}
                    {flow.lastSummary ? ` · ${flow.lastSummary.slice(0, 80)}` : ''}
                  </div>
                ) : null}

                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <Button
                    disabled={disabled}
                    onClick={() => void props.onRunFlowNow(flow.id)}
                    data-testid={`flow-run-${flow.id}`}
                  >
                    立即运行
                  </Button>
                  <Button
                    disabled={disabled}
                    onClick={() => setEditorMode({ editId: flow.id })}
                    data-testid={`flow-edit-${flow.id}`}
                  >
                    编辑
                  </Button>
                  <Button
                    onClick={() => setExpandedFlowId(expanded ? null : flow.id)}
                    data-testid={`flow-detail-${flow.id}`}
                  >
                    {expanded ? '收起' : '详情'}
                  </Button>
                  <Button
                    disabled={disabled}
                    onClick={() => void props.onDeleteFlow(flow.id)}
                    data-testid={`flow-delete-${flow.id}`}
                  >
                    删除
                  </Button>
                </div>

                {expanded ? (
                  <div
                    data-testid={`flow-detail-body-${flow.id}`}
                    style={{
                      borderTop: '1px dashed var(--line, rgba(255,255,255,0.1))',
                      paddingTop: 6,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      fontSize: 11,
                      opacity: 0.88,
                      wordBreak: 'break-word',
                    }}
                  >
                    {flow.description ? <div>说明：{flow.description}</div> : null}
                    <div>
                      来源信任：
                      {flow.sourceTrust === 'untrusted' ? '外部隔离 (untrusted)' : '可信来源 (trusted)'}
                    </div>
                    {flow.trigger.kind === 'github_issue' ? (
                      <>
                        <div>监听事件：{flow.trigger.events.join(', ')}</div>
                        {flow.trigger.labelFilter && flow.trigger.labelFilter.length > 0 ? (
                          <div>标签过滤：{flow.trigger.labelFilter.join(', ')}</div>
                        ) : null}
                        <div>轮询周期：{flow.trigger.pollIntervalSec ?? 120}s</div>
                      </>
                    ) : null}
                    {flow.trigger.kind === 'github_workflow_run' ? (
                      <>
                        <div>监听分支：{flow.trigger.branches.join(', ')}</div>
                        {flow.trigger.workflows && flow.trigger.workflows.length > 0 ? (
                          <div>Workflow 过滤：{flow.trigger.workflows.join(', ')}</div>
                        ) : null}
                        <div>
                          触发结论：{flow.trigger.conclusions.join(', ')} · 触发事件：
                          {flow.trigger.events.join(', ')}
                        </div>
                        <div>
                          轮询周期：{flow.trigger.pollIntervalSec}s · 瞬态自动重跑：
                          {flow.trigger.autoRerunTransient?.enabled
                            ? `开启（最多 ${flow.trigger.autoRerunTransient.maxRetriesPerRun} 次）`
                            : '关闭'}
                        </div>
                      </>
                    ) : null}
                    {flow.approvalPolicy?.mode === 'auto_if_trusted' ? (
                      <div data-testid={`flow-detail-guardrails-${flow.id}`}>
                        自动修复护栏：
                        {flow.approvalPolicy.deliveryOverride?.maxAutoMergeFiles === 0
                          ? '文件不限'
                          : `≤${flow.approvalPolicy.deliveryOverride?.maxAutoMergeFiles ?? DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES} 文件`}
                        {' / '}
                        {flow.approvalPolicy.deliveryOverride?.maxAutoMergeDiffLines === 0
                          ? 'Diff 不限'
                          : `≤${flow.approvalPolicy.deliveryOverride?.maxAutoMergeDiffLines ?? DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES} 行`}
                        {' · 连续熔断 '}
                        {flow.approvalPolicy.autoRepairGuardrails?.maxConsecutiveAutoRepairs ??
                          DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.maxConsecutiveAutoRepairs}
                        {' 次 · 冷却 '}
                        {flow.approvalPolicy.autoRepairGuardrails?.signatureCooldownHours ??
                          DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.signatureCooldownHours}
                        {'h · 每日上限 '}
                        {flow.approvalPolicy.maxAutoDispatchesPerDay ?? 3}
                      </div>
                    ) : null}
                    <div>
                      步骤链（{flow.steps.length}）：
                      {flow.steps
                        .map(s =>
                          s.kind === 'dispatch_task'
                            ? `${s.mode}(${s.engine})`
                            : s.kind === 'remote_check'
                              ? `shell(${s.command.slice(0, 32)})`
                              : `synthesize(${s.outputSchema})`,
                        )
                        .join(' → ')}
                    </div>
                    {flowRuns.length > 0 ? (
                      <div style={{ marginTop: 2 }}>
                        <strong>本 Flow 最近执行：</strong>
                        {flowRuns.map(run => (
                          <div key={run.runId} style={{ opacity: 0.84, marginTop: 2 }}>
                            {run.status} · {run.triggerSource}
                            {run.sourceTrust ? ` · ${run.sourceTrust}` : ''}
                            {run.guardBlocks && run.guardBlocks.length > 0
                              ? ` · 拦截 ${run.guardBlocks.length}`
                              : ''}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      )}

      <FlowRecentRunsSection recentRuns={recentRuns} flowNameById={flowNameById} />
    </div>
  )
}
