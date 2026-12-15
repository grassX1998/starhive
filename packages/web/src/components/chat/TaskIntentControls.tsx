import { TASK_INTENTS, type TaskIntent, type TaskSetIntentResponse } from '@starhive/protocol'
import type { ReactNode } from 'react'

export const TASK_INTENT_UI: Record<
  TaskIntent,
  { label: string; shortLabel: string; hint: string; badgeTone?: 'warn' }
> = {
  execute: {
    label: '执行',
    shortLabel: '执行',
    hint: '常规执行与自动交付（遵循 Task > Project > Node > Global 交付策略）',
  },
  plan: {
    label: '方案设计',
    shortLabel: '方案',
    hint: '允许编写计划文档，交付暂挂为手动（禁止直交 PR），可随时一键转为执行',
    badgeTone: 'warn',
  },
  explore: {
    label: '只读调研',
    shortLabel: '调研',
    hint: '强制只读模式，禁止执行 push 与创建 PR',
  },
  ops: {
    label: '设备运维',
    shortLabel: '运维',
    hint: '设备级运维与诊断任务，原地执行且无 PR 或本地合并交付流程',
  },
}

const PICKABLE_TASK_INTENTS: readonly TaskIntent[] = TASK_INTENTS.filter(i => i !== 'ops')

export function formatIntentSwitchToast(
  mode: TaskSetIntentResponse['effectiveDeliveryMode'],
): string {
  const modeLabel =
    mode === 'autopilot'
      ? '自动托管 (autopilot)'
      : mode === 'prompt'
        ? '收尾确认 (prompt)'
        : mode === 'manual'
          ? '手动交付 (manual)'
          : '无远端 PR 交付'
  return `已热切换为执行阶段（生效交付策略：${modeLabel}）`
}

export function TaskIntentPicker({
  value,
  disabled,
  onChange,
}: {
  value: TaskIntent
  disabled: boolean
  onChange: (next: TaskIntent) => void
}): ReactNode {
  return (
    <div
      className="task-draft-modes compact"
      role="radiogroup"
      aria-label="任务意图阶段"
      data-testid="draft-intent-group"
    >
      {PICKABLE_TASK_INTENTS.map(intent => {
        const meta = TASK_INTENT_UI[intent]
        return (
          <button
            key={intent}
            type="button"
            role="radio"
            aria-checked={value === intent}
            className={`chip${value === intent ? ' on' : ''}`}
            disabled={disabled}
            data-testid={`draft-intent-${intent}`}
            title={meta.hint}
            onClick={() => onChange(intent)}
          >
            {meta.shortLabel}
          </button>
        )
      })}
    </div>
  )
}

export function TaskIntentBadge({ intent }: { intent: TaskIntent }): ReactNode {
  const meta = TASK_INTENT_UI[intent]
  return (
    <span
      className={`task-ctx-badge${meta.badgeTone !== undefined ? ` ${meta.badgeTone}` : ''}`}
      data-testid="task-intent-badge"
      data-intent={intent}
      title={meta.hint}
    >
      {meta.label}
    </span>
  )
}

export function TaskPromoteToExecuteButton({
  disabled,
  busy,
  onClick,
}: {
  disabled: boolean
  busy: boolean
  onClick: () => void
}): ReactNode {
  return (
    <button
      type="button"
      className="btn sm pri"
      disabled={disabled || busy}
      data-testid="task-intent-to-execute-btn"
      title="免重启热切换为执行阶段，并实时按四层策略生效交付模式"
      onClick={onClick}
    >
      {busy ? <span className="spin" aria-hidden="true" /> : null}
      转为执行
    </button>
  )
}
