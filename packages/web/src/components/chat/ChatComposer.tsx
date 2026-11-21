import type {
  ChatAttachment,
  ChatEngine,
  ChatMode,
} from '@starhive/protocol'
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'

import { CHAT_MODE_LABELS, CHAT_UI, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'

export interface ComposerModeOption {
  value: ChatMode
  label: string
}

export interface ChatComposerProps {
  engine: ChatEngine
  mode: ChatMode | null
  modes: readonly ChatMode[]
  busy: boolean
  connectionOpen: boolean
  deviceOnline: boolean
  attachments: readonly ChatAttachment[]
  onAttach: () => void
  onRemoveAttachment: (index: number) => void
  onSend: (text: string) => void
  onInterrupt: () => void
  onSetMode: (mode: ChatMode) => void
}

function attachmentLabel(attachment: ChatAttachment): string {
  const name = attachment.path.split('/').pop() ?? attachment.path
  if (attachment.kind === 'selection' && attachment.startLine !== undefined) {
    return CHAT_UI.selectionAttachment(name, attachment.startLine, attachment.endLine ?? attachment.startLine)
  }
  return CHAT_UI.fileAttachment(name)
}

function modeOptions(engine: ChatEngine, modes: readonly ChatMode[]): ComposerModeOption[] {
  const labels = CHAT_MODE_LABELS[engine] ?? {}
  return modes.map(value => ({ value, label: labels[value] ?? value }))
}

/** 输入与控制区：Enter 发送 / Shift+Enter 换行、引用芯片、权限模式与中断。 */
export function ChatComposer(props: ChatComposerProps): ReactNode {
  const [text, setText] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const options = modeOptions(props.engine, props.modes)
  const offline = !props.connectionOpen || !props.deviceOnline
  const canSend = !props.busy && !offline && text.trim() !== ''

  useEffect(() => {
    const node = textareaRef.current
    if (node === null) return
    node.style.height = 'auto'
    node.style.height = `${Math.min(node.scrollHeight, 132)}px`
  }, [text])

  const submit = (): void => {
    const value = text.trim()
    if (!canSend || value === '') return
    props.onSend(value)
    setText('')
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 'Enter') return
    if (event.nativeEvent.isComposing) return
    if (event.shiftKey) return
    event.preventDefault()
    submit()
  }

  return (
    <div className="ccomposer">
      {props.attachments.length === 0 ? null : (
        <div className="cchips">
          {props.attachments.map((attachment, index) => (
            <span className="cchip" key={`${attachment.path}-${index}`} title={attachment.path}>
              <Icon name={attachment.kind === 'selection' ? 'code' : 'file'} />
              {attachmentLabel(attachment)}
              <button
                type="button"
                className="ib x"
                aria-label={CHAT_UI.removeAttachment}
                onClick={() => props.onRemoveAttachment(index)}
              >
                <Icon name="x" />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="cinput">
        <textarea
          ref={textareaRef}
          data-chat-focus
          rows={1}
          value={text}
          placeholder={CHAT_UI.placeholder(KIND_LABEL[props.engine])}
          aria-label={CHAT_UI.placeholder(KIND_LABEL[props.engine])}
          disabled={offline}
          onChange={event => setText(event.target.value)}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className="cbar">
        <button
          type="button"
          className="ib"
          title={CHAT_UI.attachHint}
          aria-label={CHAT_UI.attachCurrent}
          disabled={offline}
          onClick={props.onAttach}
        >
          <Icon name="copy" />
        </button>
        <label className="cmode" title={props.busy ? CHAT_UI.modeBusy : CHAT_UI.modeLabel}>
          <span className="sr-only">{CHAT_UI.modeLabel}</span>
          <select
            value={props.mode ?? options[0]?.value ?? ''}
            aria-label={CHAT_UI.modeLabel}
            title={props.busy ? CHAT_UI.modeBusy : CHAT_UI.modeLabel}
            disabled={props.busy || offline}
            onChange={event => props.onSetMode(event.target.value)}
          >
            {options.map(option => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <Icon name="chev" className="chev" />
        </label>
        <span className="grow" />
        {props.busy ? (
          <button
            type="button"
            className="btn sm danger"
            title={CHAT_UI.stopTitle}
            disabled={offline}
            onClick={props.onInterrupt}
          >
            <Icon name="stop" />
            {CHAT_UI.stop}
          </button>
        ) : (
          <button
            type="button"
            className="btn sm pri"
            disabled={!canSend}
            onClick={submit}
          >
            <Icon name="send" />
            {CHAT_UI.send}
          </button>
        )}
      </div>
    </div>
  )
}
