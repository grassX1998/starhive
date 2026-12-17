import {
  DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES,
  DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES,
  DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS,
  type FlowApprovalMode,
  type FlowApprovalPolicy,
  type FlowAutoRepairGuardrails,
  type FlowPublicWriteMode,
  type TaskDeliveryOverride,
} from '@starhive/protocol'
import type { CSSProperties, ReactNode } from 'react'

export interface AutoRepairGuardrailFormState {
  maxAutoMergeFiles: string
  maxAutoMergeDiffLines: string
  maxConsecutiveAutoRepairs: string
  signatureCooldownHours: string
  maxAutoDispatchesPerDay: string
}

export function initialGuardrailFormState(policy?: FlowApprovalPolicy): AutoRepairGuardrailFormState {
  return {
    maxAutoMergeFiles:
      policy?.deliveryOverride?.maxAutoMergeFiles !== undefined
        ? String(policy.deliveryOverride.maxAutoMergeFiles)
        : String(DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES),
    maxAutoMergeDiffLines:
      policy?.deliveryOverride?.maxAutoMergeDiffLines !== undefined
        ? String(policy.deliveryOverride.maxAutoMergeDiffLines)
        : String(DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES),
    maxConsecutiveAutoRepairs: String(
      policy?.autoRepairGuardrails?.maxConsecutiveAutoRepairs ??
        DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.maxConsecutiveAutoRepairs,
    ),
    signatureCooldownHours: String(
      policy?.autoRepairGuardrails?.signatureCooldownHours ??
        DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.signatureCooldownHours,
    ),
    maxAutoDispatchesPerDay: String(policy?.maxAutoDispatchesPerDay ?? 3),
  }
}

function parseOptionalInt(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  const parsed = Number.parseInt(trimmed, 10)
  if (!Number.isFinite(parsed)) return undefined
  return Math.max(min, Math.min(max, parsed))
}

export function buildFlowApprovalPolicy(input: {
  approvalMode: FlowApprovalMode
  isGithubIssue: boolean
  publicWriteMode: FlowPublicWriteMode
  guardrails: AutoRepairGuardrailFormState
  previousPolicy?: FlowApprovalPolicy
}): FlowApprovalPolicy {
  const policy: FlowApprovalPolicy = {
    mode: input.approvalMode,
    ...(input.isGithubIssue ? { publicWriteMode: input.publicWriteMode } : {}),
  }
  if (input.approvalMode !== 'auto_if_trusted') return policy

  const daily = parseOptionalInt(input.guardrails.maxAutoDispatchesPerDay, 1, 100)
  if (daily !== undefined) policy.maxAutoDispatchesPerDay = daily

  const prevOverride = input.previousPolicy?.deliveryOverride
  const nextOverride: TaskDeliveryOverride = {
    ...(prevOverride?.mode !== undefined ? { mode: prevOverride.mode } : {}),
    ...(prevOverride?.autoMerge !== undefined ? { autoMerge: prevOverride.autoMerge } : {}),
    ...(prevOverride?.autoFixCi !== undefined ? { autoFixCi: prevOverride.autoFixCi } : {}),
    ...(prevOverride?.autoFixConflict !== undefined ? { autoFixConflict: prevOverride.autoFixConflict } : {}),
    ...(prevOverride?.draft !== undefined ? { draft: prevOverride.draft } : {}),
  }
  const maxFiles = parseOptionalInt(input.guardrails.maxAutoMergeFiles, 0, 500)
  const maxDiffLines = parseOptionalInt(input.guardrails.maxAutoMergeDiffLines, 0, 50_000)
  if (maxFiles !== undefined) nextOverride.maxAutoMergeFiles = maxFiles
  if (maxDiffLines !== undefined) nextOverride.maxAutoMergeDiffLines = maxDiffLines
  if (Object.keys(nextOverride).length > 0) policy.deliveryOverride = nextOverride

  const prevGuard = input.previousPolicy?.autoRepairGuardrails
  const nextGuard: FlowAutoRepairGuardrails = {
    ...(prevGuard?.maxActivePerRepo !== undefined ? { maxActivePerRepo: prevGuard.maxActivePerRepo } : {}),
  }
  const maxConsecutive = parseOptionalInt(input.guardrails.maxConsecutiveAutoRepairs, 1, 10)
  const cooldownHours = parseOptionalInt(input.guardrails.signatureCooldownHours, 0, 168)
  if (maxConsecutive !== undefined) nextGuard.maxConsecutiveAutoRepairs = maxConsecutive
  if (cooldownHours !== undefined) nextGuard.signatureCooldownHours = cooldownHours
  if (Object.keys(nextGuard).length > 0) policy.autoRepairGuardrails = nextGuard

  return policy
}

export interface FlowAutoRepairGuardrailFieldsProps {
  maxAutoMergeFiles: string
  onMaxAutoMergeFilesChange: (value: string) => void
  maxAutoMergeDiffLines: string
  onMaxAutoMergeDiffLinesChange: (value: string) => void
  maxConsecutiveAutoRepairs: string
  onMaxConsecutiveAutoRepairsChange: (value: string) => void
  signatureCooldownHours: string
  onSignatureCooldownHoursChange: (value: string) => void
  maxAutoDispatchesPerDay: string
  onMaxAutoDispatchesPerDayChange: (value: string) => void
  isWorkflowRun: boolean
  disabled?: boolean
  inputStyle: CSSProperties
  labelStyle: CSSProperties
}

/**
 * `approvalPolicy.mode === 'auto_if_trusted'` 时展示的 0 确认自动修复护栏配置块：
 * 覆盖 Blast Radius 体量红线（支持 0 关闭限制）、自迭代熔断器参数、每日派发配额与安全红线说明。
 */
export function FlowAutoRepairGuardrailFields(
  props: FlowAutoRepairGuardrailFieldsProps,
): ReactNode {
  const { inputStyle, labelStyle, disabled } = props

  return (
    <div
      data-testid="flow-auto-repair-guardrails-section"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 8,
        borderRadius: 6,
        border: '1px solid var(--line, rgba(255,255,255,0.12))',
        background: 'var(--sub, rgba(255,255,255,0.02))',
      }}
    >
      <div style={{ fontSize: 11.5, fontWeight: 600 }}>
        0 确认自动修复护栏{props.isWorkflowRun ? '（主分支 CI 自迭代）' : ''}
      </div>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <label style={{ ...labelStyle, flex: 1, minWidth: 130 }}>
          <span>最大自动合并文件数（0 = 不限制）</span>
          <input
            type="number"
            min={0}
            max={500}
            disabled={disabled}
            style={inputStyle}
            placeholder={`默认 ${DEFAULT_EXTERNAL_MAX_AUTO_MERGE_FILES}，0 不限制`}
            value={props.maxAutoMergeFiles}
            onChange={e => props.onMaxAutoMergeFilesChange(e.target.value)}
            data-testid="flow-guardrail-max-files-input"
          />
        </label>
        <label style={{ ...labelStyle, flex: 1, minWidth: 130 }}>
          <span>最大自动合并 Diff 行数（0 = 不限制）</span>
          <input
            type="number"
            min={0}
            max={50000}
            disabled={disabled}
            style={inputStyle}
            placeholder={`默认 ${DEFAULT_EXTERNAL_MAX_AUTO_MERGE_DIFF_LINES}，0 不限制`}
            value={props.maxAutoMergeDiffLines}
            onChange={e => props.onMaxAutoMergeDiffLinesChange(e.target.value)}
            data-testid="flow-guardrail-max-diff-lines-input"
          />
        </label>
      </div>

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <label style={{ ...labelStyle, flex: 1, minWidth: 96 }}>
          <span>连续自动修复熔断上限（1~10）</span>
          <input
            type="number"
            min={1}
            max={10}
            disabled={disabled}
            style={inputStyle}
            placeholder={`默认 ${DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.maxConsecutiveAutoRepairs}`}
            value={props.maxConsecutiveAutoRepairs}
            onChange={e => props.onMaxConsecutiveAutoRepairsChange(e.target.value)}
            data-testid="flow-guardrail-max-consecutive-input"
          />
        </label>
        <label style={{ ...labelStyle, flex: 1, minWidth: 96 }}>
          <span>同签名冷却时长（小时，0~168）</span>
          <input
            type="number"
            min={0}
            max={168}
            disabled={disabled}
            style={inputStyle}
            placeholder={`默认 ${DEFAULT_FLOW_AUTO_REPAIR_GUARDRAILS.signatureCooldownHours}`}
            value={props.signatureCooldownHours}
            onChange={e => props.onSignatureCooldownHoursChange(e.target.value)}
            data-testid="flow-guardrail-cooldown-hours-input"
          />
        </label>
        <label style={{ ...labelStyle, flex: 1, minWidth: 96 }}>
          <span>每日自动派发上限（1~100）</span>
          <input
            type="number"
            min={1}
            max={100}
            disabled={disabled}
            style={inputStyle}
            placeholder="默认 3"
            value={props.maxAutoDispatchesPerDay}
            onChange={e => props.onMaxAutoDispatchesPerDayChange(e.target.value)}
            data-testid="flow-guardrail-max-daily-input"
          />
        </label>
      </div>

      <div
        data-testid="flow-auto-repair-safety-notice"
        style={{ fontSize: 11, opacity: 0.78, lineHeight: 1.45 }}
      >
        安全红线：命中内置高危路径（如 <code>.github/workflows/**</code> 及核心安全鉴权/防注入护栏）或超出上述体量红线时，将自动降级为 Draft PR 交人工拍板；常规业务、测试与依赖配置默认不额外加锁。
      </div>
    </div>
  )
}
