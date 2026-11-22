import type {
  ChatAttachment,
  ChatEngine,
  ChatMode,
  ChatUsageState,
} from '@starhive/protocol'
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'

import { CHAT_MODE_LABELS, CHAT_UI, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import { imagesFromClipboard, type PendingChatImage } from './chatImages'
import { ContextRing } from './ContextRing'
import type { CatalogSheetKind } from './CatalogSheet'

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
  /** 待发送的粘贴图片；省略表示不支持图片。 */
  images?: readonly PendingChatImage[]
  onPasteImages?: (files: File[]) => void
  onRemoveImage?: (id: string) => void
  onSend: (text: string) => void
  onInterrupt: () => void
  onSetMode: (mode: ChatMode) => void
  /** chat.v3：当前模型名（catalog 里的别名优先）。 */
  modelLabel?: string
  usage?: ChatUsageState
  contextLimit?: number
  /** chat.v3：输入 `/mcp` 或 `/skills` 时打开只读抽屉。 */
  onOpenSheet?: (kind: CatalogSheetKind) => void
  /** catalog.features 允许的抽屉；未列出的命令不拦截。 */
  sheetKinds?: readonly CatalogSheetKind[]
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
  const images = props.images ?? []
  const uploading = images.some(image => image.status === 'uploading')
  const readyImages = images.filter(image => image.status === 'ready').length
  const canSend =
    !props.busy && !offline && !uploading && (text.trim() !== '' || readyImages > 0)

  useEffect(() => {
    const node = textareaRef.current
    if (node === null) return
    node.style.height = 'auto'
    node.style.height = `${Math.min(node.scrollHeight, 132)}px`
  }, [text])

  const submit = (): void => {
    const value = text.trim()
    // 第一批没有完整斜杠菜单；只接管两个只读 catalog 入口。
    const sheet: CatalogSheetKind | null =
      value === '/mcp' ? 'mcp' : value === '/skills' ? 'skills' : null
    if (
      sheet !== null &&
      props.onOpenSheet !== undefined &&
      (props.sheetKinds ?? []).includes(sheet)
    ) {
      props.onOpenSheet(sheet)
      setText('')
      return
    }
    if (!canSend) return
    props.onSend(value)
    setText('')
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (props.onPasteImages === undefined) return
    const files = imagesFromClipboard(event.clipboardData)
    if (files.length === 0) return
    event.preventDefault()
    props.onPasteImages(files)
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
      {images.length === 0 ? null : (
        <div className="cimages">
          {images.map(image => (
            <span
              className={`cimage ${image.status}`}
              key={image.id}
              title={image.error ?? (image.status === 'uploading' ? CHAT_UI.imageUploading : image.name)}
            >
              {image.previewUrl === undefined ? (
                <Icon name="image" />
              ) : (
                <img src={image.previewUrl} alt={image.name} />
              )}
              {image.status === 'uploading' ? (
                <span className="cimage-state" role="status" aria-label={CHAT_UI.imageUploading}>
                  <span className="spin" aria-hidden="true" />
                </span>
              ) : null}
              {image.status === 'error' ? (
                <span className="cimage-state" role="alert" aria-label={image.error}>
                  <Icon name="alert" />
                </span>
              ) : null}
              <button
                type="button"
                className="ib x"
                aria-label={CHAT_UI.removeImage}
                onClick={() => props.onRemoveImage?.(image.id)}
              >
                <Icon name="x" />
              </button>
            </span>
          ))}
        </div>
      )}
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
          onPaste={onPaste}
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
        {props.modelLabel === undefined || props.modelLabel === '' ? null : (
          <span className="cmodel" title={props.modelLabel}>
            {props.modelLabel}
          </span>
        )}
        <span className="grow" />
        <ContextRing usage={props.usage} contextLimit={props.contextLimit} />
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
            title={uploading ? CHAT_UI.imageWaitUpload : undefined}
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
