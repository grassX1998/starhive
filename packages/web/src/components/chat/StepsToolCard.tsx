import { useState, type ReactNode } from 'react'

import { Icon } from '../../icons'
import type { ChatToolItem } from '../../state/chat/types'
import { formatStepsSummary, parseStepsPayload, type StepEntryStatus } from './stepsTool'
import type { BlobLoader } from './ToolBlobOutput'
import { useLazyBlob } from './useLazyBlob'

export interface StepsToolCardProps {
  item: ChatToolItem
  loadBlob?: BlobLoader
  v3?: boolean
  compact?: boolean
}

function stepStatusIcon(status: StepEntryStatus): ReactNode {
  switch (status) {
    case 'done':
      return <Icon name="check" className="csteps-ico done" />
    case 'in_progress':
      return <Icon name="refresh" className="csteps-ico run" />
    case 'failed':
      return <Icon name="x" className="csteps-ico err" />
    case 'skipped':
      return <Icon name="min" className="csteps-ico skip" />
    case 'pending':
      return <span className="csteps-dot" aria-hidden="true" />
  }
}

function stepStatusLabel(status: StepEntryStatus): string {
  switch (status) {
    case 'done':
      return '已完成'
    case 'in_progress':
      return '进行中'
    case 'failed':
      return '失败'
    case 'skipped':
      return '已跳过'
    case 'pending':
      return '待开始'
  }
}

/**
 * `update_steps` 紧凑独立步骤条：
 * - 不被吞进 ToolGroup 折叠组；
 * - 默认单行进度（如 `执行步骤 · 3/5 · 当前步骤`），点击可展开五态步骤清单；
 * - 支持历史消息按 tool name 兜底解析与 chat.v3 `inputRef` 懒加载。
 */
export function StepsToolCard({
  item,
  loadBlob,
  v3 = false,
  compact = false,
}: StepsToolCardProps): ReactNode {
  const [open, setOpen] = useState(false)
  const hasInputRef = v3 && item.input === undefined && item.inputRef !== undefined
  const lazyInput = useLazyBlob(hasInputRef ? item.inputRef : undefined, loadBlob, open)
  const loadedInput = lazyInput.status.state === 'ready' ? lazyInput.status.text : undefined
  const rawInput = item.input ?? loadedInput

  const parsed = parseStepsPayload(rawInput)
  const summaryText = formatStepsSummary(parsed, item.summary)
  const canExpand = parsed !== null || hasInputRef
  const allDone = parsed !== null && parsed.total > 0 && parsed.doneCount === parsed.total
  const hasFailed = (parsed !== null && parsed.failedCount > 0) || item.status === 'failed'
  const isRunning =
    item.status === 'running' ||
    item.status === 'started' ||
    (parsed !== null && parsed.inProgressStep !== undefined)
  const toneClass = hasFailed ? ' err' : allDone ? ' ok' : isRunning ? ' run' : ''

  return (
    <div
      className={`csteps${open ? ' open' : ''}${compact ? ' compact' : ''}${toneClass}`}
      data-tool-id={item.toolId}
      data-tool-kind="steps"
    >
      <button
        type="button"
        className="csteps-head"
        aria-expanded={canExpand ? open : undefined}
        disabled={!canExpand}
        onClick={() => setOpen(value => !value)}
      >
        <span className={`csteps-st${toneClass}`} aria-hidden="true">
          <Icon name={hasFailed ? 'x' : allDone ? 'check' : 'list'} />
        </span>
        <span className="csteps-title" title={summaryText}>
          {summaryText}
        </span>
        {parsed !== null && parsed.total > 0 ? (
          <span className="csteps-bar" aria-hidden="true">
            <span
              className="csteps-bar-fill"
              style={{ width: `${Math.round((parsed.doneCount / parsed.total) * 100)}%` }}
            />
          </span>
        ) : null}
        {canExpand ? <Icon name="chev" className={open ? 'chev open' : 'chev'} /> : null}
      </button>

      {open && canExpand ? (
        <div className="csteps-body">
          {parsed !== null ? (
            <ul className="csteps-list">
              {parsed.steps.map((step, index) => (
                <li key={`${step.title}-${index}`} className={`csteps-li st-${step.status}`}>
                  <span className="csteps-li-ico" aria-label={stepStatusLabel(step.status)}>
                    {stepStatusIcon(step.status)}
                  </span>
                  <span className="csteps-li-tx">{step.title}</span>
                  <span className="csteps-li-tag">{stepStatusLabel(step.status)}</span>
                </li>
              ))}
            </ul>
          ) : lazyInput.status.state === 'loading' ? (
            <div className="csteps-hint muted">正在加载步骤详情…</div>
          ) : lazyInput.status.state === 'error' ? (
            <div className="csteps-hint err">步骤详情加载失败</div>
          ) : (
            <div className="csteps-hint muted">暂无步骤详情</div>
          )}
        </div>
      ) : null}
    </div>
  )
}
