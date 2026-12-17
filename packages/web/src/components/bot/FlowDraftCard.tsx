import {
  DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES,
  DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES,
  DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { Button } from '../../ui'

export interface FlowDraftCardProps {
  flow: ScenarioFlowUpsertInput
  requiresConfirmation?: boolean
  onConfirmEnable: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
  disabled?: boolean
}

function formatTrigger(trigger: ScenarioFlowUpsertInput['trigger']): string {
  if (trigger.kind === 'schedule') {
    return `定时 ${trigger.expr}${trigger.timezone ? ` (${trigger.timezone})` : ''}`
  }
  if (trigger.kind === 'event') {
    return `事件 ${trigger.on}`
  }
  if (trigger.kind === 'github_issue') {
    const src = 'owner' in trigger.source ? `${trigger.source.owner}/${trigger.source.repo}` : trigger.source.projectPath
    return `GitHub Issue ${src} (${trigger.events.join('/')})`
  }
  if (trigger.kind === 'github_workflow_run') {
    const src =
      'owner' in trigger.source
        ? `${trigger.source.owner}/${trigger.source.repo}`
        : trigger.source.projectPath
    const branches = trigger.branches.join(', ')
    const workflows =
      trigger.workflows && trigger.workflows.length > 0
        ? ` · Workflow: ${trigger.workflows.join(', ')}`
        : ''
    const autoRerun = trigger.autoRerunTransient?.enabled
      ? ` · 自动重跑 ≤${trigger.autoRerunTransient.maxRetriesPerRun}次`
      : ' · 不自动重跑'
    return `CI/CD · ${src} (${branches})${workflows}${autoRerun}`
  }
  return `指标 ${trigger.metric} ${trigger.op} ${trigger.value}% (${trigger.durationSec}s)`
}

function formatAttention(notifyWhen: string | undefined): string {
  switch (notifyWhen) {
    case 'always':
      return '始终提醒'
    case 'on_failure_only':
      return '仅失败提醒'
    case 'never_silent_log':
      return '纯静默日志'
    default:
      return '正常静默 · 异常/提案提醒'
  }
}

function formatAutoRepairGuardrailsSummary(
  policy: ScenarioFlowUpsertInput['approvalPolicy'],
): string | null {
  if (policy?.mode !== 'auto_if_trusted') return null
  const maxFiles = policy.deliveryOverride?.maxAutoMergeFiles
  const maxLines = policy.deliveryOverride?.maxAutoMergeDiffLines
  const maxConsecutive =
    policy.autoRepairGuardrails?.maxConsecutiveAutoRepairs ??
    DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.maxConsecutiveAutoRepairs
  const cooldownHours =
    policy.autoRepairGuardrails?.signatureCooldownHours ??
    DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.signatureCooldownHours
  const daily = policy.maxAutoDispatchesPerDay ?? 3
  const filesText =
    maxFiles === 0
      ? '不限文件'
      : `≤${maxFiles ?? DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES} 文件`
  const linesText =
    maxLines === 0
      ? '不限行数'
      : `≤${maxLines ?? DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES} 行`
  return `自动修复护栏：${filesText} / ${linesText} · 连续熔断 ${maxConsecutive} 次 · 冷却 ${cooldownHours}h · 每日上限 ${daily}`
}

/**
 * 对话式 Flow 构建可视化预览卡（由 `draft_flow` 工具输出驱动）：
 * 清晰展示「触发器 → 步骤链 → AttentionGate 打扰策略」，支持用户一键「确认启用」。
 */
export function FlowDraftCard(props: FlowDraftCardProps): ReactNode {
  const { flow, requiresConfirmation, onConfirmEnable, disabled } = props
  const [busy, setBusy] = useState(false)
  const [enabledDone, setEnabledDone] = useState(false)

  const handleConfirm = async (): Promise<void> => {
    setBusy(true)
    try {
      const ok = await onConfirmEnable(flow)
      if (ok) setEnabledDone(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      data-testid="flow-draft-card"
      style={{
        border: '1px solid var(--border-subtle, rgba(127,127,127,0.28))',
        borderRadius: 10,
        padding: 12,
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        background: 'var(--bg-elevated, rgba(255,255,255,0.03))',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <div style={{ fontWeight: 600, fontSize: 13 }}>⚡ Flow 草案：{flow.name}</div>
        <span className="hq-pill neutral">{formatTrigger(flow.trigger)}</span>
      </div>

      {flow.description ? (
        <div style={{ fontSize: 12, opacity: 0.8 }}>{flow.description}</div>
      ) : null}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
        {flow.steps.map((step, idx) => (
          <span
            key={step.id}
            className="hq-pill neutral"
            style={{ fontSize: 11 }}
          >
            {idx + 1}. {step.kind === 'remote_check' ? '远程探查' : step.kind === 'dispatch_task' ? '派发任务' : 'Bot 汇总'}
          </span>
        ))}
      </div>

      <div style={{ fontSize: 11, opacity: 0.78 }}>
        打扰门禁：{formatAttention(flow.attentionGate?.notifyWhen)}
        {requiresConfirmation ? ' · 含 Shell 命令需显式确认' : ''}
      </div>

      {(() => {
        const guardrailSummary = formatAutoRepairGuardrailsSummary(flow.approvalPolicy)
        if (!guardrailSummary) return null
        return (
          <div
            data-testid="flow-draft-auto-repair-guardrails"
            style={{ fontSize: 11, opacity: 0.84, lineHeight: 1.45 }}
          >
            <div>{guardrailSummary}</div>
            <div style={{ opacity: 0.78 }}>
              命中高危路径（如 .github/workflows/**、安全鉴权/防注入护栏）或超体量红线将自动降级 Draft PR。
            </div>
          </div>
        )
      })()}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        {enabledDone ? (
          <span className="hq-pill" data-testid="flow-draft-enabled-badge">
            ✓ 已启用并进入调度
          </span>
        ) : (
          <Button
            variant="primary"
            disabled={disabled || busy}
            onClick={() => void handleConfirm()}
            data-testid="flow-draft-confirm-btn"
          >
            {busy ? '启用中…' : '确认启用 Flow'}
          </Button>
        )}
      </div>
    </div>
  )
}
