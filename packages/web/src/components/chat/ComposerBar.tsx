import type { ChatEngine, ChatUsageState } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ComposerPop } from './composerUtils'
import { ContextRing, type ContextRingCompactionStats } from './ContextRing'

export interface ComposerBarProps {
  engine: ChatEngine
  busy: boolean
  offline: boolean
  shell: boolean
  canSend: boolean
  uploading: boolean
  modeDisabled: boolean
  modeHint: string
  activeModeLabel: string
  pop: ComposerPop
  onTogglePop: (next: Exclude<ComposerPop, null>) => void
  onAttach: () => void
  canSetModel: boolean
  modelTitle?: string
  modelLabel?: string
  modelSupportsThinking: boolean
  activeThinking?: boolean
  hasEffortOptions: boolean
  activeEffortLabel?: string
  effortIsVariant: boolean
  usage?: ChatUsageState
  contextLimit?: number
  compaction?: ContextRingCompactionStats
  canCompact: boolean
  compacting?: boolean
  onCompact?: () => void
  onInterrupt: () => void
  onDeliver: () => void
  primaryRunningButton: ReactNode
  runningDeliveryCount: number
}

/** 对话输入区底部控制栏：附件、模式/模型/力度切换、上下文容量环与发送/中断按钮。 */
export function ComposerBar({
  engine,
  busy,
  offline,
  shell,
  canSend,
  uploading,
  modeDisabled,
  modeHint,
  activeModeLabel,
  pop,
  onTogglePop,
  onAttach,
  canSetModel,
  modelTitle,
  modelLabel,
  modelSupportsThinking,
  activeThinking,
  hasEffortOptions,
  activeEffortLabel,
  effortIsVariant,
  usage,
  contextLimit,
  compaction,
  canCompact,
  compacting,
  onCompact,
  onInterrupt,
  onDeliver,
  primaryRunningButton,
  runningDeliveryCount,
}: ComposerBarProps): ReactNode {
  return (
    <div className="cbar">
      <button
        type="button"
        className="ib"
        title={CHAT_UI.attachHint}
        aria-label={CHAT_UI.attachCurrent}
        disabled={offline}
        onClick={onAttach}
      >
        <Icon name="copy" />
      </button>
      <button
        type="button"
        className={`cpill cmode-btn${pop === 'mode' ? ' on' : ''}`}
        title={modeHint}
        aria-label={CHAT_UI.modeLabel}
        aria-haspopup="menu"
        aria-expanded={pop === 'mode'}
        disabled={modeDisabled}
        onClick={() => onTogglePop('mode')}
      >
        <span>{activeModeLabel}</span>
        <Icon name="chev" className="chev" />
      </button>
      {canSetModel && modelTitle !== undefined ? (
        <>
          <button
            type="button"
            className="cpill"
            title={CHAT_UI.modelMenuTitle}
            aria-label={CHAT_UI.modelMenuTitle}
            disabled={offline}
            onClick={() => onTogglePop('model')}
          >
            <span>
              {modelTitle}
              {engine === 'claude' && modelSupportsThinking && activeThinking === true
                ? ` · ${CHAT_UI.modelCapThinking}`
                : ''}
            </span>
            <Icon name="chev" className="chev" />
          </button>
          {hasEffortOptions && activeEffortLabel !== undefined ? (
            <button
              type="button"
              className="cpill ceffort-btn"
              title={effortIsVariant ? '切换 Variant' : '切换思考力度（Effort）'}
              aria-label={effortIsVariant ? 'Variant' : '思考力度'}
              disabled={offline}
              onClick={() => onTogglePop('effort')}
            >
              <span>{activeEffortLabel}</span>
              <Icon name="chev" className="chev" />
            </button>
          ) : null}
        </>
      ) : modelLabel === undefined || modelLabel === '' ? null : (
        <span className="cmodel" title={modelLabel}>
          {modelLabel}
        </span>
      )}
      <div className="cbar-acts">
        <ContextRing
          usage={usage}
          contextLimit={contextLimit}
          {...(compaction === undefined ? {} : { compaction })}
          canCompact={canCompact}
          {...(compacting === undefined ? {} : { compacting })}
          {...(onCompact === undefined ? {} : { onCompact })}
        />
        {busy ? (
          <>
            <button
              type="button"
              className="btn sm danger"
              title={CHAT_UI.stopTitle}
              aria-label={CHAT_UI.stop}
              disabled={offline}
              onClick={onInterrupt}
            >
              <Icon name="stop" />
              <span className="lbl">{CHAT_UI.stop}</span>
            </button>
            {primaryRunningButton !== null ? (
              runningDeliveryCount > 1 ? (
                <span className="split">
                  {primaryRunningButton}
                  <button
                    type="button"
                    className="btn sm pri"
                    title={CHAT_UI.sendMenuTitle}
                    aria-label={CHAT_UI.sendMenuTitle}
                    disabled={offline}
                    onClick={() => onTogglePop('send')}
                  >
                    <Icon name="chev" className="chev dn" />
                  </button>
                </span>
              ) : (
                primaryRunningButton
              )
            ) : null}
          </>
        ) : (
          <button
            type="button"
            className="btn sm pri"
            title={uploading ? CHAT_UI.imageWaitUpload : undefined}
            aria-label={shell ? '运行' : CHAT_UI.send}
            disabled={!canSend}
            onClick={onDeliver}
          >
            <Icon name={shell ? 'run' : 'send'} />
            <span className="lbl">{shell ? '运行' : CHAT_UI.send}</span>
          </button>
        )}
      </div>
    </div>
  )
}
