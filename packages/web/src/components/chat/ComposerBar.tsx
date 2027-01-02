import type { ChatEngine, ChatUsageState } from '@starhive/protocol'
import { useRef, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ComposerPop } from './composerUtils'
import { ContextRing, type ContextRingCompactionStats } from './ContextRing'

export interface ComposerAccountOption {
  id: string
  label: string
  subtitle?: string
}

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
  onUploadFiles?: (files: File[]) => void
  canSetModel: boolean
  modelTitle?: string
  modelLabel?: string
  hasEffortOptions: boolean
  activeEffortLabel?: string
  /** 订阅账号池轻量指示/切换（仅多账号或已绑定账号时展示）。 */
  accountBadge?: {
    label: string
    title: string
    interactive: boolean
  }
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
  onUploadFiles,
  canSetModel,
  modelTitle,
  modelLabel,
  hasEffortOptions,
  activeEffortLabel,
  accountBadge,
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
  const fileInputRef = useRef<HTMLInputElement>(null)
  return (
    <div className="cbar">
      {onUploadFiles !== undefined ? (
        <>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            data-testid="chat-upload-file-input"
            onChange={event => {
              const files = Array.from(event.target.files ?? [])
              if (files.length > 0) onUploadFiles(files)
              event.target.value = ''
            }}
          />
          <button
            type="button"
            className="ib"
            data-testid="chat-upload-file-btn"
            title={CHAT_UI.uploadFileHint}
            aria-label={CHAT_UI.uploadFileBtn}
            disabled={offline}
            onClick={() => fileInputRef.current?.click()}
          >
            <Icon name="clip" />
          </button>
        </>
      ) : null}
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
            </span>
            <Icon name="chev" className="chev" />
          </button>
          {hasEffortOptions && activeEffortLabel !== undefined ? (
            <button
              type="button"
              className="cpill ceffort-btn"
              title="切换思考力度（Effort）"
              aria-label="思考力度"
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
      {accountBadge !== undefined ? (
        accountBadge.interactive ? (
          <button
            type="button"
            className={`cpill caccount-btn${pop === 'account' ? ' on' : ''}`}
            data-testid="composer-account-btn"
            title={accountBadge.title}
            aria-label="订阅账号"
            aria-haspopup="menu"
            aria-expanded={pop === 'account'}
            disabled={offline}
            onClick={() => onTogglePop('account')}
          >
            <span>{accountBadge.label}</span>
            <Icon name="chev" className="chev" />
          </button>
        ) : (
          <span
            className="cmodel caccount-static"
            data-testid="composer-account-pill"
            title={accountBadge.title}
          >
            {accountBadge.label}
          </span>
        )
      ) : null}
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
