import {
  DEFAULT_FLOW_ATTENTION_GATE,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
  type SessionReviewSuggestion,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { Button } from '../../ui'
import { FlowDraftCard } from './FlowDraftCard'

export interface FlowPanelProps {
  hostDeviceId: string
  flows: readonly ScenarioFlow[]
  recentRuns: readonly ScenarioFlowRunRecord[]
  disabled?: boolean
  onUpsertFlow: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
  onToggleFlow: (flowId: string, enabled: boolean) => Promise<boolean>
  onDeleteFlow: (flowId: string) => Promise<boolean>
  onRunFlowNow: (flowId: string) => Promise<boolean>
  onReviewSessionNow?: () => Promise<SessionReviewSuggestion[]>
  onApplyMemoryAddition?: (addition: string) => Promise<boolean>
}

function triggerLabel(flow: ScenarioFlow): string {
  if (flow.trigger.kind === 'schedule') return `定时 ${flow.trigger.expr}`
  if (flow.trigger.kind === 'event') return `事件 ${flow.trigger.on}`
  return `指标 ${flow.trigger.metric}${flow.trigger.op}${flow.trigger.value}%`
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
 * Scenario Bot 右侧抽屉 Flow 面板：
 * - 展示挂载的跨机 ScenarioFlow（步骤链、AttentionGate、静默跳过统计、启停与立即运行）；
 * - 支持快速创建 Flow 与手动触发「复盘并沉淀（Session Review）」。
 */
export function FlowPanel(props: FlowPanelProps): ReactNode {
  const { flows, recentRuns, disabled } = props
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [cronExpr, setCronExpr] = useState('0 3 * * *')
  const [command, setCommand] = useState('')
  const [reviewing, setReviewing] = useState(false)
  const [suggestions, setSuggestions] = useState<SessionReviewSuggestion[]>([])

  const handleCreate = async (): Promise<void> => {
    const trimmedName = name.trim()
    const trimmedCmd = command.trim()
    if (!trimmedName || !trimmedCmd) return
    const input: ScenarioFlowUpsertInput = {
      name: trimmedName,
      enabled: true,
      trigger: { kind: 'schedule', expr: cronExpr.trim() || '0 3 * * *' },
      steps: [
        {
          id: 'check-1',
          kind: 'remote_check',
          target: { deviceId: props.hostDeviceId },
          command: trimmedCmd,
        },
        {
          id: 'synth-1',
          kind: 'bot_synthesize',
          promptTemplate: '分析 {{prev.check-1.summary}}，仅异常时打扰用户。',
          outputSchema: 'report',
        },
      ],
      attentionGate: { ...DEFAULT_FLOW_ATTENTION_GATE },
      createdBy: 'user',
    }
    const ok = await props.onUpsertFlow(input)
    if (ok) {
      setName('')
      setCommand('')
      setCreating(false)
    }
  }

  const handleReview = async (): Promise<void> => {
    if (props.onReviewSessionNow === undefined) return
    setReviewing(true)
    try {
      const next = await props.onReviewSessionNow()
      setSuggestions(next)
    } finally {
      setReviewing(false)
    }
  }

  return (
    <div data-testid="bot-flow-panel" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span style={{ fontWeight: 600, fontSize: 12 }}>Scenario Flows ({flows.length})</span>
        <div style={{ display: 'flex', gap: 4 }}>
          {props.onReviewSessionNow !== undefined ? (
            <Button
              disabled={disabled || reviewing}
              onClick={() => void handleReview()}
              data-testid="flow-session-review-btn"
            >
              {reviewing ? '复盘中…' : '复盘并沉淀'}
            </Button>
          ) : null}
          <Button
            disabled={disabled}
            onClick={() => setCreating(v => !v)}
            data-testid="flow-new-btn"
          >
            {creating ? '取消' : '+ 新建 Flow'}
          </Button>
        </div>
      </div>

      {creating ? (
        <div
          data-testid="flow-create-form"
          style={{
            border: '1px solid var(--border-subtle, rgba(255,255,255,0.12))',
            borderRadius: 8,
            padding: 10,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <input
            type="text"
            placeholder="Flow 名称（如：每日证书与磁盘巡检）"
            value={name}
            onChange={e => setName(e.target.value)}
            data-testid="flow-name-input"
          />
          <input
            type="text"
            placeholder="5 段 Cron 表达式（如：0 3 * * *）"
            value={cronExpr}
            onChange={e => setCronExpr(e.target.value)}
            data-testid="flow-cron-input"
          />
          <input
            type="text"
            placeholder="巡检命令（如：df -h）"
            value={command}
            onChange={e => setCommand(e.target.value)}
            data-testid="flow-cmd-input"
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button
              variant="primary"
              disabled={disabled || !name.trim() || !command.trim()}
              onClick={() => void handleCreate()}
              data-testid="flow-save-btn"
            >
              保存并启用
            </Button>
          </div>
        </div>
      ) : null}

      {suggestions.length > 0 ? (
        <div data-testid="session-review-suggestions" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.85 }}>
            Session Review 沉淀建议 ({suggestions.length})
          </div>
          {suggestions.map(s =>
            s.kind === 'flow_proposal' ? (
              <FlowDraftCard
                key={s.fingerprint}
                flow={s.draftFlow}
                onConfirmEnable={props.onUpsertFlow}
                disabled={disabled}
              />
            ) : (
              <div
                key={s.fingerprint}
                style={{
                  border: '1px solid var(--border-subtle, rgba(255,255,255,0.12))',
                  borderRadius: 8,
                  padding: 8,
                  fontSize: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ fontWeight: 600 }}>📝 {s.title}</div>
                <div style={{ opacity: 0.8 }}>{s.memoryAddition}</div>
                {props.onApplyMemoryAddition !== undefined ? (
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <Button
                      disabled={disabled}
                      onClick={() => void props.onApplyMemoryAddition?.(s.memoryAddition)}
                    >
                      追加到记忆
                    </Button>
                  </div>
                ) : null}
              </div>
            ),
          )}
        </div>
      ) : null}

      {flows.length === 0 ? (
        <div style={{ fontSize: 12, opacity: 0.72, padding: '8px 2px' }}>
          暂无 Scenario Flow。可直接在对话中描述定时巡检需求，或点击上方「+ 新建 Flow」。
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {flows.map(flow => (
            <div
              key={flow.id}
              data-testid={`flow-item-${flow.id}`}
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
                <span style={{ fontWeight: 600, fontSize: 12 }}>{flow.name}</span>
                <span className="hq-pill neutral">{flow.enabled ? '运行中' : '已暂停'}</span>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, fontSize: 11 }}>
                <span className="hq-pill neutral">{triggerLabel(flow)}</span>
                <span className="hq-pill neutral">{flow.steps.length} 步骤</span>
                <span className="hq-pill neutral">{attentionLabel(flow.attentionGate.notifyWhen)}</span>
                {flow.silentCount > 0 ? (
                  <span className="hq-pill neutral">静默 {flow.silentCount} 次</span>
                ) : null}
              </div>
              {flow.pausedReason ? (
                <div style={{ fontSize: 11, color: 'var(--status-warn, #e5a93c)' }}>
                  ⚠ {flow.pausedReason}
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
                  onClick={() => void props.onToggleFlow(flow.id, !flow.enabled)}
                >
                  {flow.enabled ? '暂停' : '启用'}
                </Button>
                <Button
                  disabled={disabled}
                  onClick={() => void props.onDeleteFlow(flow.id)}
                >
                  删除
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      {recentRuns.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
          <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.78 }}>
            最近执行轨迹 ({recentRuns.length})
          </div>
          {recentRuns.slice(0, 6).map(run => (
            <div
              key={run.runId}
              style={{
                fontSize: 11,
                opacity: 0.82,
                borderBottom: '1px dashed var(--border-subtle, rgba(255,255,255,0.08))',
                paddingBottom: 4,
              }}
            >
              <div>
                <strong>{run.status}</strong> · {run.triggerSource}
                {run.attentionOutcome ? ` · ${run.attentionOutcome}` : ''}
              </div>
              {run.summary ? <div style={{ opacity: 0.78 }}>{run.summary.slice(0, 120)}</div> : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
