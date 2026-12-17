import type {
  ScenarioFlow,
  ScenarioFlowRunRecord,
  ScenarioFlowUpsertInput,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import { Button } from '../../ui'
import hostStyles from '../hostAgent/HostWorkspace.module.css'
import { FlowEditorForm } from './FlowEditorForm'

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

type FlowFilterKind = 'all' | 'schedule' | 'github_issue' | 'event'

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
    return `CI · ${src}`
  }
  return `指标 ${flow.trigger.metric}${flow.trigger.op}${flow.trigger.value}%`
}

function securityBadge(flow: ScenarioFlow): { label: string; tone: 'ok' | 'warn' | 'neutral' } {
  const mode = flow.approvalPolicy?.mode ?? 'manual'
  if (flow.trigger.kind === 'github_issue') {
    if (flow.inputGuard?.minAuthorTier === 'maintainer_only' && mode === 'auto_if_trusted') {
      return { label: 'T0 自动', tone: 'ok' }
    }
    return { label: '外部仅分诊', tone: 'warn' }
  }
  if (mode === 'auto_if_trusted') return { label: 'T0 自动', tone: 'ok' }
  if (mode === 'report_only') return { label: '仅汇报', tone: 'neutral' }
  return { label: '人工审批', tone: 'neutral' }
}

function formatRunRelativeTime(iso?: string): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin}m 前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}h 前`
  return `${Math.floor(diffHour / 24)}d 前`
}

function runStatusMeta(run: ScenarioFlowRunRecord): { label: string; pillClass: string } {
  if (run.downgradedReason) {
    return { label: '降级只读', pillClass: `${hostStyles.pill} ${hostStyles.pillWarn}` }
  }
  switch (run.status) {
    case 'running':
      return { label: '执行中', pillClass: `${hostStyles.pill} ${hostStyles.pillRun}` }
    case 'failed':
      return { label: '失败', pillClass: `${hostStyles.pill} ${hostStyles.pillErr}` }
    case 'timed_out':
      return { label: '超时', pillClass: `${hostStyles.pill} ${hostStyles.pillErr}` }
    case 'skipped':
      return { label: '已跳过', pillClass: hostStyles.pill ?? '' }
    case 'silent':
      return { label: '静默通过', pillClass: `${hostStyles.pill} ${hostStyles.pillOk}` }
    case 'notified':
      return { label: '已通知', pillClass: `${hostStyles.pill} ${hostStyles.pillOk}` }
    default:
      return { label: '成功', pillClass: `${hostStyles.pill} ${hostStyles.pillOk}` }
  }
}

function sanitizeRunSummary(raw?: string): string {
  if (!raw) return ''
  return raw
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}\/([A-Za-z0-9._-]+)/g, '$1')
    .replace(/[A-Za-z]:\\(?:[^\\\s]+\\)+([^\\\s]+)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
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
 * - 展示触发源徽标、安全/信任级别标签（T0 自动 / 外部仅分诊 / Staging Draft）、静默统计与审计轨迹；
 * - 支持一键启停、立即运行、新建预设、原地编辑与删除。
 */
export function FlowPanel(props: FlowPanelProps): ReactNode {
  const { flows, recentRuns, disabled } = props
  const [editorMode, setEditorMode] = useState<'closed' | 'create' | { editId: string }>('closed')
  const [filterKind, setFilterKind] = useState<FlowFilterKind>('all')
  const [expandedFlowId, setExpandedFlowId] = useState<string | null>(null)
  const [runsExpanded, setRunsExpanded] = useState(false)
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({})

  const abnormalRunCount = useMemo(
    () =>
      recentRuns.filter(
        r => r.status === 'failed' || r.status === 'timed_out' || Boolean(r.downgradedReason),
      ).length,
    [recentRuns],
  )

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
            ? '暂无 Unified Flow。支持定时巡检、GitHub Issue ETag 轮询分诊与事件自动化，点击上方「+ 新建 Flow」快速配置。'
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
                  <span className={hostStyles.branchTag}>{triggerLabel(flow)}</span>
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
                    {flow.trigger.kind === 'github_issue' ? (
                      <>
                        <div>监听事件：{flow.trigger.events.join(', ')}</div>
                        {flow.trigger.labelFilter && flow.trigger.labelFilter.length > 0 ? (
                          <div>标签过滤：{flow.trigger.labelFilter.join(', ')}</div>
                        ) : null}
                        <div>
                          轮询周期：{flow.trigger.pollIntervalSec ?? 120}s ·
                          {flow.trigger.requireMaintainerLabel ? ' 仅认可维护者标签' : ' 全部标签'} ·
                          作者门槛：{flow.inputGuard?.minAuthorTier ?? 'any_with_taint'}
                        </div>
                      </>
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
                            {run.trustTier ? ` · ${run.trustTier}` : ''}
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

      {recentRuns.length > 0 ? (
        <div
          data-testid="flow-recent-runs"
          style={{
            display: 'flex',
            flexDirection: 'column',
            marginTop: 4,
            borderRadius: 8,
            border: '1px solid var(--line)',
            background: 'var(--sub)',
            overflow: 'hidden',
            minWidth: 0,
          }}
        >
          <button
            type="button"
            data-testid="flow-recent-runs-toggle"
            aria-expanded={runsExpanded}
            onClick={() => setRunsExpanded(v => !v)}
            style={{
              width: '100%',
              border: 0,
              background: 'transparent',
              color: 'var(--muted)',
              padding: '7px 10px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              fontSize: 11.5,
              fontWeight: 600,
              cursor: 'pointer',
              textAlign: 'left',
              minWidth: 0,
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
              <span>最近执行轨迹（{recentRuns.length}）</span>
              {abnormalRunCount > 0 ? (
                <span
                  className={`${hostStyles.pill} ${hostStyles.pillWarn}`}
                  data-testid="flow-recent-runs-alert"
                >
                  {abnormalRunCount} 异常
                </span>
              ) : null}
            </span>
            <span style={{ fontWeight: 400, fontSize: 11, color: 'var(--faint)', flex: 'none' }}>
              {runsExpanded ? '收起 ▴' : '展开 ▾'}
            </span>
          </button>
          {runsExpanded ? (
            <div
              data-testid="flow-recent-runs-list"
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                padding: '6px 8px 8px',
                borderTop: '1px solid var(--line)',
                minWidth: 0,
              }}
            >
              {recentRuns.slice(0, 6).map(run => {
                const meta = runStatusMeta(run)
                const isOpen = expandedRunIds[run.runId] === true
                const flowTitle = flowNameById.get(run.flowId) ?? run.triggerSource
                const relTime = formatRunRelativeTime(run.finishedAt ?? run.startedAt)
                const cleanSummary =
                  sanitizeRunSummary(run.summary) ||
                  (run.downgradedReason ? '已按安全策略降级执行（点击查看原因）' : '执行完成')
                return (
                  <div
                    key={run.runId}
                    data-testid={`flow-run-row-${run.runId}`}
                    style={{
                      borderRadius: 6,
                      border: `1px solid ${isOpen ? 'var(--line-strong)' : 'transparent'}`,
                      background: isOpen ? 'var(--card)' : 'transparent',
                      minWidth: 0,
                    }}
                  >
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      data-testid={`flow-run-toggle-${run.runId}`}
                      onClick={() =>
                        setExpandedRunIds(prev => ({ ...prev, [run.runId]: !isOpen }))
                      }
                      style={{
                        width: '100%',
                        border: 0,
                        background: 'transparent',
                        color: 'inherit',
                        textAlign: 'left',
                        padding: '5px 6px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 3,
                        cursor: 'pointer',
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
                          fontSize: 11,
                        }}
                      >
                        <span
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            minWidth: 0,
                            overflow: 'hidden',
                          }}
                        >
                          <span className={meta.pillClass}>{meta.label}</span>
                          <span
                            style={{
                              fontWeight: 550,
                              color: 'var(--text)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                            title={flowTitle}
                          >
                            {flowTitle}
                          </span>
                          {run.guardBlocks && run.guardBlocks.length > 0 ? (
                            <span className={`${hostStyles.pill} ${hostStyles.pillWarn}`}>
                              安全拦截 {run.guardBlocks.length}
                            </span>
                          ) : null}
                        </span>
                        <span style={{ color: 'var(--faint)', flex: 'none', whiteSpace: 'nowrap' }}>
                          {relTime || (isOpen ? '▴' : '▾')}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 11,
                          color: 'var(--muted)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={cleanSummary}
                      >
                        {cleanSummary}
                      </div>
                    </button>
                    {isOpen ? (
                      <div
                        data-testid={`flow-run-detail-${run.runId}`}
                        style={{
                          margin: '0 6px 6px',
                          padding: '6px 8px',
                          borderRadius: 5,
                          background: 'var(--sub)',
                          border: '1px solid var(--line)',
                          fontFamily: 'var(--mono)',
                          fontSize: 10.5,
                          color: 'var(--muted)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 3,
                          wordBreak: 'break-all',
                        }}
                      >
                        <div>
                          runId: {run.runId} · source: {run.triggerSource}
                          {run.trustTier ? ` · tier: ${run.trustTier}` : ''}
                          {run.attentionOutcome ? ` · attention: ${run.attentionOutcome}` : ''}
                        </div>
                        {run.downgradedReason ? (
                          <div style={{ color: 'var(--warn)' }}>
                            降级原因：{run.downgradedReason}
                          </div>
                        ) : null}
                        {run.guardBlocks && run.guardBlocks.length > 0 ? (
                          <div>guardBlocks: {run.guardBlocks.join(', ')}</div>
                        ) : null}
                        {run.summary ? <div>raw: {run.summary}</div> : null}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
